import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Action } from 'sonner';

import { OpenCode } from '@opencode/client';
import { Capacitor } from '@capacitor/core';
import * as nativeVideo from '@/lib/video/nativeTranscode';
import * as metadata from '@/lib/video/metadata';
import * as keyframes from '@/lib/video/keyframes';
import { filesForModel } from '@/sync/model-attachment-paths';
import { installHookTestDom } from '@/components/session/sidebar/test-utils/testDom';
import { useConnectionRecoveryStore } from '@/components/connection/connectionRecovery';
import { I18nProvider } from '@/lib/i18n';
import { getChatDraftIdentityKey } from '@/lib/chatDraftPersistence';
import { createContextPart } from '@/lib/messages/contextParts';
import { opencodeClient } from '@/lib/opencode/client';
import type { PermissionRequest, Session } from '@/lib/opencode/model';
import { useAuthSessionStore } from '@/lib/runtime-auth-expiry';
import { getRuntimeKey } from '@/lib/runtime-switch';
import type { QueuedMessage } from '@/stores/messageQueueStore';
import { useConfigStore } from '@/stores/useConfigStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useUIStore } from '@/stores/useUIStore';
import { useDraftAttachedFiles, useInputStore } from '@/sync/input-store';
import { attachmentsCitedIn } from '@/lib/attachmentIdentity';
import type { DownscaleReply } from '@/lib/video/downscale';
import { toast } from '@/components/ui';
import type { SpaceTarget } from '@/lib/spaces/space-model-offer';
import type { SpaceEntry } from '@/lib/spaces/spaces-api';
import { useSpacesStore } from '@/lib/spaces/spaces-store';
import * as spaceRepair from '@/lib/spaces/space-repair';
import { useSessionUIStore, type NewSessionDraftState } from '@/sync/session-ui-store';
import { NEW_CHAT_DRAFT_DIRECTORY } from './composerDraftIdentity';
import { ChildStoreManager } from '@/sync/child-store';
import { setActionRefs } from '@/sync/session-actions';
import { setSyncRefs } from '@/sync/sync-refs';
import { discardFrameStage, frameStage, rememberFrameStage } from '@/sync/staged-video';
import type { ComposerReference } from '../composerReferences';
import { sharedPageChipFor } from '../../sharePages/received/addReceivedPageToChat';
import { createComposerText } from '../state/composerText';
import { useParallelComposer } from '../parallel/useParallelComposer';
import { useMultiRunStore } from '@/stores/useMultiRunStore';
import { narrationFixture, reviewedNarrationFixture } from './videoNarration.test-utils';
import { beginPreparation, type ComposerSendHandlers } from './composerSendHandlers';
import { offerComposerVideo, useComposerFileIntake } from './useComposerFileIntake';
import { useComposerVideoOffer } from '@/hooks/useComposerVideoOffer';
import { useComposerAttachmentWork } from './useComposerAttachmentWork';
import { useAttachmentUploads } from './saveAttachmentsHeldForSend';
import { useComposerSubmission } from './useComposerSubmission';

const DIR = '/repo';
const PARENT_ID = 'ses_parent';
const OTHER_ID = 'ses_other';
const WORKER_ID = 'ses_worker';
const SUBAGENT_ID = 'ses_subagent';
const SPACE_ID = 'a1b2c3d4e5f6';
let liveText = createComposerText('');
const composerRef = { current: null };
let intake: ReturnType<typeof useComposerFileIntake>;
let clip: ReturnType<typeof useComposerVideoOffer>;

const makeSession = (id: string, extra?: Partial<Session>): Session => ({
    id,
    projectID: 'proj_1',
    directory: DIR,
    title: id,
    time: { created: 1, updated: 1 },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    ...extra,
});

const makePermission = (id: string, sessionID: string): PermissionRequest => ({
    id,
    sessionID,
    action: 'read',
    resources: ['notes.secret'],
});

const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
};

const isToastAction = (value: Action | React.ReactNode | undefined): value is Action => (
    Boolean(value && value instanceof Object && 'label' in value && 'onClick' in value)
);

const startAndSend = (action: Action | React.ReactNode | undefined) => {
    if (!isToastAction(action)) throw new Error('no Start and Send action');
    act(() => {
        useSpacesStore.getState().noteAction(SPACE_ID, { kind: 'running', action: 'start' });
        // SAFETY: the Start and Send handler reads nothing from the event.
        action.onClick(new Event('click') as never);
    });
};

const stoppedSpace = (): SpaceEntry => ({
    id: SPACE_ID, name: 'Space', placeId: 'docker', machine: null, projectDirectory: DIR,
    projectFolder: { path: DIR, found: true }, directory: `/spaces/${SPACE_ID}/app`, state: 'exited', stoppedIdle: false,
    step: null, failure: null, network: { mode: 'allowlist', domains: [] }, grants: [], access: 'unknown',
    needsAccess: [], accessFailures: [], damage: null, setup: null,
});

type SentCall = {
    content: string;
    delivery?: 'steer';
    sessionId?: string;
    files?: string[];
};

let submission: ReturnType<typeof useComposerSubmission>;
let parallelComposer: ReturnType<typeof useParallelComposer>;
let dom: ReturnType<typeof installHookTestDom>;
let root: Root;
let childStores: ChildStoreManager;
let replySpy: ReturnType<typeof spyOn>;
let replyGate: Promise<boolean> | undefined;
const sentCalls: SentCall[] = [];
const takenRows = new Set<string>();
const queuedDrafts: Array<string | null | undefined> = [];
const restoredQueuedCalls: Array<{ count: number; runtimeKey: string }> = [];
const replyCalls: Array<{ sessionID: string; requestID: string; reply: string }> = [];

const sendHandlers: ComposerSendHandlers = {
    preparationsRef: { current: new Map() },
    handleSubmitRef: { current: async () => {} },
    handleQueueMessageRef: { current: async () => {} },
};

type ProbeProps = {
    sendMessage?: ReturnType<typeof useSessionUIStore.getState>['sendMessage'];
    mentionRead?: Promise<void>;
    takeWait?: Promise<void>;
    references?: ComposerReference[];
    reveal?: React.Dispatch<React.SetStateAction<string | null>>;
    text: string;
    sessionPhase: 'idle' | 'busy' | 'retry';
    queuedMessages?: QueuedMessage[];
    waitForPendingAttachments?: () => Promise<boolean>;
    sessionId?: string;
    draft?: NewSessionDraftState;
    directory?: string;
    filesToSend?: string[];
    uploadTarget?: 'btw' | 'parallel' | 'send' | 'video';
    inputMode?: 'normal' | 'shell';
    spaceTarget?: SpaceTarget | null;
};

function Probe({
    sendMessage,
    mentionRead,
    takeWait,
    references = [],
    reveal,
    text,
    sessionPhase,
    queuedMessages = [],
    waitForPendingAttachments,
    sessionId: existingSession = PARENT_ID,
    draft,
    directory = DIR,
    filesToSend = [],
    uploadTarget,
    inputMode = 'normal',
    spaceTarget = null,
}: ProbeProps) {
    const sessionId = draft ? null : existingSession;
    const composerText = React.useMemo(() => createComposerText(text), [text]);
    liveText = composerText;
    const parallel = useParallelComposer({
        enabled: uploadTarget === 'parallel',
        draftOpen: uploadTarget === 'parallel',
        draftProjectId: null,
        text: composerText,
        setMessage: (value) => liveText.set(value),
    });
    parallelComposer = parallel;
    const runtimeKey = getRuntimeKey();
    const identity = React.useMemo(
        () => ({ runtimeKey, directory, sessionId }),
        [directory, runtimeKey, sessionId],
    );
    const target = React.useMemo(
        () => ({ runtimeKey, directory, sessionId }),
        [directory, runtimeKey, sessionId],
    );

    const attachedFiles = useDraftAttachedFiles(identity);
    const attachmentWork = useComposerAttachmentWork();
    const newSessionDraft = draft ?? {
        draftId: 0, open: false, directoryOverride: null, parentID: null, target: 'project' as const,
    };
    intake = useComposerFileIntake({
        editorState: { composerRef }, draftText: { composerText }, i18n: { t: (key) => key },
        attachmentWork, editorActions: { insertTextAtSelection: (value) => composerText.set(composerText.get() + value) },
        selection: { currentModelMetadata: undefined, btwModelMetadata: undefined },
        sessionScope: {
            addAttachedFile: useInputStore.getState().addAttachedFile, chatDraftIdentity: identity, attachedFiles,
            isBtwActive: false, newSessionDraft, newSessionDraftOpen: Boolean(draft),
        },
        largePasteState: { largeTextPasteOfferIdRef: React.useRef(0), setLargeTextPasteOffer: () => {} },
        mobileShell: { mobileShell: { expanded: true, expand: () => {} } },
    });
    clip = useComposerVideoOffer(composerRef, getChatDraftIdentityKey(identity), draft ?? null);
    submission = useComposerSubmission({
        i18n: { t: (key) => key },
        attachmentWork: { waitForPendingAttachments: waitForPendingAttachments ?? (async () => false) },
        largePasteState: { largeTextPasteOffer: null },
        draftText: {
            confirmedMentionsRef: { current: new Set() },
            setMessage: (value) => liveText.set(value),
            currentChatDraftIdentityRef: { current: identity },
            composerText,
        },
        historySearchState: { setPromptHistorySearch: () => {} },
        editorState: { composerRef },
        column: { openTimelineDialog: () => {} },
        sending: {
            sendMessage: sendMessage ?? (async (content, _providerID, _modelID, _agent, attachments, _agentMention, _additionalParts, _variant, _inputMode, options) => {
                const sent: SentCall = {
                    content,
                    delivery: options?.delivery,
                    sessionId: options?.target?.sessionId ?? options?.sessionId,
                };
                if (attachments && attachments.length > 0) {
                    sent.files = attachments.map((file) => file.filename);
                }
                sentCalls.push(sent);
            }),
        },
        inlineContext: {
            isMobileCommentOpen: () => false,
            hasDrafts: false,
            attachmentsToSend: (message) => uploadTarget === 'video' ? attachmentsCitedIn(message, attachedFiles) : uploadTarget ? useInputStore.getState().attachedFiles : filesToSend.map((filename) => ({
                id: filename,
                filename,
                dataUrl: 'data:image/png;base64,aW1hZ2U=',
                mimeType: 'image/png',
                size: 5,
                source: 'local' as const,
                file: new File(['image'], filename, { type: 'image/png' }),
            })),
            inlineDraftTarget: null,
            consumeDrafts: () => [],
        },
        sendHandlers,
        sendAvailability: {
            pendingFirstSend: null,
            composerQueuedMessages: queuedMessages,
            getCurrentInputSnapshot: () => ({ message: liveText.get(), hasContent: liveText.get().trim().length > 0 }),
            hasQueuedMessages: queuedMessages.length > 0,
        },
        sessionScope: {
            isBtwActive: uploadTarget === 'btw',
            currentSessionId: sessionId,
            btwPanel: {
                btwSessionId: null,
                btwDirectory: null,
                boundaryMessageID: null,
                pending: false,
                creating: false,
                collapsed: true,
                parentPromoted: false,
            },
            newSessionDraftOpen: Boolean(draft),
            newSessionDraft,
            btwDirectory: null,
            currentSessionDirectoryForSync: DIR,
            currentDirectory: DIR,
            snippetDirectory: directory,
            attachedFiles: uploadTarget === 'video' ? attachedFiles : [],
            inputMode,
            btwSessionId: null,
            activeRuntimeKey: runtimeKey,
            chatDraftIdentity: identity,
            immediateBtwSubmitRef: { current: null },
            sendHeldByMissingFolder: () => false,
            setReviewDialogOpen: () => {},
            consumePendingSyntheticParts: () => null,
            isPromotedBtwSession: false,
            projectActionsRef: { current: null },
            clearAttachedFiles: useInputStore.getState().clearAttachedFiles,
            btwComposerSessionId: null,
            sessionFolder: { tracked: false, missing: false, confirmed: false, recheck: () => {}, markMissing: () => {}, clearSendMark: () => {} },
            spaceTarget,
        },
        parallelRun: { parallel },
        sessionLifecycle: { sessionPhase, autoReviewRunning: false },
        queueState: {
            messageQueueTarget: target.sessionId ? { ...target, sessionId: target.sessionId } : null,
            takeForSend: async (_target, messageId) => {
                if (takeWait) await takeWait;
                const taken = queuedMessages.filter((message) => !takenRows.has(message.id) && (!messageId || message.id === messageId));
                for (const message of taken) takenRows.add(message.id);
                return taken;
            },
        },
        selection: {
            effectiveBtwSelection: { model: uploadTarget === 'btw' ? { providerId: 'google', modelId: 'viewer' } : null, agent: undefined, variant: undefined },
            currentProviderId: 'prov',
            currentModelId: 'mod',
            currentModelMetadata: undefined,
            btwModelMetadata: uploadTarget === 'btw' ? useConfigStore.getState().getModelMetadata('google', 'viewer') : undefined,
            currentAgentName: 'build',
            currentVariant: undefined,
            mailboxTarget: null,
        },
        language: {
            readSessionMentionsBeforeSend: async () => true,
            guestCommands: [{ guestId: 'offline', guestName: 'Offline', nodeId: 'missing', command: { name: 'task' } }],
            availableSkills: [],
            linkedReferences: references,
            setOpenSharedPageKey: reveal ?? (() => {}),
            referenceLinksIn: () => [],
            sessionMentionsIn: () => [],
        },
        preferences: { isMobile: false },
        expansion: { setExpandedInput: () => {} },
        permissionSettings: { pendingBtwPermissionMode: undefined },
        runtime: { runtimeTrackers: undefined },
        draftHistory: {
            handoffDraft: () => {},
            restoreDraft: () => {},
            persistDraftImmediately: () => {},
            clearDraft: (_owner, taken) => {
                if (composerText.get() === taken) composerText.set('');
            },
            messageHistory: {
                isBrowsing: false,
                older: () => null,
                newer: () => null,
                jumpTo: () => null,
                reset: () => {},
            },
            migrateDraft: () => {},
        },
        mobileShell: { mobileShell: { holdSend: () => {} } },
        props: {},
        mentionAttachments: {
            prepareReadOnSendMentions: async () => {
                if (mentionRead) await mentionRead;
                return { status: 'ready', prepared: new Map() };
            },
            mentionableAgents: () => [],
            extractInlineFileMentions: (value) => ({ sanitizedText: value, attachments: [] }),
            sanitizeAttachmentsForSend: (attachments) => [...(attachments ?? [])],
        },
        referenceDrafts: { updateLinkedReferencesFor: () => {} },
        queueActions: { restoreQueuedToDraft: (messages, key) => { restoredQueuedCalls.push({ count: messages.length, runtimeKey: key }); } },
    });
    sendHandlers.handleSubmitRef.current = submission.handleSubmit;
    return null;
}

const renderProbe = (props: ProbeProps) => act(() => {
    root.render(
        <I18nProvider>
            <Probe {...props} />
        </I18nProvider>,
    );
});

beforeEach(() => {
    dom = installHookTestDom();
    root = createRoot(dom.container);
    sentCalls.length = 0;
    takenRows.clear();
    sendHandlers.preparationsRef.current.clear();
    queuedDrafts.length = 0;
    restoredQueuedCalls.length = 0;
    replyCalls.length = 0;
    replyGate = undefined;

    useConfigStore.setState({ isConnected: true, hasEverConnected: true });
    useAuthSessionStore.setState({ state: 'ok' });
    useConnectionRecoveryStore.setState({ reached: true, actionsUnavailable: false });

    childStores = new ChildStoreManager();
    setActionRefs(childStores, () => DIR);
    setSyncRefs(OpenCode.make({ baseUrl: 'https://sync.test' }), childStores, DIR);

    sendHandlers.handleQueueMessageRef.current = async (draftKey, clip) => {
        if (clip && !clip.isCurrent()) return;
        if (!sendHandlers.preparationsRef.current.has(draftKey ?? null)) queuedDrafts.push(draftKey);
    };

    replySpy = spyOn(opencodeClient, 'replyToPermission').mockImplementation(async (sessionID, requestID, reply) => {
        replyCalls.push({ sessionID, requestID, reply });
        return replyGate ?? true;
    });
});

afterEach(() => {
    act(() => { root.unmount(); });
    replySpy.mockRestore();
    useSpacesStore.getState().resetForRuntimeSwitch();
    dom.restore();
});

test('canceling an earlier upload leaves Send blocked until the new video choice is settled', async () => {
    renderProbe({ text: 'review the recording', sessionPhase: 'idle' });
    const identity = { runtimeKey: getRuntimeKey(), directory: DIR, sessionId: PARENT_ID };
    const finishUpload = beginPreparation(sendHandlers.preparationsRef.current, getChatDraftIdentityKey(identity));
    let offer: ReturnType<typeof offerComposerVideo>;
    act(() => {
        offer = offerComposerVideo(composerRef, {
            draftKey: getChatDraftIdentityKey(identity), newDraftId: null, file: new File(['video'], 'clip.mp4', { type: 'video/mp4' }),
            target: { bytes: 20 * 1024 * 1024, resolution: 720 }, t: (key) => key, attach: async () => {},
        });
    });
    finishUpload();
    await act(async () => { await submission.handleSubmit(); });
    expect(sentCalls).toEqual([]);
    expect(liveText.get()).toBe('review the recording');
    act(() => offer?.cancel());
    await act(async () => { await submission.handleSubmit(); });
    expect(sentCalls.map((call) => call.content)).toEqual(['review the recording']);
});

for (const { name, text, presetText, afterWait, kept } of [
    { name: 'dictated text already in the draft is not added again', text: 'foo bar ', presetText: 'foo bar ', afterWait: 'foo bar [a.png] ', kept: 'foo bar [a.png] ' },
    { name: 'dictated text split by a citation is not added again', text: 'foo bar ', presetText: 'foo bar ', afterWait: 'foo [a.png] bar ', kept: 'foo [a.png] bar ' },
    { name: 'a new starter is added even when its words occur in the draft', text: '', presetText: 'fix', afterWait: 'prefix [a.png]', kept: 'prefix [a.png]\n\nfix\n\n' },
]) {
    test(`a send held back by a waiting video: ${name}`, async () => {
        const intake = deferred<boolean>();
        renderProbe({ text, sessionPhase: 'idle', waitForPendingAttachments: () => intake.promise });
        const send = submission.handleSubmit({ presetText });
        const identity = { runtimeKey: getRuntimeKey(), directory: DIR, sessionId: PARENT_ID };
        let offer: ReturnType<typeof offerComposerVideo>;
        act(() => {
            offer = offerComposerVideo(composerRef, {
                draftKey: getChatDraftIdentityKey(identity), newDraftId: null, file: new File(['video'], 'clip.mp4', { type: 'video/mp4' }),
                target: { bytes: 20 * 1024 * 1024, resolution: 720 }, t: (key) => key, attach: async () => {},
            });
        });
        try {
            liveText.set(afterWait);
            intake.resolve(true);
            await act(async () => { await send; });
            expect(sentCalls).toEqual([]);
            expect(liveText.get()).toBe(kept);
        } finally {
            act(() => offer?.cancel());
        }
    });
}

test('editing while uploading an untranscribed video stops the next write and keeps the new caption', async () => {
    const key = getChatDraftIdentityKey({ runtimeKey: getRuntimeKey(), directory: DIR, sessionId: PARENT_ID });
    const f = narrationFixture(key, ['first.mp4', 'second.mp4']);
    try {
        renderProbe({ text: 'Watch [first.mp4] [second.mp4]', sessionPhase: 'idle', uploadTarget: 'send' });
        f.write.mockImplementationOnce(async (_, [file]) => {
            liveText.set('new caption');
            return [{ filename: file.filename, path: `/repo/${file.filename}` }];
        });
        await act(async () => { await submission.handleSubmit(); });
        expect(f.start).not.toHaveBeenCalled();
        expect(f.write).toHaveBeenCalledTimes(1);
        expect(sentCalls).toEqual([]);
        expect(liveText.get()).toBe('new caption');
        expect(useInputStore.getState().attachedFiles).toEqual(f.clips);
    } finally { act(() => f.restore()); }
});

for (const uploadTarget of ['send', 'parallel'] as const) test(`switching to shell during ${uploadTarget} narration stops before any audio or file transfer`, async () => {
    const f = narrationFixture(getChatDraftIdentityKey({ runtimeKey: getRuntimeKey(), directory: DIR, sessionId: PARENT_ID }));
    const projects = useProjectsStore.getState();
    const launch = spyOn(useMultiRunStore.getState(), 'createMultiRun').mockResolvedValue(null);
    const gate = deferred<void>();
    const props: ProbeProps = { text: 'Watch [clip.mp4]', sessionPhase: 'idle', uploadTarget };
    try {
        useProjectsStore.setState({ projects: [{ id: 'project', path: DIR }], activeProjectId: 'project' });
        useConfigStore.setState({ currentProviderId: 'prov', currentModelId: 'mod' });
        f.select();
        f.start.mockImplementationOnce(async () => { await gate.promise; return { ackSeq: -1 }; });
        renderProbe(props);
        if (uploadTarget === 'parallel') {
            act(() => parallelComposer.enter());
            act(() => parallelComposer.addModel({ providerID: 'other', modelID: 'second' }));
        }
        let pending!: Promise<void>;
        await act(async () => { pending = submission.handleSubmit(); });
        expect(f.start).toHaveBeenCalledTimes(1);
        renderProbe({ ...props, inputMode: 'shell' });
        await act(async () => { gate.resolve(); await pending; });
        expect(f.audio).not.toHaveBeenCalled();
        expect(f.cancel).toHaveBeenCalledTimes(1);
        expect(f.write).not.toHaveBeenCalled();
        expect(launch).not.toHaveBeenCalled();
        expect(sentCalls).toEqual([]);
        expect(liveText.get()).toBe(props.text);
    } finally { launch.mockRestore(); act(() => { f.restore(); useProjectsStore.setState(projects, true); }); }
});

test('editing a caption during narration cancels ordinary Send and preserves the new draft', async () => {
    const f = narrationFixture(getChatDraftIdentityKey({ runtimeKey: getRuntimeKey(), directory: DIR, sessionId: PARENT_ID }));
    try {
        f.select();
        renderProbe({ text: 'Watch [clip.mp4]', sessionPhase: 'idle', uploadTarget: 'send' });
        f.finish.mockImplementationOnce(async () => { liveText.set('new caption'); return { text: 'late' }; });
        await act(async () => { await submission.handleSubmit(); });
        expect(f.cancel).toHaveBeenCalledTimes(1);
        expect(f.write).not.toHaveBeenCalled();
        expect(sentCalls).toEqual([]);
        expect(liveText.get()).toBe('new caption');
    } finally { f.restore(); }
});

describe('Send during video compression', () => {
    const props = { text: 'review', sessionPhase: 'idle', uploadTarget: 'video' } as const;
    let reply: (data: DownscaleReply) => void;
    class Encoder {
        onmessage?: (message: { data: DownscaleReply }) => void;
        postMessage() { reply = (data) => this.onmessage?.({ data }); }
        terminate() {}
    }
    class DataUrlReader {
        result = '';
        onload?: () => void;
        async readAsDataURL(file: File) {
            this.result = `data:${file.type};base64,${Buffer.from(await file.arrayBuffer()).toString('base64')}`;
            this.onload?.();
        }
    }
    const globals = { Worker: Encoder, VideoEncoder: class {}, VideoDecoder: class {}, FileReader: DataUrlReader, location: new URL('https://localhost/') };
    const originals = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
    let input: ReturnType<typeof useInputStore.getState>;
    const writes: Array<string | null | undefined> = [];
    let rejectUpload = false;
    let uploadGate: Promise<void> | undefined;
    const spies: Array<{ mockRestore: () => void }> = [];
    const mp4 = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 2, 0, 105, 115, 111, 109, 105, 115, 111, 50]);
    const video = (mb: number) => {
        const file = new File([mp4], 'clip.mp4', { type: 'video/mp4' });
        Object.defineProperty(file, 'size', { value: mb * 1024 * 1024 });
        return file;
    };
    beforeEach(() => {
        for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
        input = useInputStore.getState();
        rejectUpload = false;
        uploadGate = undefined;
        writes.length = 0;
        spies.push(spyOn(metadata, 'probeVideoMetadata').mockImplementation(async file => ({ sizeBytes: file.size })));
        spies.push(spyOn(toast, 'error').mockReturnValue('error'), spyOn(opencodeClient, 'writeOpenCodeTempFiles').mockImplementation(async (directory, files) => {
            writes.push(directory);
            await uploadGate;
            if (rejectUpload) throw new Error('offline');
            return files.map(({ filename }) => ({ filename, path: `/saved/${filename}` }));
        }));
    });
    const show = (draft?: NewSessionDraftState) => {
        const directory = draft ? draft.directoryOverride ?? NEW_CHAT_DRAFT_DIRECTORY : DIR;
        act(() => input.selectAttachmentDraft({ runtimeKey: getRuntimeKey(), directory, sessionId: draft ? null : PARENT_ID }));
        renderProbe({ ...props, draft, directory });
    };
    const compress = async (draft?: NewSessionDraftState) => {
        show(draft);
        await act(async () => { await intake.attachFilesWithCitation([video(167)]); });
        act(() => clip!.compress());
    };
    const send = () => act(async () => { await submission.handleSubmit(); });
    const complete = () => act(async () => reply({ file: video(85) }));
    afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
        for (const [key, descriptor] of originals) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else Reflect.deleteProperty(globalThis, key);
        }
        act(() => useInputStore.setState(input, true));
    });
    for (const cancel of [false, true]) test(`staged native clip settles once on ${cancel ? 'cancel' : 'pending Send'}`, async () => {
        const target = { runtimeKey: getRuntimeKey(), directory: DIR, sessionId: PARENT_ID };
        const source = { name: 'phone.MOV', type: 'video/quicktime', size: 167 * 1024 ** 2, path: '/cache/oc-video/54fc01de-969c-4331-a1e5-efbc6860cc24.mov' };
        const path = '/cache/oc-video/252a6c2f-20e7-4b42-b913-2737cf416137.mp4';
        const ready = deferred<void>();
        const starts: Array<string | undefined> = [];
        let released = 0, removed = 0, settled = 0, reads = 0;
        const encoder = nativeVideo.transcodeWithPlugin({
            begin: async (request) => { starts.push(request.source); },
            append: async () => { throw new Error('Unexpected copy'); },
            compress: async () => { await ready.promise; return { path, size: mp4.length }; },
            release: async () => { released++; },
            addListener: async () => ({ remove: async () => { removed++; } }),
        });
        spies.push(spyOn(nativeVideo, 'nativeEncoder').mockReturnValue(encoder),
            spyOn(Capacitor, 'convertFileSrc').mockImplementation(value => `${window.location.origin}/_capacitor_file_${value}`),
            spyOn(globalThis, 'fetch').mockImplementation(async url => {
                expect(String(url)).toBe(`${window.location.origin}/_capacitor_file_${path}`);
                reads++;
                return new Response(mp4);
            }));
        show();
        let share = Promise.resolve();
        await act(async () => {
            share = intake.attachSharedFiles([source], { target, leadingText: '', writeAway: () => { throw new Error('Wrong draft'); } })
                .then(rejected => { expect(rejected).toEqual([]); settled++; });
        });
        await act(async () => clip!.compress());
        await send();
        await send();
        expect(clip?.stage).toBe('pending');
        expect(starts).toEqual([source.path.split('/').pop()]);
        expect(settled).toBe(0);
        if (cancel) act(() => clip!.cancel());
        await act(async () => ready.resolve());
        await share;
        expect([released, removed, settled, reads]).toEqual([1, 1, 1, cancel ? 0 : 1]);
        expect(writes).toEqual(cancel ? [] : [DIR]);
        expect(sentCalls.map(call => call.files)).toEqual(cancel ? [] : [['phone-compressed.mp4']]);
        expect(useAttachmentUploads.getState().size).toBe(0);
        expect(clip).toBeFalsy();
    });
    test('two explicit sends before completion upload the compressed file and send once', async () => {
        await compress();
        await send();
        await send();
        expect(clip?.stage).toBe('pending');
        expect(writes).toEqual([]);
        expect(sentCalls).toEqual([]);
        const upload = deferred<void>();
        uploadGate = upload.promise;
        await complete();
        await send();
        expect(sentCalls).toEqual([]);
        await act(async () => upload.resolve());
        expect(writes).toEqual([DIR]);
        expect(sentCalls).toHaveLength(1);
        expect(sentCalls[0].files).toEqual(['clip.mp4']);
    });
    test('a compression send does not resume after leaving and re-entering prompt mode', async () => {
        await compress();
        await send();
        renderProbe({ ...props, inputMode: 'shell' });
        expect(clip?.stage).toBe('compressing');
        renderProbe(props);
        await complete();
        expect(writes).toEqual([]);
        expect(sentCalls).toEqual([]);
        expect(liveText.get()).toContain('[clip.mp4]');
        expect(useInputStore.getState().attachedFiles[0].saveOnSend).toBe(true);
        await send();
        expect(sentCalls).toHaveLength(1);
        expect(writes).toEqual([DIR]);
    });
    test('Compress alone and an external preset leave the clip on the device', async () => {
        await compress();
        await act(async () => { await submission.handleSubmit({ presetText: 'starter' }); });
        await complete();
        expect(writes).toEqual([]);
        expect(sentCalls).toEqual([]);
        expect(useInputStore.getState().attachedFiles[0]).toMatchObject({ dataUrl: '', saveOnSend: true });
        expect(liveText.get()).toContain('[clip.mp4]');
    });
    test('removing the clip as it lands drops Send before any upload', async () => {
        await compress();
        await send();
        const unsubscribe = useInputStore.subscribe((state) => {
            const file = state.attachedFiles[0];
            if (file) state.removeAttachedFile(file.id);
        });
        try {
            await complete();
            expect(writes).toEqual([]);
            expect(sentCalls).toEqual([]);
            expect(liveText.get()).toContain('review');
        } finally {
            unsubscribe();
        }
    });
    test('Cancel during upload preserves the draft and never sends the message', async () => {
        await compress();
        await send();
        const upload = deferred<void>();
        uploadGate = upload.promise;
        await complete();
        const current = useAttachmentUploads.getState().get(useInputStore.getState().attachmentDraftKey);
        expect(current).toBeDefined();
        current!.cancel();
        await act(async () => upload.resolve());
        expect(writes).toEqual([DIR]);
        expect(sentCalls).toEqual([]);
        expect(liveText.get()).toContain('[clip.mp4]');
        expect(useInputStore.getState().attachedFiles[0].saveOnSend).toBe(true);
    });
    for (const stop of ['cancel', 'pagehide', 'unmount', 'other session', 'decode error', 'oversize', 'edit'] as const) {
        test(`${stop} drops pending Send without a write`, async () => {
            await compress();
            await send();
            if (stop === 'cancel') act(() => clip!.cancel());
            if (stop === 'pagehide') act(() => { window.dispatchEvent(new Event('pagehide')); });
            if (stop === 'unmount') act(() => root.render(null));
            if (stop === 'other session') renderProbe({ ...props, text: 'other draft', sessionId: OTHER_ID });
            if (stop === 'decode error') await act(async () => reply({ error: 'decode' }));
            if (stop === 'oversize') await act(async () => reply({ file: video(101) }));
            if (stop === 'edit') {
                act(() => liveText.set('still editing'));
                expect(clip?.canSend).toBe(true);
            }
            await complete();
            expect(writes).toEqual([]);
            expect(sentCalls).toEqual([]);
            if (stop === 'edit') expect(liveText.get()).toContain('still editing');
            else expect(liveText.get()).toBe(stop === 'other session' ? 'other draft' : 'review');
        });
    }
    const chat: NewSessionDraftState = { draftId: 24, open: true, target: 'chat', parentID: null, directoryOverride: null };
    const project: NewSessionDraftState = { ...chat, target: 'project', selectedProjectId: 'chosen', directoryOverride: '/chosen' };
    for (const timing of ['before', 'after']) {
        test(`the same new draft can select its first project ${timing} compression finishes`, async () => {
            await compress(chat);
            await send();
            if (timing === 'before') show(project);
            await complete();
            if (timing === 'after') {
                expect(clip?.stage).toBe('project');
                expect(writes).toEqual([]);
                expect(sentCalls).toEqual([]);
                show(project);
                await act(async () => {});
            }
            expect(writes).toEqual(['/chosen']);
            expect(sentCalls).toHaveLength(1);
        });
    }
    test('cancel while waiting for a project prevents later upload', async () => {
        await compress(chat);
        await send();
        await complete();
        act(() => clip!.cancel());
        show(project);
        await act(async () => {});
        expect(writes).toEqual([]);
        expect(sentCalls).toEqual([]);
    });
    test('editing while waiting keeps the local clip and a fresh Send cannot use the previous directory', async () => {
        await compress(chat);
        await send();
        await complete();
        await act(async () => liveText.set('different caption'));
        expect(liveText.get()).toContain('[clip.mp4]');
        await send();
        expect(writes).toEqual([]);
        expect(sentCalls).toEqual([]);
        expect(useInputStore.getState().attachedFiles[0].saveOnSend).toBe(true);
    });
    for (const phase of ['extraction', 'connection', 'transcription']) {
        test(`editing deferred Send during ${phase} stops speech and skips the next clip`, async () => {
            await compress();
            const key = useInputStore.getState().attachmentDraftKey;
            const speech = narrationFixture(key, ['first.mp4', 'second.mp4']);
            try {
                for (const file of speech.clips) speech.select(file);
                liveText.set('review [first.mp4] [second.mp4]');
                const edit = () => liveText.set('edited');
                if (phase === 'extraction') speech.onDecode(edit);
                if (phase === 'connection') speech.start.mockImplementationOnce(async () => { edit(); return { ackSeq: -1 }; });
                if (phase === 'transcription') speech.finish.mockImplementationOnce(async () => { edit(); return { text: 'late' }; });
                await send();
                await complete();
                expect(speech.workers).toHaveLength(1);
                expect(speech.workers[0].terminated).toBe(true);
                expect(speech.start).toHaveBeenCalledTimes(phase === 'extraction' ? 0 : 1);
                expect(speech.audio).toHaveBeenCalledTimes(phase === 'transcription' ? 1 : 0);
                if (phase !== 'extraction') expect(speech.cancel).toHaveBeenCalledTimes(1);
                expect(speech.write).not.toHaveBeenCalled();
                expect(useAttachmentUploads.getState().has(key)).toBe(false);
                expect(sentCalls).toEqual([]);
                expect(liveText.get()).toBe('edited');
            } finally { speech.restore(); }
        });
    }
    test('a changed prompt during the first upload stops the second file before it starts', async () => {
        await compress();
        const upload = deferred<void>();
        uploadGate = upload.promise;
        const first = new File(['data'], 'log.zip', { type: 'application/zip' });
        act(() => input.setAttachedFiles([{
            id: 'log', file: first, filename: first.name, size: first.size, mimeType: first.type,
            source: 'local', dataUrl: '', saveOnSend: true,
        }]));
        liveText.set('review [log.zip]');
        await send();
        await complete();
        expect(writes).toEqual([DIR]);
        liveText.set('edited');
        await act(async () => upload.resolve());
        expect(writes).toEqual([DIR]);
        expect(sentCalls).toEqual([]);
        expect(liveText.get()).toBe('edited');
    });
    test('editing during permission dismissal cannot queue the replacement prompt', async () => {
        childStores.ensureChild(DIR, { bootstrap: false }).setState({
            session: [makeSession(PARENT_ID)],
            permission: { [PARENT_ID]: [makePermission('perm_parent', PARENT_ID)] },
        });
        const dismissal = deferred<boolean>();
        replyGate = dismissal.promise;
        await compress();
        await send();
        await complete();
        expect(replySpy).toHaveBeenCalledTimes(1);
        liveText.set('unfinished replacement');
        await act(async () => dismissal.resolve(true));
        expect(sentCalls).toEqual([]);
        expect(queuedDrafts).toEqual([]);
        expect(liveText.get()).toBe('unfinished replacement');
    });
    test('switching an already selected project cancels Send, even after returning', async () => {
        await compress(project);
        await send();
        show({ ...project, selectedProjectId: 'other', directoryOverride: '/other' });
        show(project);
        await complete();
        expect(writes).toEqual([]);
        expect(sentCalls).toEqual([]);
    });
    test('failed upload keeps the clip and text available for a deliberate retry', async () => {
        await compress();
        await send();
        rejectUpload = true;
        await complete();
        expect(writes).toEqual([DIR]);
        expect(sentCalls).toEqual([]);
        expect(liveText.get()).toContain('[clip.mp4]');
        expect(useInputStore.getState().attachedFiles[0].saveOnSend).toBe(true);
        rejectUpload = false;
        await send();
        expect(writes).toEqual([DIR, DIR]);
        expect(sentCalls).toHaveLength(1);
    });
});

test('an open page still waiting for its document keeps the message in the composer and reveals the page', async () => {
    const text = 'check https://share.test/p/rp_1';
    const reference = sharedPageChipFor({ receivedId: 'rp_1', host: 'share.test', opened: true, title: 'Review' });
    const revealed: React.SetStateAction<string | null>[] = [];
    renderProbe({ text, sessionPhase: 'idle', references: [reference], reveal: (key) => revealed.push(key) });
    await act(async () => { await submission.handleSubmit(); });
    expect(revealed).toEqual(['shared-page:rp_1']);
    expect(sentCalls).toEqual([]);
    expect(liveText.get()).toBe(text);
});

describe('useComposerSubmission with waiting ownWork worker (#8474)', () => {
    test('direct send on idle parent reaches parent immediately and keeps ownWork worker permission open', async () => {
        const workerPerm = makePermission('perm_worker', WORKER_ID);
        const store = childStores.ensureChild(DIR, { bootstrap: false });
        store.setState({
            session: [
                makeSession(PARENT_ID),
                makeSession(WORKER_ID, {
                    parentID: PARENT_ID,
                    metadata: { openchamber: { kind: 'operator-child', parentID: PARENT_ID } },
                }),
            ],
            permission: { [WORKER_ID]: [workerPerm] },
        });

        renderProbe({ text: 'hello parent', sessionPhase: 'idle' });
        await act(async () => { await submission.handleSubmit(); });

        expect(sentCalls).toEqual([{ content: 'hello parent', delivery: undefined, sessionId: PARENT_ID }]);
        expect(queuedDrafts).toEqual([]);
        expect(replyCalls).toEqual([]);
        expect(store.getState().permission[WORKER_ID]).toEqual([workerPerm]);
    });

    test('steer send on busy parent steers parent and keeps ownWork worker permission open', async () => {
        const workerPerm = makePermission('perm_worker', WORKER_ID);
        const store = childStores.ensureChild(DIR, { bootstrap: false });
        store.setState({
            session: [
                makeSession(PARENT_ID),
                makeSession(WORKER_ID, {
                    parentID: PARENT_ID,
                    metadata: { openchamber: { kind: 'operator-child', parentID: PARENT_ID } },
                }),
            ],
            permission: { [WORKER_ID]: [workerPerm] },
        });

        renderProbe({ text: 'steer parent', sessionPhase: 'busy' });
        await act(async () => { await submission.handleSubmit({ delivery: 'steer' }); });

        expect(sentCalls).toEqual([{ content: 'steer parent', delivery: 'steer', sessionId: PARENT_ID }]);
        expect(queuedDrafts).toEqual([]);
        expect(replyCalls).toEqual([]);
        expect(store.getState().permission[WORKER_ID]).toEqual([workerPerm]);
    });

    test('queued-only send (queue row Send now) reaches parent and keeps ownWork worker permission open', async () => {
        const workerPerm = makePermission('perm_worker', WORKER_ID);
        const store = childStores.ensureChild(DIR, { bootstrap: false });
        store.setState({
            session: [
                makeSession(PARENT_ID),
                makeSession(WORKER_ID, {
                    parentID: PARENT_ID,
                    metadata: { openchamber: { kind: 'operator-child', parentID: PARENT_ID } },
                }),
            ],
            permission: { [WORKER_ID]: [workerPerm] },
        });
        const queuedItem: QueuedMessage = {
            id: 'q_1',
            content: 'queued follow up',
            text: 'queued follow up',
            createdAt: 1,
            sendConfig: { providerID: 'prov', modelID: 'mod', agent: 'build' },
        };

        renderProbe({ text: '', sessionPhase: 'busy', queuedMessages: [queuedItem] });
        await act(async () => {
            await submission.handleSubmit({ queuedOnly: true, queuedMessageId: 'q_1', delivery: 'steer' });
        });

        expect(sentCalls).toEqual([{ content: 'queued follow up', delivery: 'steer', sessionId: PARENT_ID }]);
        expect(queuedDrafts).toEqual([]);
        expect(replyCalls).toEqual([]);
        expect(store.getState().permission[WORKER_ID]).toEqual([workerPerm]);
    });

    test('skip-queue send (Cmd/Ctrl+Enter while busy) reaches parent and keeps ownWork worker permission open', async () => {
        const workerPerm = makePermission('perm_worker', WORKER_ID);
        const store = childStores.ensureChild(DIR, { bootstrap: false });
        store.setState({
            session: [
                makeSession(PARENT_ID),
                makeSession(WORKER_ID, {
                    parentID: PARENT_ID,
                    metadata: { openchamber: { kind: 'operator-child', parentID: PARENT_ID } },
                }),
            ],
            permission: { [WORKER_ID]: [workerPerm] },
        });

        renderProbe({ text: 'skip queue now', sessionPhase: 'busy' });
        await act(async () => { await submission.handleSubmit(); });

        expect(sentCalls).toEqual([{ content: 'skip queue now', delivery: undefined, sessionId: PARENT_ID }]);
        expect(queuedDrafts).toEqual([]);
        expect(replyCalls).toEqual([]);
        expect(store.getState().permission[WORKER_ID]).toEqual([workerPerm]);
    });

    test('parent-owned permission still dismisses and queues send while leaving ownWork worker permission open', async () => {
        const parentPerm = makePermission('perm_parent', PARENT_ID);
        const workerPerm = makePermission('perm_worker', WORKER_ID);
        const store = childStores.ensureChild(DIR, { bootstrap: false });
        store.setState({
            session: [
                makeSession(PARENT_ID),
                makeSession(WORKER_ID, {
                    parentID: PARENT_ID,
                    metadata: { openchamber: { kind: 'operator-child', parentID: PARENT_ID } },
                }),
            ],
            permission: {
                [PARENT_ID]: [parentPerm],
                [WORKER_ID]: [workerPerm],
            },
        });

        renderProbe({ text: 'after parent perm', sessionPhase: 'idle' });
        await act(async () => { await submission.handleSubmit(); });

        expect(sentCalls).toEqual([]);
        expect(queuedDrafts).toHaveLength(1);
        expect(replyCalls).toEqual([{ sessionID: PARENT_ID, requestID: 'perm_parent', reply: 'reject' }]);
        expect(store.getState().permission[PARENT_ID]).toBeUndefined();
        expect(store.getState().permission[WORKER_ID]).toEqual([workerPerm]);
    });

    test('ordinary OpenCode subagent permission still dismisses on direct send', async () => {
        const subagentPerm = makePermission('perm_subagent', SUBAGENT_ID);
        const store = childStores.ensureChild(DIR, { bootstrap: false });
        store.setState({
            session: [
                makeSession(PARENT_ID),
                makeSession(SUBAGENT_ID, { parentID: PARENT_ID }),
            ],
            permission: { [SUBAGENT_ID]: [subagentPerm] },
        });

        renderProbe({ text: 'cancel subagent perm', sessionPhase: 'idle' });
        await act(async () => { await submission.handleSubmit(); });

        expect(sentCalls).toEqual([]);
        expect(queuedDrafts).toHaveLength(1);
        expect(replyCalls).toEqual([{ sessionID: SUBAGENT_ID, requestID: 'perm_subagent', reply: 'reject' }]);
        expect(store.getState().permission[SUBAGENT_ID]).toBeUndefined();
    });
});

describe('useComposerSubmission overlapping send (#8939)', () => {
    const queuedRow = (id: string): QueuedMessage => ({
        id,
        content: `row ${id}`,
        text: `row ${id}`,
        createdAt: 1,
        sendConfig: { providerID: 'prov', modelID: 'mod', agent: 'build' },
    });

    for (const kind of ['text', 'attachment', 'comment', 'combined'] as const) test(`a queued ${kind} row stays a prompt beside a live shell draft`, async () => {
        const fixture = narrationFixture(getChatDraftIdentityKey({ runtimeKey: getRuntimeKey(), directory: DIR, sessionId: PARENT_ID }));
        const row = queuedRow('q_1');
        const quote = createContextPart({ kind: 'file-quote', fileLabel: 'sample.ts', quote: 'let x = 1', text: 'Why?' });
        row.content = row.text = kind === 'text' || kind === 'combined' ? 'review this prompt' : '';
        if (kind === 'attachment' || kind === 'combined') row.attachments = [{
            id: 'row-note', filename: 'note.txt', size: 4, source: 'local', mimeType: 'text/plain',
            file: new File(['note'], 'note.txt'), dataUrl: 'data:text/plain;base64,bm90ZQ==',
        }];
        if (kind === 'comment' || kind === 'combined') row.context = [{ kind: 'context', ...quote }];
        const calls: Array<Parameters<NonNullable<ProbeProps['sendMessage']>>> = [];
        const live = 'keep [clip.mp4] in shell';
        try {
            renderProbe({ inputMode: 'shell', sessionPhase: 'idle', text: live, queuedMessages: [row], uploadTarget: 'video',
                sendMessage: async (...args) => { calls.push(args); } });
            await act(async () => { await submission.handleSubmit({ queuedOnly: true, queuedMessageId: row.id }); });
            expect(takenRows.has(row.id)).toBe(true);
            expect(calls).toHaveLength(1);
            const [content, provider, model, agent, attachments, , parts, , mode, options] = calls[0];
            expect([mode, content, provider, model, agent, options?.target?.sessionId]).toEqual(['normal', row.text, 'prov', 'mod', 'build', PARENT_ID]);
            expect(attachments).toEqual(row.attachments ?? []);
            expect(parts).toEqual(row.context ? [{ text: quote.text, metadata: quote.metadata, synthetic: true }] : undefined);
            expect(liveText.get()).toBe(live);
            expect(useInputStore.getState().attachedFiles).toEqual(fixture.clips);
            expect(fixture.write).not.toHaveBeenCalled();
        } finally { act(() => fixture.restore()); }
    });

    test('a mode switch during a queued take still sends the captured prompt once', async () => {
        const wait = deferred<void>();
        const row = queuedRow('queued-in-flight');
        const modes: Array<string | undefined> = [];
        const props: ProbeProps = { text: 'live', sessionPhase: 'idle', queuedMessages: [row], takeWait: wait.promise,
            sendMessage: async (...args) => { modes.push(args[8]); } };
        renderProbe({ ...props, inputMode: 'shell' });
        let pending!: Promise<void>;
        await act(async () => { pending = submission.handleSubmit({ queuedOnly: true, queuedMessageId: row.id }); });
        renderProbe({ ...props, inputMode: 'normal' });
        await act(async () => { wait.resolve(); await pending; });
        expect(modes).toEqual(['normal']);
        expect(liveText.get()).toBe('live');
    });

    test('switching to shell during a held-file save cancels Send and keeps the saved file for a deliberate retry', async () => {
        const fixture = narrationFixture(getChatDraftIdentityKey({ runtimeKey: getRuntimeKey(), directory: DIR, sessionId: PARENT_ID }));
        const gate = deferred<void>();
        const probe = spyOn(metadata, 'probeVideoMetadata').mockResolvedValue({ sizeBytes: 4 });
        const props: ProbeProps = { text: 'watch [clip.mp4]', sessionPhase: 'idle', uploadTarget: 'video' };
        try {
            fixture.write.mockImplementationOnce(async () => { await gate.promise; return [{ filename: 'clip.mp4', path: '/saved/clip.mp4' }]; });
            renderProbe(props);
            let pending!: Promise<void>;
            await act(async () => { pending = submission.handleSubmit(); });
            expect(fixture.write).toHaveBeenCalledTimes(1);
            renderProbe({ ...props, inputMode: 'shell' });
            await act(async () => { gate.resolve(); await pending; });
            expect(sentCalls).toEqual([]);
            expect(queuedDrafts).toEqual([]);
            expect(liveText.get()).toBe(props.text);
            expect(useInputStore.getState().attachedFiles[0].agentPath).toBe('/saved/clip.mp4');
            renderProbe(props);
            await act(async () => { await submission.handleSubmit(); });
            expect(sentCalls.map(call => call.files)).toEqual([['clip.mp4']]);
            expect(fixture.write).toHaveBeenCalledTimes(1);
        } finally { probe.mockRestore(); act(() => fixture.restore()); }
    });

    test('a delayed mention read cannot send after entering shell mode', async () => {
        const wait = deferred<void>();
        const props: ProbeProps = { text: 'review @file.png', sessionPhase: 'idle', mentionRead: wait.promise };
        renderProbe(props);
        let pending!: Promise<void>;
        await act(async () => { pending = submission.handleSubmit(); });
        renderProbe({ ...props, inputMode: 'shell' });
        await act(async () => { wait.resolve(); await pending; });
        expect(sentCalls).toEqual([]);
        expect(liveText.get()).toBe(props.text);
    });

    beforeEach(() => {
        childStores.ensureChild(DIR, { bootstrap: false }).setState({
            session: [makeSession(PARENT_ID), makeSession(OTHER_ID)],
        });
    });

    for (const [inputMode, message] of [['shell', 'echo'], ['normal', '/timeline'], ['normal', '/task']] as const) {
        test(`${message} does not submit the checked clip to dictation`, async () => {
            const f = narrationFixture(getChatDraftIdentityKey({ runtimeKey: getRuntimeKey(), directory: DIR, sessionId: PARENT_ID }));
            const error = spyOn(toast, 'error').mockReturnValue('unavailable');
            try {
                f.select();
                renderProbe({ inputMode, text: `${message} [clip.mp4]`, sessionPhase: 'idle', uploadTarget: 'send' });
                await act(async () => { await submission.handleSubmit(); });
                expect(f.start).not.toHaveBeenCalled();
                expect(f.write).not.toHaveBeenCalled();
                expect(f.workers).toHaveLength(0);
            } finally { error.mockRestore(); f.restore(); }
        });
    }

    for (const draft of [undefined, { draftId: 366, open: true, target: 'project' as const, directoryOverride: DIR, parentID: null }]) {
        test(`clearing a shell command releases a reviewed clip in ${draft ? 'a draft' : 'an existing session'}`, async () => {
            const sessionId = draft ? null : PARENT_ID;
            const fixture = narrationFixture(getChatDraftIdentityKey({ runtimeKey: getRuntimeKey(), directory: DIR, sessionId }));
            const [clip] = fixture.clips;
            const requests: string[] = [];
            const fetch = globalThis.fetch;
            try {
                rememberFrameStage(clip, { current: () => true, runtimeId: 'fixture', host: 'fixture' }, {
                    draftId: 'draft', clipId: clip.id, directory: DIR, sessionId, stageId: 'temporary',
                }, draft?.draftId ?? null, Date.now() + 60000);
                globalThis.fetch = async url => {
                    if (!String(url).includes('/api/video-frames/')) throw new Error('network disabled');
                    requests.push(String(url).split('/').at(-1) ?? '');
                    return Response.json({ ok: true });
                };
                const text = 'echo [clip.mp4]';
                renderProbe({ draft, inputMode: 'shell', text, sessionPhase: 'idle', uploadTarget: 'video' });
                await act(async () => { await submission.handleSubmit(); });
                expect(sentCalls.map(call => call.content)).toEqual([text]);
                expect(useInputStore.getState().attachedFiles).toEqual([]);
                expect(requests).toEqual(['release']);
                expect(frameStage(clip)).toBe('expired');
                expect(fixture.write).not.toHaveBeenCalled();
            } finally {
                globalThis.fetch = fetch;
                discardFrameStage(clip);
                act(() => fixture.restore());
            }
        });
    }

    for (const command of ['Watch', '/debug']) for (const clear of [false, true]) {
        test(`rejected ${command} restores the transcript and ${clear ? 'clear' : 'pin'} on retry`, async () => {
            const identity = { runtimeKey: getRuntimeKey(), directory: DIR, sessionId: PARENT_ID };
            const fixture = reviewedNarrationFixture(identity, clear);
            const attempts: Array<Parameters<NonNullable<ProbeProps['sendMessage']>>[4]> = [];
            const sent = async () => act(async () => { await submission.handleSubmit(); });
            try {
                const props: ProbeProps = { sessionPhase: 'idle', uploadTarget: 'video', text: `${command} [clip.mp4]`,
                    sendMessage: async (_text, _provider, _model, _agent, files) => {
                        attempts.push(files);
                        if (attempts.length === 1) throw new Error('prompt rejected');
                    } };
                renderProbe(props);
                await sent();
                const restored = useInputStore.getState().getAttachedFiles(identity);
                expect(attempts).toHaveLength(1);
                expect(restored.map(file => file.sourceDocumentId)).toEqual([fixture.clip.id, fixture.clip.id]);
                expect(restored[0].file).toBe(fixture.clip.file);
                expect(restored[0].saveOnSend).toBe(true);
                expect(restored[0].videoFrames?.frames).toEqual(clear ? undefined : [fixture.frame]);
                expect(restored[0].videoFrameState).toBe(clear ? 'cleared' : undefined);
                act(() => liveText.set(props.text));
                await sent();
                expect(attempts).toHaveLength(2);
                for (const files of attempts) {
                    expect(files?.map(file => file.filename)).toEqual(['clip.mp4', 'clip.mp4.transcript.txt']);
                    expect(files?.[0].videoFrames?.frames).toEqual(clear ? undefined : [fixture.frame]);
                    expect(files?.[1].dataUrl).toBe(restored[1].dataUrl);
                }
                expect(fixture.start).toHaveBeenCalledTimes(1);
                expect(fixture.commits).toHaveLength(1);
                expect(fixture.write).not.toHaveBeenCalled();
            } finally { act(() => fixture.restore()); }
        });
    }

    for (const [uploadTarget, inputMode] of [['send', 'normal'], ['parallel', 'normal'], ['parallel', 'shell']] as const) {
        test(`${uploadTarget} prepares one transcript only in normal mode (${inputMode})`, async () => {
            const f = narrationFixture(getChatDraftIdentityKey({ runtimeKey: getRuntimeKey(), directory: DIR, sessionId: PARENT_ID }));
            const projects = useProjectsStore.getState();
            const launch = spyOn(useMultiRunStore.getState(), 'createMultiRun').mockResolvedValue(null);
            const error = spyOn(toast, 'error').mockReturnValue('failed');
            try {
                useProjectsStore.setState({ projects: [{ id: 'project', path: DIR }], activeProjectId: 'project' });
                useConfigStore.setState({ currentProviderId: 'prov', currentModelId: 'mod' });
                f.select();
                renderProbe({ text: 'Watch [clip.mp4]', sessionPhase: 'idle', uploadTarget, inputMode });
                if (uploadTarget === 'parallel') {
                    act(() => parallelComposer.enter());
                    act(() => parallelComposer.addModel({ providerID: 'other', modelID: 'second' }));
                }
                expect(f.start).not.toHaveBeenCalled();
                await act(async () => { await submission.handleSubmit(); });
                expect(f.start).toHaveBeenCalledTimes(inputMode === 'normal' ? 1 : 0);
                if (uploadTarget === 'parallel') {
                    const params = launch.mock.calls[0][0];
                    expect(params.groups?.[0].models).toHaveLength(2);
                    if (inputMode === 'shell') {
                        expect(f.write).not.toHaveBeenCalled();
                        expect(params.files).toBeUndefined();
                    } else expect(params.files?.map((file) => file.filename)).toEqual(['/repo/clip.mp4', 'clip.mp4.transcript.txt']);
                } else {
                    expect(sentCalls[0].files).toEqual(['clip.mp4', 'clip.mp4.transcript.txt']);
                }
            } finally {
                launch.mockRestore();
                error.mockRestore();
                f.restore();
                useProjectsStore.setState(projects, true);
            }
        });
    }

    for (const change of ['session', 'failure after switch', 'text', 'attachment', 'retry', 'shell', 'new variant']) {
        test(`parallel completion respects the submitted draft and later edits: ${change}`, async () => {
            const owner = { runtimeKey: getRuntimeKey(), directory: DIR, sessionId: PARENT_ID };
            const f = narrationFixture(getChatDraftIdentityKey(owner));
            const projects = useProjectsStore.getState();
            const probe = spyOn(metadata, 'probeVideoMetadata').mockResolvedValue({ sizeBytes: 4, duration: 1 });
            const overview = spyOn(useUIStore.getState(), 'setRunOverviewKey').mockImplementation(() => {});
            const started = deferred<void>();
            const release = deferred<void>();
            const result = { groupSlug: 'test', groupKey: 'test', sessionIds: ['one', 'two'], firstSessionId: 'one', failedCount: 0 };
            const launch = spyOn(useMultiRunStore.getState(), 'createMultiRun').mockImplementationOnce(async () => {
                started.resolve();
                await release.promise;
                return change === 'retry' || change === 'failure after switch' ? null : result;
            }).mockResolvedValue(result);
            const error = spyOn(toast, 'error').mockReturnValue('failed');
            const later = { ...f.clips[0], id: 'later', filename: 'later.mp4', file: new File(['new'], 'later.mp4', { type: 'video/mp4' }) };
            const other = { ...owner, sessionId: OTHER_ID };
            const switched = change === 'session' || change === 'failure after switch';
            const text = 'Watch [clip.mp4]';
            const props = { text, sessionPhase: 'idle', uploadTarget: 'parallel' } as const;
            try {
                useProjectsStore.setState({ projects: [{ id: 'project', path: DIR }], activeProjectId: 'project' });
                useConfigStore.setState({ currentProviderId: 'prov', currentModelId: 'mod' });
                renderProbe(props);
                act(() => parallelComposer.enter());
                act(() => parallelComposer.addModel({ providerID: 'other', modelID: 'second' }));
                let sending!: Promise<void>;
                await act(async () => {
                    sending = submission.handleSubmit();
                    await started.promise;
                });
                expect(launch.mock.calls[0][0].files?.map(file => file.filename)).toEqual(['/repo/clip.mp4']);
                const input = useInputStore.getState();
                if (switched) {
                    act(() => input.selectAttachmentDraft(other));
                    renderProbe({ ...props, sessionId: OTHER_ID });
                }
                if (change === 'shell') renderProbe({ ...props, inputMode: 'shell', text: 'pwd' });
                if (change === 'text') liveText.set('edited prompt');
                if (change === 'new variant') act(() => parallelComposer.addVariant());
                const target = switched ? other : owner;
                if (switched || change === 'attachment') {
                    rememberFrameStage(later, { current: () => true, host: 'test', runtimeId: 'test' }, {
                        draftId: 'draft', stageId: 'stage', clipId: later.id, directory: DIR, sessionId: target.sessionId,
                    }, null, Date.now() + 60000);
                    act(() => input.restoreAttachedFiles([later], target));
                }
                await act(async () => { release.resolve(); await sending; });
                if (change === 'retry') {
                    expect(liveText.get()).toBe(text);
                    expect(input.getAttachedFiles(owner)).toHaveLength(1);
                    expect(parallelComposer.isLaunching).toBe(false);
                    await act(async () => { await submission.handleSubmit(); });
                    expect(launch).toHaveBeenCalledTimes(2);
                    expect(f.write).toHaveBeenCalledTimes(1);
                }
                if (switched || change === 'attachment') {
                    expect(input.getAttachedFiles(target)).toEqual([later]);
                    expect(frameStage(later)).toMatchObject({ confirmed: target.sessionId });
                }
                if (change === 'failure after switch') expect(input.getAttachedFiles(owner)[0].serverPath).toBe('/repo/clip.mp4');
                else expect(input.getAttachedFiles(owner)).toEqual(change === 'attachment' ? [later] : []);
                const unchanged = change === 'retry' || change === 'attachment';
                expect(overview).toHaveBeenCalledTimes(unchanged ? 1 : 0);
                if (change === 'new variant') expect(parallelComposer.state?.active).toBe(1);
                expect(liveText.get()).toBe(unchanged ? '' : change === 'text' ? 'edited prompt' : change === 'shell' ? 'pwd' : text);
            } finally {
                discardFrameStage(later);
                overview.mockRestore(); probe.mockRestore(); launch.mockRestore(); error.mockRestore();
                act(() => f.restore());
                useProjectsStore.setState(projects, true);
            }
        });
    }

    test('a mixed parallel launch waits for the image model and retains direct video for its sibling', async () => {
        const f = narrationFixture(getChatDraftIdentityKey({ runtimeKey: getRuntimeKey(), directory: DIR, sessionId: PARENT_ID }));
        const projects = useProjectsStore.getState();
        const launch = spyOn(useMultiRunStore.getState(), 'createMultiRun').mockResolvedValue(null);
        const error = spyOn(toast, 'error').mockReturnValue('failed');
        const probe = spyOn(metadata, 'probeVideoMetadata').mockResolvedValue({ sizeBytes: 4, duration: 122 });
        const started = deferred<void>();
        const release = deferred<void>();
        const capture = spyOn(keyframes, 'extractFrames').mockImplementation(async (_, times) => {
            started.resolve();
            await release.promise;
            return times.map(ms => ({ ms, pinned: false, url: 'data:image/jpeg;base64,AA==' }));
        });
        try {
            useProjectsStore.setState({ projects: [{ id: 'project', path: DIR }], activeProjectId: 'project' });
            useConfigStore.setState({ currentProviderId: 'opencode', currentModelId: 'watch', getModelMetadata: (providerId, id) => ({
                providerId, id, modalities: { input: id === 'watch' ? ['text', 'image', 'video'] : ['text', 'image'] },
            }) });
            renderProbe({ text: 'Watch [clip.mp4]', sessionPhase: 'idle', uploadTarget: 'parallel' });
            act(() => parallelComposer.enter());
            act(() => parallelComposer.addModel({ providerID: 'other', modelID: 'vision' }));
            expect(parallelComposer.frameModel?.id).toBe('vision');
            await act(async () => {
                const sending = submission.handleSubmit();
                await started.promise;
                expect(launch).not.toHaveBeenCalled();
                expect(f.write).not.toHaveBeenCalled();
                release.resolve();
                await sending;
            });
            const files = launch.mock.calls[0][0].files ?? [];
            const watch = await filesForModel({ providerID: 'opencode', modelID: 'watch' }, files, DIR, () => true);
            const vision = await filesForModel({ providerID: 'other', modelID: 'vision' }, files, DIR, () => true);
            expect(watch.map(file => file.mime)).toEqual(['video/mp4', 'text/plain']);
            expect(vision.filter(file => file.mime === 'image/jpeg')).toHaveLength(12);
            expect(vision.some(file => file.mime === 'video/mp4')).toBe(false);
            expect(f.write).toHaveBeenCalledTimes(1);
        } finally {
            capture.mockRestore(); probe.mockRestore(); launch.mockRestore(); error.mockRestore(); f.restore();
            useProjectsStore.setState(projects, true);
        }
    });

    for (const uploadTarget of ['btw', 'parallel'] as const) {
        test(`${uploadTarget} keeps small media for the receiving model even when the parent only accepts text`, async () => {
            const config = useConfigStore.getState();
            const projects = useProjectsStore.getState();
            const input = useInputStore.getState();
            useProjectsStore.setState({ projects: [{ id: 'project', path: DIR }], activeProjectId: 'project' });
            useConfigStore.setState({
                currentProviderId: 'prov', currentModelId: 'mod',
                getModelMetadata: (providerId, id) => ({ providerId, id, modalities: { input: id === 'viewer' ? ['text', 'video'] : ['text'] } }),
            });
            const error = spyOn(toast, 'error').mockReturnValue('failed');
            const save = spyOn(input, 'saveAttachmentsHeldForSend').mockResolvedValue(['clip.mp4']);
            try {
                input.setAttachedFiles([{
                    id: 'clip', file: new File(['video'], 'clip.mp4', { type: 'video/mp4' }), filename: 'clip.mp4', mimeType: 'video/mp4',
                    size: 5, source: 'local', dataUrl: 'data:video/mp4;base64,dmlkZW8=', saveOnSend: true,
                }]);
                renderProbe({ text: 'Watch [clip.mp4]', sessionPhase: 'idle', uploadTarget });
                if (uploadTarget === 'parallel') {
                    act(() => parallelComposer.enter());
                    act(() => parallelComposer.addModel({ providerID: 'google', modelID: 'viewer' }));
                }
                await act(async () => { await submission.handleSubmit(); });
                expect(save).toHaveBeenCalledTimes(1);
                expect(save.mock.calls[0][3]?.mediaInputs).toContain('video');
                expect(sentCalls).toEqual([]);
            } finally {
                save.mockRestore();
                error.mockRestore();
                useInputStore.setState(input, true);
                useConfigStore.setState(config, true);
                useProjectsStore.setState(projects, true);
            }
        });
    }

    test('a second Enter during intake sends the message and its image once', async () => {
        const intake = deferred<boolean>();
        renderProbe({ text: 'see photo', sessionPhase: 'idle', waitForPendingAttachments: () => intake.promise });
        const first = submission.handleSubmit();
        renderProbe({ text: 'see photo', sessionPhase: 'idle', waitForPendingAttachments: () => intake.promise });
        const second = submission.handleSubmit();

        renderProbe({ text: 'see photo', sessionPhase: 'idle', filesToSend: ['photo.png'] });
        intake.resolve(true);
        await act(async () => { await Promise.all([first, second]); });

        expect(sentCalls).toEqual([{ content: 'see photo', delivery: undefined, sessionId: PARENT_ID, files: ['photo.png'] }]);
    });

    test('leaving and returning during intake cannot submit a replacement shell command', async () => {
        const intake = deferred<boolean>();
        renderProbe({ text: 'first', inputMode: 'shell', sessionPhase: 'idle', waitForPendingAttachments: () => intake.promise });
        let pending!: Promise<void>;
        await act(async () => { pending = submission.handleSubmit(); });
        renderProbe({ text: 'second', inputMode: 'shell', sessionPhase: 'idle', sessionId: OTHER_ID });
        renderProbe({ text: 'replacement', inputMode: 'shell', sessionPhase: 'idle' });
        await act(async () => { intake.resolve(true); await pending; });
        expect(sentCalls).toEqual([]);
        expect(liveText.get()).toBe('replacement');
    });

    test('opening another session during intake does not send that draft (#8013)', async () => {
        const intake = deferred<boolean>();
        renderProbe({ text: 'photo caption', sessionPhase: 'idle', waitForPendingAttachments: () => intake.promise });
        const submit = submission.handleSubmit();
        renderProbe({ text: 'unfinished B', sessionPhase: 'idle', sessionId: OTHER_ID });
        intake.resolve(true);
        await act(async () => { await submit; });

        expect(sentCalls).toEqual([]);
    });

    test('Send in another session goes out once while the first still waits for its attachment', async () => {
        const intake = deferred<boolean>();
        renderProbe({ text: 'draft A', sessionPhase: 'idle', waitForPendingAttachments: () => intake.promise });
        const sendA = submission.handleSubmit();
        renderProbe({ text: 'draft B', sessionPhase: 'idle', sessionId: OTHER_ID });
        await act(async () => { await submission.handleSubmit(); });

        const sentB = [{ content: 'draft B', delivery: undefined, sessionId: OTHER_ID }];
        expect(sentCalls).toEqual(sentB);

        liveText.set('next B');
        intake.resolve(true);
        await act(async () => { await sendA; });
        expect(sentCalls).toEqual(sentB);
        expect(liveText.get()).toBe('next B');
    });

    test('each queued row sent during intake goes out once beside the draft', async () => {
        const intake = deferred<boolean>();
        const rows = [queuedRow('q_1'), queuedRow('q_2')];
        const waiting: ProbeProps = { text: 'draft', sessionPhase: 'busy', queuedMessages: rows, waitForPendingAttachments: () => intake.promise };
        renderProbe(waiting);
        const sendRow = (id: string) => submission.handleSubmit({ queuedOnly: true, queuedMessageId: id, delivery: 'steer' });
        const sends = [sendRow('q_1'), sendRow('q_1'), sendRow('q_2'), submission.handleSubmit()];

        renderProbe({ ...waiting, waitForPendingAttachments: undefined });
        intake.resolve(true);
        await act(async () => { await Promise.all(sends); });

        expect(sentCalls.map(({ content }) => content).sort()).toEqual(['draft', 'row q_1', 'row q_2']);
    });

    test('a starter picked during intake leaves with the draft it was added to', async () => {
        const intake = deferred<boolean>();
        renderProbe({ text: 'caption', sessionPhase: 'idle', waitForPendingAttachments: () => intake.promise });
        const send = submission.handleSubmit();
        await act(async () => { await submission.handleSubmit({ presetText: 'Use the starter\ncaption' }); });
        expect(liveText.get()).toBe('Use the starter\ncaption');

        intake.resolve(false);
        await act(async () => { await send; });
        expect(sentCalls.map(({ content }) => content)).toEqual(['Use the starter\ncaption']);
        expect(liveText.get()).toBe('');
    });

    test('a different starter stays in the composer while the first one is sent', async () => {
        const intake = deferred<boolean>();
        renderProbe({ text: '', sessionPhase: 'idle', waitForPendingAttachments: () => intake.promise });
        const first = submission.handleSubmit({ presetText: 'starter one' });
        const repeated = submission.handleSubmit({ presetText: 'starter one' });
        expect(liveText.get()).toBe('');
        const other = submission.handleSubmit({ presetText: 'starter two' });

        intake.resolve(false);
        await act(async () => { await Promise.all([first, repeated, other]); });
        expect(sentCalls.map(({ content }) => content)).toEqual(['starter one']);
        expect(liveText.get()).toBe('starter two');
    });

    test('a new Chat using the same attachment slot cannot inherit a waiting Send', async () => {
        const intake = deferred<boolean>();
        const draft: NewSessionDraftState = { draftId: 80, open: true, target: 'chat', parentID: null, directoryOverride: null };
        renderProbe({ text: 'old chat', sessionPhase: 'idle', draft, waitForPendingAttachments: () => intake.promise });
        let pending!: Promise<void>;
        await act(async () => { pending = submission.handleSubmit(); });
        renderProbe({ text: 'new chat', sessionPhase: 'idle', draft: { ...draft, draftId: 81 } });
        await act(async () => { intake.resolve(true); await pending; });
        expect(sentCalls).toEqual([]);
        expect(liveText.get()).toBe('new chat');
    });

    for (const startMode of ['normal', 'shell'] as const) for (const timing of ['before click', 'while starting', 'switch back', 'unchanged', 'new text', 'new target']) {
        test(`Start and Send from ${startMode} mode: ${timing}`, async () => {
            const space = stoppedSpace();
            const identity = { runtimeKey: getRuntimeKey(), directory: DIR, sessionId: PARENT_ID };
            const fixture = narrationFixture(getChatDraftIdentityKey(identity));
            const probe = spyOn(metadata, 'probeVideoMetadata').mockResolvedValue({ sizeBytes: 4 });
            const errorToast = spyOn(toast, 'error').mockReturnValue('toast');
            const start = spyOn(spaceRepair, 'runSpaceAction').mockResolvedValue(undefined);
            try {
                useSpacesStore.setState({ journey: new Map([[SPACE_ID, space]]) });
                const calls: Array<Parameters<NonNullable<ProbeProps['sendMessage']>>> = [];
                const props: ProbeProps = { text: 'keep [clip.mp4]', inputMode: startMode, uploadTarget: 'video', sessionPhase: 'idle',
                    sendMessage: async (...args) => { calls.push(args); },
                    spaceTarget: { requestId: null, directory: space.directory } };
                const changeMode = () => renderProbe({ ...props, inputMode: startMode === 'normal' ? 'shell' : 'normal' });
                renderProbe(props);
                await act(async () => { await submission.handleSubmit(); });
                expect(fixture.write).not.toHaveBeenCalled();
                if (timing === 'before click') changeMode();
                startAndSend(errorToast.mock.calls[0]?.[1]?.action);
                if (timing === 'while starting' || timing === 'switch back') changeMode();
                if (timing === 'switch back') renderProbe(props);
                if (timing === 'new text') liveText.set('do not submit this');
                if (timing === 'new target') renderProbe({ ...props, spaceTarget: null });
                await act(async () => {
                    useSpacesStore.setState({ journey: new Map<string, SpaceEntry>([[SPACE_ID, { ...space, state: 'running' }]]) });
                    useSpacesStore.getState().noteAction(SPACE_ID, null);
                });
                expect(queuedDrafts).toEqual([]);
                expect(start).toHaveBeenCalledTimes(timing === 'before click' ? 0 : 1);
                if (timing === 'unchanged') {
                    expect(calls.map(args => [args[0], args[8]])).toEqual([[props.text, startMode]]);
                    expect(fixture.write).toHaveBeenCalledTimes(startMode === 'normal' ? 1 : 0);
                    expect(calls[0][4]?.map(file => file.filename)).toEqual(startMode === 'normal' ? ['clip.mp4'] : []);
                } else {
                    expect(calls).toEqual([]);
                    expect(liveText.get()).toBe(timing === 'new text' ? 'do not submit this' : props.text);
                    expect(fixture.write).not.toHaveBeenCalled();
                    expect(useInputStore.getState().attachedFiles).toEqual(fixture.clips);
                }
            } finally { start.mockRestore(); errorToast.mockRestore(); probe.mockRestore(); act(() => fixture.restore()); }
        });
    }

    test('a Start and Send that becomes ready during intake keeps its text beside what was typed', async () => {
        const space = stoppedSpace();
        const directory = space.directory;
        const errorToast = spyOn(toast, 'error').mockImplementation(() => 'toast');
        try {
            useSpacesStore.setState({ journey: new Map([[SPACE_ID, space]]) });
            const shown: ProbeProps = { text: '', sessionPhase: 'idle', spaceTarget: { requestId: null, directory } };
            renderProbe(shown);
            await act(async () => { await submission.handleSubmit({ presetText: 'held starter' }); });

            startAndSend(errorToast.mock.calls[0]?.[1]?.action);

            const intake = deferred<boolean>();
            renderProbe({ ...shown, text: 'typed since', waitForPendingAttachments: () => intake.promise });
            const send = submission.handleSubmit();
            act(() => {
                useSpacesStore.setState({ journey: new Map<string, SpaceEntry>([[SPACE_ID, { ...space, state: 'running' }]]) });
                useSpacesStore.getState().noteAction(SPACE_ID, null);
            });
            expect(liveText.get()).toContain('typed since');
            expect(liveText.get()).toContain('held starter');

            intake.resolve(false);
            await act(async () => { await send; });
            expect(sentCalls).toHaveLength(1);
            expect(sentCalls[0]?.content).toContain('held starter');
        } finally {
            errorToast.mockRestore();
        }
    });

    test('a command still running does not hold the next message', async () => {
        const undo = deferred<void>();
        const { handleSlashUndo } = useSessionUIStore.getState();
        useSessionUIStore.setState({ handleSlashUndo: () => undo.promise });
        try {
            renderProbe({ text: '/undo', sessionPhase: 'idle' });
            let command!: Promise<void>;
            await act(async () => { command = submission.handleSubmit(); });
            expect(liveText.get()).toBe('');

            renderProbe({ text: 'next message', sessionPhase: 'idle' });
            await act(async () => { await submission.handleSubmit(); });
            expect(sentCalls.map(({ content }) => content)).toEqual(['next message']);

            undo.resolve(undefined);
            await act(async () => { await command; });
        } finally {
            useSessionUIStore.setState({ handleSlashUndo });
        }
    });

    test('expands snippets against the owning column directory instead of the main chat directory', async () => {
        const { useSnippetsStore } = await import('@/stores/useSnippetsStore');
        const mainDir = '/repo-main';
        const sideDir = '/nodes/f0f00f5875a1/home/dev/side';
        const priorSessionDir = useSessionUIStore.getState().currentSessionDirectory;
        const expandCalls: Array<{ text: string; directory?: string | null }> = [];
        const expandSpy = spyOn(useSnippetsStore.getState(), 'expandText').mockImplementation(async (text, directory) => {
            expandCalls.push({ text, directory });
            return directory === sideDir ? 'expanded from side' : 'expanded from main';
        });
        try {
            useSessionUIStore.setState({ currentSessionDirectory: mainDir });
            renderProbe({ text: '#deploy', sessionPhase: 'idle', directory: sideDir });
            await act(async () => { await submission.handleSubmit(); });

            expect(expandCalls).toEqual([{ text: '#deploy', directory: sideDir }]);
            expect(sentCalls.map(({ content }) => content)).toEqual(['expanded from side']);
        } finally {
            expandSpy.mockRestore();
            useSessionUIStore.setState({ currentSessionDirectory: priorSessionDir });
        }
    });

    test('does not post subsequent snippet expansions to a new server when runtime switches mid-expansion', async () => {
        const { switchRuntimeEndpoint } = await import('@/lib/runtime-switch');
        const originalFetch = globalThis.fetch;
        const firstExpand = deferred<Response>();
        const postedUrls: string[] = [];
        let calls = 0;
        globalThis.fetch = async (input, init) => {
            const req = new Request(input, init);
            if (req.url.includes('/api/config/snippets/expand')) {
                postedUrls.push(req.url);
                calls += 1;
                if (calls === 1) return firstExpand.promise;
                return Response.json({ text: 'expanded on B' });
            }
            return new Response(null, { status: 404 });
        };
        try {
            switchRuntimeEndpoint({ apiBaseUrl: 'https://server-a.example', runtimeKey: 'host:server-a' });
            renderProbe({
                text: '#prompt-snip',
                sessionPhase: 'idle',
                queuedMessages: [{
                    id: 'q1',
                    content: '#queued-snip',
                    text: '#queued-snip',
                    createdAt: 1,
                }],
            });
            let submitPromise!: Promise<void>;
            await act(async () => { submitPromise = submission.handleSubmit(); });
            expect(postedUrls).toHaveLength(1);
            expect(new URL(postedUrls[0]).origin).toBe('https://server-a.example');

            switchRuntimeEndpoint({ apiBaseUrl: 'https://server-b.example', runtimeKey: 'host:server-b' });
            firstExpand.resolve(Response.json({ text: 'expanded on A' }));
            await act(async () => { await submitPromise; });

            expect(postedUrls.filter((url) => new URL(url).origin === 'https://server-b.example')).toEqual([]);
            expect(sentCalls).toEqual([]);
            expect(restoredQueuedCalls).toEqual([{ count: 1, runtimeKey: 'host:server-a' }]);
        } finally {
            globalThis.fetch = originalFetch;
            switchRuntimeEndpoint({ apiBaseUrl: '', runtimeKey: 'url:default' });
        }
    });
});
