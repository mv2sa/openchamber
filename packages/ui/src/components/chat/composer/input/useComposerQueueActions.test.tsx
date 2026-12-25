import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { installHookTestDom } from '@/components/session/sidebar/test-utils/testDom';
import { useConnectionRecoveryStore } from '@/components/connection/connectionRecovery';
import { getChatDraftIdentityKey, readChatDraft, writeChatDraft, type ChatDraftIdentity } from '@/lib/chatDraftPersistence';
import * as metadata from '@/lib/video/metadata';
import { useHeldQueuedSendRestore } from '@/hooks/useHeldQueuedSendRestore';
import { useQueueActionScope } from '@/hooks/useQueueActionScope';
import { useHeldQueuedSendStore } from '@/stores/useHeldQueuedSendStore';
import { useInputStore } from '@/sync/input-store';
import { discardFrameStage, frameStage, rememberFrameStage } from '@/sync/staged-video';
import { useConfigStore } from '@/stores/useConfigStore';
import { attachedFilesForModel } from '@/sync/model-attachment-paths';
import { serverAttachmentSchema, toAttachedFile, toServerAttachment } from '@/stores/messageQueueAttachments';
import { saveAttachmentsHeldForSend } from './saveAttachmentsHeldForSend';
import { attachmentsCitedIn } from '@/lib/attachmentIdentity';
import { narrationFixture, reviewedNarrationFixture } from './videoNarration.test-utils';
import { createComposerText } from '../state/composerText';
import type { MessageQueueTarget, QueuedMessage } from '@/stores/messageQueueStore';
import type { ComposerSendHandlers } from './composerSendHandlers';
import { useComposerQueueActions } from './useComposerQueueActions';
import { offerComposerVideo } from './useComposerFileIntake';
import { useComposerVideoOffer } from '@/hooks/useComposerVideoOffer';
import type { ComposerReference } from '../composerReferences';

type Session = { identity: ChatDraftIdentity; target: MessageQueueTarget; text: string; inputMode?: 'normal' | 'shell'; references?: ComposerReference[]; reveal?: React.Dispatch<React.SetStateAction<string | null>> };
const sessionA: Session = {
    identity: { runtimeKey: 'runtime', directory: '/repo', sessionId: 'ses_a' },
    target: { runtimeKey: 'runtime', directory: '/repo', sessionId: 'ses_a' },
    text: 'question in A',
};
const sessionB: Session = {
    identity: { runtimeKey: 'runtime', directory: '/repo', sessionId: 'ses_b' },
    target: { runtimeKey: 'runtime', directory: '/repo', sessionId: 'ses_b' },
    text: 'unsent draft in B',
};

const queued: Array<{ sessionId: string; content: string }> = [];
const queuedInputs: unknown[] = [];
const queuedContext: unknown[] = [];
let releaseFileReads: () => void = () => {};
let fileReadsPending = false;
let fileReadWaits = 0;
let queueActions: ReturnType<typeof useComposerQueueActions>;
let composerMessage = '';
let liveText = createComposerText('');
let takenForEdit: QueuedMessage | null = null;
let takeForEdit: Promise<void> = Promise.resolve();
const shownDraft: React.RefObject<ChatDraftIdentity | null> = { current: null };
const composerRef = { current: null };
const restoredDrafts: Array<{ sessionId: string | null | undefined; text: string }> = [];
let mentionRead: Promise<void> = Promise.resolve();
let queueWrite: Promise<void> = Promise.resolve();
let queueFailure: Error | null = null;
let dom: ReturnType<typeof installHookTestDom>;
let root: Root;

const sendHandlers: ComposerSendHandlers = {
    preparationsRef: { current: new Map() },
    handleSubmitRef: { current: async () => {} },
    handleQueueMessageRef: { current: async () => {} },
};

// Waits like the composer does while picked files are still being read; one shared
// composer serves every session, as ChatInput does across a session switch.
const waitForPendingAttachments = async (): Promise<boolean> => {
    fileReadWaits += 1;
    if (!fileReadsPending) return false;
    await new Promise<void>((resolve) => {
        const releaseEarlier = releaseFileReads;
        releaseFileReads = () => { releaseEarlier(); resolve(); };
    });
    fileReadsPending = false;
    return true;
};

function Probe({ session }: { session: Session }) {
    const composerText = React.useMemo(() => createComposerText(session.text), [session.text]);
    liveText = composerText;
    useHeldQueuedSendRestore(getChatDraftIdentityKey(session.identity), null);
    useComposerVideoOffer(composerRef, getChatDraftIdentityKey(session.identity), null);
    React.useEffect(() => { shownDraft.current = session.identity; }, [session.identity]);
    queueActions = useComposerQueueActions({
        inlineContext: {
            isMobileCommentOpen: () => false, hasDrafts: false,
            attachmentsToSend: (text) => attachmentsCitedIn(text, useInputStore.getState().getAttachedFiles(session.identity)),
            inlineDraftTarget: null, consumeDrafts: () => [],
        },
        attachmentWork: { waitForPendingAttachments },
        largePasteState: { largeTextPasteOffer: null },
        i18n: { t: (key) => key },
        draftText: { composerText, setMessage: (next: string) => { composerMessage = next; }, currentChatDraftIdentityRef: shownDraft },
        draftHistory: {
            restoreDraft: (target, text) => { restoredDrafts.push({ sessionId: target?.sessionId, text }); },
            clearDraft: (target) => {
                if (!target) return;
                if (shownDraft.current && getChatDraftIdentityKey(shownDraft.current) === getChatDraftIdentityKey(target)) composerMessage = '';
                writeChatDraft(target, '', []);
            },
        },
        editorState: { composerRef },
        sendHandlers,
        sendAvailability: { getCurrentInputSnapshot: () => ({ message: composerText.get(), hasContent: true }) },
        sessionScope: {
            currentSessionId: session.identity.sessionId, inputMode: session.inputMode ?? 'normal',
            sendHeldByMissingFolderRef: { current: () => false },
            consumePendingSyntheticParts: (target, only) => useInputStore.getState().consumePendingSyntheticParts(target, only),
            projectActionsRef: { current: null }, clearAttachedFiles: useInputStore.getState().clearAttachedFiles, chatDraftIdentity: session.identity,
        },
        queueState: {
            messageQueueTarget: session.target, queueActionScope: useQueueActionScope(getChatDraftIdentityKey(session.identity)),
            addToQueue: async (target, message) => {
                await queueWrite;
                if (queueFailure) throw queueFailure;
                queued.push({ sessionId: target.sessionId, content: message.content });
                queuedInputs.push(message);
                queuedContext.push(...(message.context ?? []));
            },
            popQueuedToInput: async () => {
                await takeForEdit;
                return takenForEdit;
            },
        },
        language: {
            guestCommands: [{ guestId: 'demo', guestName: 'Demo', command: { name: 'task' } }],
            readSessionMentionsBeforeSend: async () => true, linkedReferences: session.references ?? [],
            setOpenSharedPageKey: session.reveal ?? (() => {}),
            availableSkills: [], referenceLinksIn: () => [], sessionMentionsIn: () => [], rememberSessionMentions: () => {},
        },
        selection: { currentProviderId: 'provider', currentModelId: 'model', currentModelMetadata: undefined, mailboxTarget: null, currentAgentName: undefined, currentVariant: 'high' },
        mentionAttachments: {
            sanitizeAttachmentsForSend: (attachments) => [...(attachments ?? [])],
            prepareReadOnSendMentions: async () => {
                await mentionRead;
                return { status: 'ready', prepared: new Map() };
            },
            mentionableAgents: () => [],
            extractInlineFileMentions: (text) => ({ sanitizedText: text, attachments: [] }),
        },
        referenceDrafts: { setLinkedReferencesFor: () => {}, updateLinkedReferencesFor: () => {}, updateLinkedReferences: () => {} },
        preferences: { isMobile: false },
        mobileShell: { mobileShell: { holdSend: () => {} } },
    });
    sendHandlers.handleQueueMessageRef.current = queueActions.handleQueueMessage;
    return null;
}

const render = (session: Session) => act(() => { root.render(<Probe session={session} />); });
const finishFileReads = () => act(async () => {
    for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
    releaseFileReads();
    for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
});

beforeEach(() => {
    dom = installHookTestDom();
    root = createRoot(dom.container);
    queued.length = 0;
    queuedInputs.length = 0;
    queuedContext.length = 0;
    sendHandlers.preparationsRef.current.clear();
    sendHandlers.handleSubmitRef.current = async () => {};
    composerMessage = '';
    takenForEdit = null;
    takeForEdit = Promise.resolve();
    restoredDrafts.length = 0;
    mentionRead = Promise.resolve();
    queueWrite = Promise.resolve();
    queueFailure = null;
    useInputStore.getState().setPendingSyntheticParts(null);
    useHeldQueuedSendStore.setState({ held: {} });
    fileReadsPending = false;
    releaseFileReads = () => {};
    fileReadWaits = 0;
    render(sessionA);
});

test('editing during narration prevents Queue from taking the replacement text', async () => {
    const f = narrationFixture(getChatDraftIdentityKey(sessionA.identity));
    try {
        f.select();
        render({ ...sessionA, text: 'Watch [clip.mp4]' });
        f.finish.mockImplementationOnce(async () => { liveText.set('new caption'); return { text: 'late' }; });
        await act(async () => { await queueActions.handleQueueMessage(); });
        expect(f.cancel).toHaveBeenCalledTimes(1);
        expect(f.write).not.toHaveBeenCalled();
        expect(queuedInputs).toHaveLength(0);
        expect(liveText.get()).toBe('new caption');
    } finally { f.restore(); }
});

test('Queue prepares the transcript once before handing the message to the queue', async () => {
    const f = narrationFixture(getChatDraftIdentityKey(sessionA.identity));
    try {
        f.select();
        render({ ...sessionA, text: 'Watch [clip.mp4]' });
        expect(f.start).not.toHaveBeenCalled();
        await act(async () => { await queueActions.handleQueueMessage(); });
        expect(f.start).toHaveBeenCalledTimes(1);
        expect(queuedInputs[0]).toMatchObject({
            attachments: [{ filename: 'clip.mp4', agentPath: '/repo/clip.mp4' }, {
                filename: 'clip.mp4.transcript.txt', mimeType: 'text/plain',
            }],
        });
    } finally { f.restore(); }
});

for (const clear of [false, true]) test(`rejected enqueue keeps the transcript with the ${clear ? 'cleared' : 'edited'} video on retry`, async () => {
    const fixture = reviewedNarrationFixture(sessionA.identity, clear);
    const text = 'Watch [clip.mp4]';
    try {
        render({ ...sessionA, text });
        queueFailure = new Error('queue unavailable');
        await act(async () => { await queueActions.handleQueueMessage(); });
        const restored = useInputStore.getState().getAttachedFiles(sessionA.identity);
        expect(restored.map(file => file.sourceDocumentId)).toEqual([fixture.clip.id, fixture.clip.id]);
        expect(restored[0].file).toBe(fixture.clip.file);
        expect(restored[0].saveOnSend).toBe(true);
        expect(restored[0].videoFrames?.frames).toEqual(clear ? undefined : [fixture.frame]);
        expect(restored[0].videoFrameState).toBe(clear ? 'cleared' : undefined);
        queueFailure = null;
        await act(async () => { await queueActions.handleQueueMessage(); });
        expect(queuedInputs).toHaveLength(1);
        expect(queuedInputs[0]).toMatchObject({ attachments: [
            { filename: 'clip.mp4', agentPath: '/saved/clip.mp4' },
            ...(clear ? [] : [{ mimeType: 'image/jpeg', dataUrl: fixture.frame.url }]),
            { filename: 'clip.mp4.transcript.txt', dataUrl: restored[1].dataUrl },
        ] });
        expect(fixture.commits).toHaveLength(1);
        expect(fixture.start).toHaveBeenCalledTimes(1);
        expect(fixture.write).not.toHaveBeenCalled();
    } finally { act(() => fixture.restore()); }
});

test('queueing stops on a pending page, then keeps its position with a marker when ready', async () => {
    const link = 'https://share.test/p/rp_1';
    const text = `explain ${link} please`;
    const page: ComposerReference = {
        kind: 'shared-page', shareKey: 'rp_1', receivedId: null, host: 'share.test', link,
        title: null, opened: false, contextText: '',
    };
    const revealed: React.SetStateAction<string | null>[] = [];
    render({ ...sessionA, text, references: [page], reveal: (key) => revealed.push(key) });
    await act(async () => { await queueActions.handleQueueMessage(); });
    expect(queued).toEqual([]);
    expect(revealed).toEqual(['shared-page:rp_1']);
    render({ ...sessionA, text, references: [{ ...page, receivedId: 'rp_1', opened: true, title: 'Page', contextText: 'prepared page' }] });
    await act(async () => { await queueActions.handleQueueMessage(); });
    expect(/^explain \[Page [a-f0-9]{8}\] please$/.test(queued[0].content)).toBe(true);
    expect(queuedInputs[0]).toMatchObject({ text: queued[0].content });
    expect(queuedContext[0]).toMatchObject({ text: `${queued[0].content.slice(8, -7)}\nprepared page` });
});

afterEach(() => {
    act(() => { root.unmount(); });
    dom.restore();
    useConnectionRecoveryStore.setState({ actionsUnavailable: false });
});

describe('queueing while picked files are still read', () => {
    test('a mode switch during upload never queues a shell fallback, and a deliberate retry reuses the saved clip', async () => {
        const fixture = narrationFixture(getChatDraftIdentityKey(sessionA.identity));
        const probe = spyOn(metadata, 'probeVideoMetadata').mockResolvedValue({ sizeBytes: 4 });
        const session = { ...sessionA, text: 'watch [clip.mp4]' };
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        try {
            fixture.write.mockImplementationOnce(async () => { await gate; return [{ filename: 'clip.mp4', path: '/saved/clip.mp4' }]; });
            render(session);
            composerMessage = session.text;
            let pending!: Promise<void>;
            await act(async () => { pending = queueActions.handleQueueMessage(); });
            expect(fixture.write).toHaveBeenCalledTimes(1);
            render({ ...session, inputMode: 'shell' });
            await act(async () => { release(); await pending; });
            expect(queued).toEqual([]);
            expect(composerMessage).toBe(session.text);
            expect(useInputStore.getState().attachedFiles[0].agentPath).toBe('/saved/clip.mp4');
            render(session);
            await act(async () => { await queueActions.handleQueueMessage(); });
            expect(queuedInputs).toHaveLength(1);
            expect(queuedInputs[0]).toMatchObject({ content: session.text, attachments: [{ agentPath: '/saved/clip.mp4' }] });
            expect(fixture.write).toHaveBeenCalledTimes(1);
        } finally { probe.mockRestore(); act(() => fixture.restore()); }
    });

    test('a mode switch during a mention read stops Queue even if the prompt mode returns', async () => {
        composerMessage = sessionA.text;
        let release!: () => void;
        mentionRead = new Promise(resolve => { release = resolve; });
        let pending!: Promise<void>;
        await act(async () => { pending = queueActions.handleQueueMessage(); });
        render({ ...sessionA, inputMode: 'shell' });
        render(sessionA);
        await act(async () => { release(); await pending; });
        expect(queued).toEqual([]);
        expect(composerMessage).toBe(sessionA.text);
    });

    test('changing modes between queue uploads retains the first result and leaves the next file local', async () => {
        const fixture = narrationFixture(getChatDraftIdentityKey(sessionA.identity), ['one.mp4', 'two.mp4']);
        const probe = spyOn(metadata, 'probeVideoMetadata').mockResolvedValue({ sizeBytes: 4 });
        const session = { ...sessionA, text: 'watch [one.mp4] [two.mp4]' };
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        try {
            fixture.write.mockImplementationOnce(async () => { await gate; return [{ filename: 'one.mp4', path: '/saved/one.mp4' }]; });
            render(session);
            let pending!: Promise<void>;
            await act(async () => { pending = queueActions.handleQueueMessage(); });
            render({ ...session, inputMode: 'shell' });
            await act(async () => { release(); await pending; });
            expect(queued).toEqual([]);
            expect(fixture.write).toHaveBeenCalledTimes(1);
            expect(useInputStore.getState().attachedFiles).toMatchObject([{ agentPath: '/saved/one.mp4' }, { saveOnSend: true }]);
            render(session);
            await act(async () => { await queueActions.handleQueueMessage(); });
            expect(fixture.write.mock.calls.map(([, files]) => files[0].filename)).toEqual(['one.mp4', 'two.mp4']);
            expect(queuedInputs).toHaveLength(1);
        } finally { probe.mockRestore(); act(() => fixture.restore()); }
    });

    test('a waiting shell fallback cannot resume as a prompt and upload a local clip', async () => {
        const fixture = narrationFixture(getChatDraftIdentityKey(sessionA.identity));
        const text = 'echo [clip.mp4]';
        try {
            render({ ...sessionA, inputMode: 'shell', text });
            fileReadsPending = true;
            const pending = queueActions.handleQueueMessage();
            await Promise.resolve();
            expect(fileReadWaits).toBe(1);
            render({ ...sessionA, inputMode: 'normal', text });
            await finishFileReads();
            await pending;
            expect(fixture.write).not.toHaveBeenCalled();
            expect(queued).toEqual([]);
            expect(useInputStore.getState().attachedFiles).toEqual(fixture.clips);
        } finally { act(() => fixture.restore()); }
    });

    test('a deferred video Send loses its queue fallback when the draft changes during intake', async () => {
        fileReadsPending = true;
        let current = true;
        const pending = queueActions.handleQueueMessage(getChatDraftIdentityKey(sessionA.identity), {
            id: 'video', isCurrent: () => current, onInvalidate: () => () => {},
        });
        await Promise.resolve();
        expect(fileReadWaits).toBe(1);
        current = false;
        render({ ...sessionA, text: 'unfinished' });
        await finishFileReads();
        await pending;
        expect(queued).toEqual([]);
    });
    test('a video picked during a file read stops both resumed and fresh Queue actions', async () => {
        fileReadsPending = true;
        const pending = queueActions.handleQueueMessage();
        await Promise.resolve();
        expect(fileReadWaits).toBe(1);
        let offer: ReturnType<typeof offerComposerVideo>;
        act(() => {
            offer = offerComposerVideo(composerRef, {
                draftKey: getChatDraftIdentityKey(sessionA.identity), newDraftId: null,
                file: new File(['video'], 'clip.mp4', { type: 'video/mp4' }),
                target: { bytes: 20 * 1024 * 1024, resolution: 720 }, t: (key) => key, attach: async () => {},
            });
        });
        await finishFileReads();
        await pending;
        await queueActions.handleQueueMessage();
        expect(queued).toEqual([]);
        act(() => offer?.cancel());
        await queueActions.handleQueueMessage();
        expect(queued).toEqual([{ sessionId: sessionA.identity.sessionId, content: sessionA.text }]);
    });

    test('queues /compact without capturing a model the composer only displays', async () => {
        await render({ ...sessionA, text: '/compact' });
        await queueActions.handleQueueMessage();
        expect(queuedInputs).toEqual([{
            action: 'compact',
            content: '/compact',
            text: '',
        }]);
        expect(composerMessage).toBe('');
    });

    test('restores /compact when its durable queue write fails', async () => {
        queueFailure = new Error('queue unavailable');
        await render({ ...sessionA, text: '/compact' });
        await queueActions.handleQueueMessage();
        expect(restoredDrafts).toEqual([{ sessionId: 'ses_a', text: '/compact' }]);
    });

    test('an outage neither waits for an attachment nor admits a queued message', async () => {
        useConnectionRecoveryStore.setState({ actionsUnavailable: true });
        await queueActions.handleQueueMessage();
        expect(fileReadWaits).toBe(0);
        expect(queued).toEqual([]);
        useConnectionRecoveryStore.setState({ actionsUnavailable: false });
        expect(queued).toEqual([]);
        await queueActions.handleQueueMessage();
        expect(queued).toEqual([{ sessionId: 'ses_a', content: 'question in A' }]);
    });
    test('queues the message in its own session once the files are read', async () => {
        fileReadsPending = true;
        void queueActions.handleQueueMessage();
        await finishFileReads();
        expect(queued).toEqual([{ sessionId: 'ses_a', content: 'question in A' }]);
    });

    test('a second Enter while the files are read queues the message once', async () => {
        fileReadsPending = true;
        void queueActions.handleQueueMessage();
        void queueActions.handleQueueMessage();
        await finishFileReads();
        expect(queued).toEqual([{ sessionId: 'ses_a', content: 'question in A' }]);

        render({ ...sessionA, text: 'next question' });
        await queueActions.handleQueueMessage();
        expect(queued.map(({ content }) => content)).toEqual(['question in A', 'next question']);
    });

    test('another session queues its message while the first still reads files', async () => {
        fileReadsPending = true;
        await act(async () => { void queueActions.handleQueueMessage(); });
        fileReadsPending = false;
        render(sessionB);
        await act(async () => { await queueActions.handleQueueMessage(); });
        await finishFileReads();
        expect(queued).toEqual([{ sessionId: 'ses_b', content: 'unsent draft in B' }]);
    });

    for (const [inputMode, message] of [['shell', 'echo'], ['normal', '/undo'], ['normal', '/task']] as const) {
        test(`Queue skips speech preparation for ${message}`, async () => {
            const f = narrationFixture(getChatDraftIdentityKey(sessionA.identity));
            try {
                f.select();
                render({ ...sessionA, inputMode, text: `${message} [clip.mp4]` });
                await act(async () => { await queueActions.handleQueueMessage(); });
                expect(f.workers).toHaveLength(0);
                expect(f.start).not.toHaveBeenCalled();
            } finally { f.restore(); }
        });
    }

    test('a shell fallback to Queue clears a reviewed clip without saving or queueing its bytes', async () => {
        const fixture = narrationFixture(getChatDraftIdentityKey(sessionA.identity));
        const [clip] = fixture.clips;
        const text = 'echo [clip.mp4]';
        const fetch = globalThis.fetch;
        const requests: string[] = [];
        try {
            rememberFrameStage(clip, { current: () => true, runtimeId: 'fixture', host: 'fixture' }, {
                draftId: 'draft', clipId: clip.id, directory: '/repo', sessionId: sessionA.identity.sessionId, stageId: 'temporary',
            }, null, Date.now() + 60000);
            globalThis.fetch = async url => {
                if (!String(url).includes('/api/video-frames/')) throw new Error('network disabled');
                requests.push(String(url).split('/').at(-1) ?? '');
                return Response.json({ path: '/saved/clip.mp4', ok: true });
            };
            render({ ...sessionA, inputMode: 'shell', text });
            await act(async () => { await queueActions.handleQueueMessage(); });
            expect(requests).toEqual(['release']);
            expect(queuedInputs[0]).toMatchObject({ content: text, text });
            expect(queuedInputs[0]).not.toHaveProperty('attachments');
            expect(queuedInputs[0]).not.toHaveProperty('context');
            expect(frameStage(clip)).toBe('expired');
            expect(fixture.write).not.toHaveBeenCalled();
        } finally {
            globalThis.fetch = fetch;
            discardFrameStage(clip);
            act(() => fixture.restore());
        }
    });

    test('a rejected shell fallback restores local files without preparing them', async () => {
        const fixture = narrationFixture(getChatDraftIdentityKey(sessionA.identity));
        const text = 'echo [clip.mp4] @notes.txt';
        try {
            queueFailure = new Error('queue unavailable');
            render({ ...sessionA, inputMode: 'shell', text });
            await act(async () => { await queueActions.handleQueueMessage(); });
            expect(fixture.write).not.toHaveBeenCalled();
            expect(queuedInputs).toEqual([]);
            expect(restoredDrafts).toEqual([{ sessionId: 'ses_a', text }]);
            expect(useInputStore.getState().getAttachedFiles(sessionA.identity)).toEqual(fixture.clips);
        } finally { act(() => fixture.restore()); }
    });

    test('a command picked up by the queue is handed to Send with its draft free', async () => {
        const handed: Array<string | null | undefined> = [];
        sendHandlers.handleSubmitRef.current = async (options) => {
            const draft = options?.startedInDraft;
            if (!sendHandlers.preparationsRef.current.has(draft ?? null)) handed.push(draft);
        };
        render({ ...sessionA, text: '/undo' });
        await queueActions.handleQueueMessage();
        expect(handed).toEqual([getChatDraftIdentityKey(sessionA.identity)]);
        expect(queued).toEqual([]);
    });

    test('queues nothing when another session is opened before the files are read', async () => {
        fileReadsPending = true;
        void queueActions.handleQueueMessage();
        render(sessionB);
        await finishFileReads();
        expect(queued).toEqual([]);
    });

    test('returning from another session cannot queue the replacement draft after intake', async () => {
        fileReadsPending = true;
        const pending = queueActions.handleQueueMessage();
        await Promise.resolve();
        expect(fileReadWaits).toBe(1);
        render(sessionB);
        render({ ...sessionA, text: 'replacement' });
        await finishFileReads();
        await pending;
        expect(queued).toEqual([]);
        expect(liveText.get()).toBe('replacement');
    });

    test('a failed prompt queue write waits until the active shell is closed', async () => {
        let finish!: () => void;
        queueWrite = new Promise(resolve => { finish = resolve; });
        queueFailure = new Error('queue unavailable');
        let pending!: Promise<void>;
        await act(async () => { pending = queueActions.handleQueueMessage(); });
        render({ ...sessionA, inputMode: 'shell', text: 'live shell' });
        await act(async () => { finish(); await pending; });
        expect(restoredDrafts).toEqual([]);
        expect(liveText.get()).toBe('live shell');
        render(sessionB);
        expect(restoredDrafts).toEqual([{ sessionId: sessionA.identity.sessionId, text: sessionA.text }]);
        expect(liveText.get()).toBe(sessionB.text);
    });

    test('queues only the hidden context that was pending when it started, when another session opens during a mention read', async () => {
        let read!: () => void;
        mentionRead = new Promise((resolve) => { read = resolve; });
        useInputStore.getState().setPendingSyntheticParts([{ text: 'notes for A', synthetic: true }]);
        useHeldQueuedSendStore.getState().hold(getChatDraftIdentityKey(sessionB.identity), { goal: null, synthetic: [{ text: 'notes for B', synthetic: true, id: 'msg_0000000000bbRecovered1' }] });
        void queueActions.handleQueueMessage();
        render(sessionB);
        await act(async () => {
            read();
            for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
        });
        expect(queuedContext).toEqual([{ kind: 'synthetic', text: 'notes for A' }]);
        expect(useInputStore.getState().getPendingSyntheticParts(null)).toEqual([{ text: 'notes for B', synthetic: true, id: 'msg_0000000000bbRecovered1' }]);
    });
});

describe('queueing while another session opens during a mention read', () => {
    const queueThenOpenB = async () => {
        let read!: () => void;
        mentionRead = new Promise((resolve) => { read = resolve; });
        writeChatDraft(sessionA.identity, 'question in A', []);
        void queueActions.handleQueueMessage();
        render(sessionB);
        composerMessage = 'unsent draft in B';
        await act(async () => {
            read();
            for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
        });
    };

    test('a queue write that goes through leaves the composer of the session on screen alone', async () => {
        await queueThenOpenB();
        expect(queued).toEqual([{ sessionId: 'ses_a', content: 'question in A' }]);
        expect(composerMessage).toBe('unsent draft in B');
        expect(readChatDraft(sessionA.identity).text).toBe('');
    });

    test('a rejected queue write gives the text back to its own draft and leaves the composer on screen alone', async () => {
        queueWrite = Promise.reject(new Error('queue write failed'));
        await queueThenOpenB();
        expect(queued).toEqual([]);
        expect(composerMessage).toBe('unsent draft in B');
        expect(restoredDrafts).toEqual([{ sessionId: 'ses_a', text: 'question in A' }]);
    });
});

describe('editing a queued message', () => {
    for (const restore of ['Edit', 'failed delivery']) test(`${restore} preserves the chosen pins and explicit clears after queue serialization`, async () => {
        const f = narrationFixture(getChatDraftIdentityKey(sessionA.identity), ['picked.mp4', 'cleared.mp4']);
        const probe = spyOn(metadata, 'probeVideoMetadata').mockResolvedValue({ sizeBytes: 4, duration: 122 });
        const input = useInputStore.getState();
        const model = { providerID: 'test', modelID: 'vision' };
        const content = 'Watch [picked.mp4] [cleared.mp4]';
        const frames = [350, 1210].map(ms => ({ ms, pinned: ms === 1210, url: 'data:image/jpeg;base64,AA==' }));
        try {
            useConfigStore.setState({ getModelMetadata: () => ({ id: 'vision', providerId: 'test', modalities: { input: ['text', 'image'] } }) });
            input.setAttachedFiles(f.clips.map(clip => ({ ...clip, dataUrl: 'data:video/mp4;base64,Y2xpcA==' })));
            input.setVideoFrames(f.clips[0], { count: 2, frames });
            input.setVideoFrames(f.clips[1], { count: 'pins', frames: [] });
            const save = () => saveAttachmentsHeldForSend(sessionA.identity, '/repo', input.getAttachedFiles(), key => key, ['text', 'image']);
            expect(await save()).toBe('saved');
            const projected = await attachedFilesForModel(model, input.getAttachedFiles(), '/repo', () => true);
            const attachments = projected.map(file => toAttachedFile(serverAttachmentSchema.parse(toServerAttachment(file))));
            expect(attachments).toHaveLength(4);
            input.clearAttachedFiles();
            const message = { id: 'msg_1', content, text: content, createdAt: 0, attachments };
            if (restore === 'Edit') {
                takenForEdit = message;
                await act(async () => { queueActions.handleQueuedMessageEdit('msg_1'); });
                expect(composerMessage).toBe(`question in A\n\n${content}`);
            } else {
                act(() => queueActions.restoreQueuedToDraft([message], sessionA.identity.runtimeKey));
                expect(restoredDrafts.at(-1)?.text).toBe(content);
            }
            const restored = input.getAttachedFiles();
            expect(restored.map(item => item.filename)).toEqual(['picked.mp4', 'cleared.mp4']);
            expect(restored.map(item => item.mimeType)).toEqual(['video/mp4', 'video/mp4']);
            expect(restored[0].videoFrames?.frames).toEqual(frames);
            expect(restored[1].videoFrameState).toBe('cleared');
            expect(await save()).toBe('saved');
            const again = await attachedFilesForModel(model, input.getAttachedFiles(), '/repo', () => true);
            expect(again.filter(item => item.mimeType === 'image/jpeg')).toHaveLength(2);
        } finally { probe.mockRestore(); f.restore(); }
    });

    const editQueued = async (content: string, context?: QueuedMessage['context']) => {
        takenForEdit = { id: 'msg_1', content, text: content, createdAt: 0, context };
        await act(async () => {
            queueActions.handleQueuedMessageEdit('msg_1');
            for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
        });
    };

    test('keeps the draft in the composer and puts the queued text after it', async () => {
        await editQueued('queued follow-up');
        expect(composerMessage).toBe('question in A\n\nqueued follow-up');
    });

    test('a queued edit arriving in shell mode cannot append a command', async () => {
        let finish!: () => void;
        takeForEdit = new Promise(resolve => { finish = resolve; });
        takenForEdit = { id: 'msg_1', content: 'edit me', text: 'edit me', createdAt: 0 };
        queueActions.handleQueuedMessageEdit('msg_1');
        render({ ...sessionA, inputMode: 'shell' });
        composerMessage = 'live shell';
        await act(async () => finish());
        expect(composerMessage).toBe('live shell');
        expect(restoredDrafts).toEqual([]);
        render(sessionA);
        expect(restoredDrafts).toEqual([{ sessionId: sessionA.identity.sessionId, text: 'edit me' }]);
    });

    test('fills an empty composer with the queued text', async () => {
        render({ ...sessionA, text: '  \n' });
        await editQueued('queued follow-up');
        expect(composerMessage).toBe('queued follow-up');
    });

    test('gives hidden context back with the id it already went out under', async () => {
        await editQueued('queued follow-up', [{ kind: 'synthetic', text: 'conflict details', id: 'msg_0000000000aaRecovered1' }]);
        expect(useInputStore.getState().getPendingSyntheticParts(null)).toEqual([{ text: 'conflict details', synthetic: true, id: 'msg_0000000000aaRecovered1' }]);
    });

    test('gives the whole message back to its own session when another session opens before it arrives', async () => {
        let arrive!: () => void;
        takeForEdit = new Promise((resolve) => { arrive = resolve; });
        takenForEdit = { id: 'msg_1', content: 'queued follow-up', text: 'queued follow-up', createdAt: 0, context: [{ kind: 'synthetic', text: 'conflict details', id: 'msg_0000000000aaRecovered1' }] };
        act(() => queueActions.handleQueuedMessageEdit('msg_1'));
        render(sessionB);
        await act(async () => {
            arrive();
            for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
        });
        expect(composerMessage).toBe('');
        expect(restoredDrafts).toEqual([{ sessionId: sessionA.identity.sessionId, text: 'queued follow-up' }]);
        expect(useInputStore.getState().getPendingSyntheticParts(null)).toBeNull();
        render(sessionA);
        expect(useInputStore.getState().getPendingSyntheticParts(null)).toEqual([{ text: 'conflict details', synthetic: true, id: 'msg_0000000000aaRecovered1' }]);
    });
});

describe('queueing hidden context', () => {
    test('keeps the id a part already went out with, and gives none to a part that never went out', async () => {
        useInputStore.getState().setPendingSyntheticParts([
            { text: 'conflict details', synthetic: true, id: 'msg_0000000000aaRecovered1' },
            { text: 'conflict payload', synthetic: true },
        ]);
        await queueActions.handleQueueMessage();
        expect(queuedContext).toEqual([
            { kind: 'synthetic', text: 'conflict details', id: 'msg_0000000000aaRecovered1' },
            { kind: 'synthetic', text: 'conflict payload' },
        ]);
    });
});

describe('a queue write that fails', () => {
    test('keeps the hidden context it took with the draft it was queued from', async () => {
        let fail!: (error: Error) => void;
        queueWrite = new Promise((_, reject) => { fail = reject; });
        useInputStore.getState().setPendingSyntheticParts([{ text: 'conflict details', synthetic: true }]);
        const queueing = queueActions.handleQueueMessage();
        await act(async () => { for (let tick = 0; tick < 20; tick += 1) await Promise.resolve(); });
        render(sessionB);
        await act(async () => { fail(new Error('queue unavailable')); await queueing; });
        expect(useInputStore.getState().getPendingSyntheticParts(null)).toBeNull();
        render(sessionA);
        expect(useInputStore.getState().getPendingSyntheticParts(null)?.map(({ text }) => text)).toEqual(['conflict details']);
        render(sessionB);
        expect(useInputStore.getState().getPendingSyntheticParts(null)).toBeNull();
        render(sessionA);
        expect(useInputStore.getState().getPendingSyntheticParts(null)?.map(({ text }) => text)).toEqual(['conflict details']);
    });
});
