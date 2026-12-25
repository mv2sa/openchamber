import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '@/lib/i18n';
import { getChatDraftIdentityKey } from '@/lib/chatDraftPersistence';
import { availableFrameServer } from '@/lib/video/frameServer';
import * as keyframes from '@/lib/video/keyframes';
import * as metadata from '@/lib/video/metadata';
import { useConfigStore } from '@/stores/useConfigStore';
import { restoreQueuedAttachments, toServerAttachment } from '@/stores/messageQueueAttachments';
import { attachedFilesForModel } from '@/sync/model-attachment-paths';
import { useInputStore } from '@/sync/input-store';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { chooseChatVideoPath, committedVideo, discardFrameStage, finishVideoSubmission, frameStage, rememberFrameStage, savedFramePath, stagedFrames } from '@/sync/staged-video';
import { FrameFooter } from '../../message/VideoFrames';
import { prepareAutoFrames } from '../attachments/autoVideoFrames';
import { createComposerText } from '../state/composerText';
import { VideoFrameNotices } from './VideoFrameNotices';
import { frameTargetFor, reviewOnServer } from './frameUpload';
import { saveAttachmentsHeldForSend, saveComposerAttachments, useAttachmentUploads } from './saveAttachmentsHeldForSend';
import { narrationFixture } from './videoNarration.test-utils';

const identity = { directory: '/repo', runtimeKey: 'local', sessionId: 'ses_a' };
const draftKey = getChatDraftIdentityKey(identity);
const target = { sessionId: identity.sessionId, draft: null, directory: identity.directory };
const server = { runtimeId: 'test', host: 'example.test', current: () => true };
const image = 'data:image/jpeg;base64,/9j/2Q==';
const files = () => useInputStore.getState().attachedFiles;
const save = () => saveAttachmentsHeldForSend(identity, '/repo', files(), key => key, ['image']);
const review = () => reviewOnServer(files()[0], draftKey, server, target, new AbortController());
const originalSession = useSessionUIStore.getState();
const originalFetch = globalThis.fetch;
const spies: Array<{ mockRestore: () => void }> = [];
let fixture: ReturnType<typeof narrationFixture>;
let requests: string[];
let refuseCommit: boolean;
let extractStatus: number;
let targets: number[][];
let stageResponse: () => Promise<Response>;
let onRelease: () => void;

const stageId = 'f264c342-69ec-4a15-a991-e579f97abe3b';
const batch = (requestedMs = 0) => Response.json({ stageId, expiresAt: Date.now() + 60000,
    durationMs: 2000, frames: [{ ms: Math.floor(requestedMs / 40) * 40, requestedMs, url: image }] });

beforeEach(async () => {
    fixture = narrationFixture(draftKey, ['vídeo 1.mp4']);
    fixture.clips[0].dataUrl = 'data:video/mp4;base64,Y2xpcA==';
    useSessionUIStore.setState({ currentSessionId: identity.sessionId, currentSessionDirectory: '/repo',
        newSessionDraft: { ...originalSession.newSessionDraft, open: false } });
    useConfigStore.setState({ getModelMetadata: () => ({ id: 'vision', providerId: 'test', modalities: { input: ['image'] } }) });
    spies.push(spyOn(metadata, 'probeVideoMetadata').mockResolvedValue({ sizeBytes: 4, duration: 2 }),
        spyOn(keyframes, 'extractFrames').mockImplementation(async () => { throw new keyframes.UnpaintedVideoFrame(); }));
    requests = [];
    refuseCommit = false;
    extractStatus = 200;
    targets = [];
    onRelease = () => {};
    stageResponse = async () => batch();
    globalThis.fetch = async (url, init) => {
        const action = String(url).split('/').at(-1) ?? '';
        if (!String(url).includes('/api/video-frames/')) throw new Error('network disabled');
        requests.push(action);
        if (action === 'capability') return Response.json({ available: true, runtimeId: '718fbd90-76d6-468b-bffb-a10d66e564ac', ttlMs: 1800000 });
        if (action === 'stage') {
            expect(init?.body).toBe(fixture.clips[0].file);
            const header = new Headers(init?.headers).get('X-OpenChamber-Video');
            expect(JSON.parse(decodeURIComponent(header ?? ''))).toMatchObject({ filename: 'vídeo 1.mp4', size: 4, directory: '/repo', sessionId: 'ses_a' });
            return stageResponse();
        }
        if (action === 'extract') {
            const { timesMs } = JSON.parse(String(init?.body));
            targets.push(timesMs);
            return extractStatus === 200 ? batch(timesMs[0]) : new Response(null, { status: extractStatus });
        }
        if (action === 'commit') return refuseCommit ? new Response(null, { status: 503 }) : Response.json({ path: '/saved/video.mp4' });
        if (action === 'release') {
            onRelease();
            return Response.json({ ok: true });
        }
        throw new Error('unexpected request');
    };
    const clip = files()[0];
    await prepareAutoFrames(clip, clip.file, draftKey).finished;
});

afterEach(() => {
    discardFrameStage(fixture.clips[0]);
    globalThis.fetch = originalFetch;
    spies.splice(0).forEach(spy => spy.mockRestore());
    fixture.restore();
    useSessionUIStore.setState(originalSession, true);
});

test('a failed draw and Send stay local until a per-file action, then review waits for another Send', async () => {
    expect(await save()).toBe('stopped');
    expect(requests).toEqual([]);
    expect(await review()).toBe(true);
    expect(requests).toEqual(['stage']);
    expect(files()[0].videoFrames?.frames[0].url).toBe(image);
    const pin = await stagedFrames(files()[0], [1077], new AbortController().signal, true);
    expect(pin).toEqual([{ ms: 1040, requestedMs: 1077, pinned: true, url: image }]);
    useInputStore.getState().setVideoFrames(files()[0], { count: 'pins', frames: pin }, draftKey);
    expect(requests).toEqual(['stage', 'extract']);
    refuseCommit = true;
    expect(await save()).toBe('stopped');
    expect(files()[0].videoFrames?.frames).toEqual(pin);
    refuseCommit = false;
    expect(await save()).toBe('saved');
    expect(requests.filter(action => action === 'commit')).toHaveLength(2);
    const model = { providerID: 'test', modelID: 'vision' };
    const queued = await attachedFilesForModel(model, files(), '/repo', () => true);
    expect(queued).toHaveLength(2);
    const json = JSON.stringify(queued.map(toServerAttachment));
    expect(json).not.toContain(stageId);
    expect(json).not.toContain('Y2xpcA==');
    const restored = restoreQueuedAttachments(queued);
    expect(restored[0].saveOnSend).toBeUndefined();
    expect(restored[0].serverPath).toBe('/saved/video.mp4');
    expect(restored[0].videoFrames?.frames[0].url).toBe(image);
    useInputStore.getState().setAttachedFiles(restored);
    expect(await save()).toBe('none');
    expect(requests.filter(action => action === 'stage')).toHaveLength(1);
    expect(fixture.write).not.toHaveBeenCalled();
    expect(fixture.start).not.toHaveBeenCalled();
});

test('Cancel, repeated taps and removal never adopt a late upload', async () => {
    let complete!: (value: Response) => void;
    const pending = new Promise<Response>(resolve => { complete = resolve; });
    stageResponse = () => pending;
    const first = review();
    expect(await review()).toBe(false);
    expect(await save()).toBe('stopped');
    useAttachmentUploads.getState().get(draftKey)?.cancel();
    useInputStore.getState().removeAttachedFile(fixture.clips[0].id);
    complete(batch());
    expect(await first).toBe(false);
    expect(files()).toEqual([]);
    expect(frameStage(fixture.clips[0])).toBeNull();
    expect(useAttachmentUploads.getState().has(draftKey)).toBe(false);
    expect(fixture.write).not.toHaveBeenCalled();
});

test('an expired selection stays blocked without a second automatic upload', async () => {
    expect(await review()).toBe(true);
    discardFrameStage(files()[0], true);
    expect(await save()).toBe('stopped');
    expect(files()[0].videoFrames?.frames[0].url).toBe(image);
    expect(requests.filter(action => action === 'stage')).toHaveLength(1);
    expect(fixture.write).not.toHaveBeenCalled();
});

test('clearing a draft releases its temporary source, while submission holds it for the confirmed session', async () => {
    expect(await review()).toBe(true);
    const selected = files();
    useInputStore.getState().clearAttachedFiles(identity, selected);
    expect(requests).toEqual(['stage']);
    useInputStore.getState().restoreAttachedFiles(selected, identity);
    const released = new Promise<void>(resolve => { onRelease = resolve; });
    useInputStore.getState().clearAttachedFiles(identity);
    expect(frameStage(selected[0])).toBe('expired');
    await released;
    expect(requests).toEqual(['stage', 'release']);
});

test('a Chat draft needs its own prepared folder, and the previous project cannot stage a clip', async () => {
    const draft = { ...originalSession.newSessionDraft, target: 'chat' as const, open: true, draftId: 400, directoryOverride: null, preparedChatDirectory: null };
    expect(frameTargetFor(draft, null, '/previous')).toBeNull();
    const prepared = { ...draft, preparedChatDirectory: '/chats/400' };
    expect(frameTargetFor(prepared, null, '/previous')).toEqual({ sessionId: null, draft: 400, directory: '/chats/400' });
    useSessionUIStore.setState({ newSessionDraft: prepared, currentSessionId: null });
    expect(await review()).toBe(false);
    expect(requests).toEqual([]);
});

test('path-only uploads on a fresh Send to the approved Chat folder and never to the previous project', async () => {
    const draft = { ...originalSession.newSessionDraft, target: 'chat' as const, open: true, draftId: 420,
        directoryOverride: null, preparedChatDirectory: '/chats/420' };
    const chat = { ...identity, sessionId: null, directory: 'openchamber:chats' };
    useSessionUIStore.setState({ currentSessionId: null, newSessionDraft: draft });
    useInputStore.setState({ attachmentDraftKey: getChatDraftIdentityKey(chat) });
    const scope = { newSessionDraftOpen: true, newSessionDraft: draft, isBtwActive: false, btwDirectory: null,
        currentSessionDirectoryForSync: null, currentDirectory: '/previous', chatDraftIdentity: chat };
    const submit = () => saveComposerAttachments(scope, undefined, files(), key => key, ['image'], createComposerText('[vídeo 1.mp4]'));
    expect(await submit()).toBe('stopped');
    chooseChatVideoPath(files()[0], draft.draftId, draft.preparedChatDirectory);
    useInputStore.getState().setVideoFrames(files()[0], { count: 'pins', frames: [] });
    expect(fixture.write).not.toHaveBeenCalled();
    useSessionUIStore.setState({ newSessionDraft: { ...draft, draftId: 421 } });
    expect(await submit()).toBe('stopped');
    expect(fixture.write).not.toHaveBeenCalled();
    useSessionUIStore.setState({ newSessionDraft: draft });
    expect(await submit()).toBe('saved');
    expect(fixture.write.mock.calls.map(call => call[0])).toEqual(['/chats/420']);
    expect(requests).toEqual([]);
});

test('a missing or malformed server capability never enables a transfer', async () => {
    const browser = new Window({ url: 'https://example.test/' });
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.assign(globalThis, { window: browser });
    try {
        for (const reply of [new Response(null, { status: 403 }), Response.json({ available: true }), Response.json({ available: false })]) {
            globalThis.fetch = async url => {
                requests.push(String(url));
                return reply;
            };
            expect(await availableFrameServer(new AbortController().signal)).toBeNull();
        }
        expect(requests.map(path => path.split('/').at(-1))).toEqual(['capability', 'capability', 'capability']);
    } finally {
        if (previous) Object.defineProperty(globalThis, 'window', previous);
        else Reflect.deleteProperty(globalThis, 'window');
        await browser.happyDOM.close();
    }
});

async function withNotice(run: (container: HTMLElement, render: (inputs: string[], props?: Partial<React.ComponentProps<typeof VideoFrameNotices>>) => Promise<void>,
    mount: (element: React.ReactElement) => Promise<void>) => Promise<void>) {
    const browser = new Window({ url: 'https://example.test/' });
    const previous = Object.getOwnPropertyDescriptors(globalThis);
    const globals = { window: browser, document: browser.document, IS_REACT_ACT_ENVIRONMENT: true };
    Object.assign(globalThis, globals);
    const container = document.createElement('div');
    const root = createRoot(container);
    const text = createComposerText('[vídeo 1.mp4]');
    const mount = async (element: React.ReactElement) => act(async () => { root.render(React.createElement(I18nProvider, null, element)); });
    const render = (inputs: string[], props?: Partial<React.ComponentProps<typeof VideoFrameNotices>>) => mount(React.createElement(VideoFrameNotices, {
        files: files(), inputs, target, draftKey, text, attachmentsToSend: files, open: () => {}, ...props,
    }));
    try {
        await run(container, render, mount);
    } finally {
        act(() => root.unmount());
        discardFrameStage(fixture.clips[0]);
        for (const key of Object.keys(globals)) {
            if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
            else Reflect.deleteProperty(globalThis, key);
        }
        await browser.happyDOM.close();
    }
}

test('the persistent notice names the file and host, and only its own button starts review', async () => {
    await withNotice(async (container, render) => {
        await render(['image', 'video']);
        expect(requests).toEqual([]);
        await render(['image']);
        expect(requests).toEqual(['capability']);
        expect(container.textContent).toContain('vídeo 1.mp4');
        const status = container.querySelector('[role="status"]');
        expect(status?.querySelectorAll('p').length).toBe(1);
        expect(status?.querySelector('p')?.textContent).toBe('Frame capture failed. Upload to \u2068example.test\u2069 now? The copy expires in 30 min.');
        const upload = container.querySelector<HTMLButtonElement>('button[aria-label="Upload and extract frames: vídeo 1.mp4"]');
        expect(upload?.type).toBe('button');
        expect(container.querySelector('[aria-label="Use path only: vídeo 1.mp4"]')).not.toBeNull();
        await act(async () => { upload?.click(); });
        await render(['image']);
        expect(requests).toEqual(['capability', 'stage']);
        expect(container.textContent).toContain('1 frame selected');
        expect(fixture.write).not.toHaveBeenCalled();
    });
});

for (const phase of ['pending', 'unavailable']) test(`No project path only works with ${phase} capability`, async () => {
    const draft = { ...originalSession.newSessionDraft, target: 'chat' as const, open: true, draftId: 488,
        directoryOverride: null, preparedChatDirectory: '/chats/488' };
    const chat = { ...identity, sessionId: null, directory: 'openchamber:chats' };
    const key = getChatDraftIdentityKey(chat);
    useSessionUIStore.setState({ currentSessionId: null, newSessionDraft: draft });
    useInputStore.setState({ attachmentDraftKey: key });
    let complete!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { complete = resolve; });
    globalThis.fetch = async () => phase === 'pending' ? pending : Response.json({ available: false });
    await withNotice(async (container, render) => {
        await render(['image'], { draftKey: key, chatDraft: true, target: frameTargetFor(draft, null) });
        const path = container.querySelector<HTMLButtonElement>('button[aria-label^="Use path only"]');
        expect(path?.disabled).toBe(false);
        await act(async () => { path?.click(); });
        complete(Response.json({ available: false }));
        expect(files()[0].videoFrameState).toBe('cleared');
        expect(fixture.write).not.toHaveBeenCalled();
        const scope = { newSessionDraftOpen: true, newSessionDraft: draft, isBtwActive: false, btwDirectory: null,
            currentSessionDirectoryForSync: null, currentDirectory: '/previous', chatDraftIdentity: chat };
        await act(async () => {
            expect(await saveComposerAttachments(scope, undefined, files(), key => key, ['image'], createComposerText('[vídeo 1.mp4]'))).toBe('saved');
        });
        expect(fixture.write.mock.calls.map(call => call[0])).toEqual(['/chats/488']);
    });
});

for (const destination of ['video', 'text', 'parallel']) test(`${destination} shows per-clip recovery before a new upload`, async () => {
    await withNotice(async (container, render) => {
        expect(await review()).toBe(true);
        const selected = files()[0].videoFrames;
        const parallel = destination === 'parallel';
        if (!parallel) discardFrameStage(files()[0], true);
        const inputs = parallel ? ['image'] : [destination];
        const submit = () => saveAttachmentsHeldForSend(parallel ? null : identity, parallel ? '/other' : '/repo', files(), key => key, inputs);
        await render(inputs, parallel ? { otherVariantText: 'other draft' } : {});
        expect(await submit()).toBe('stopped');
        expect(container.textContent).toContain('vídeo 1.mp4');
        const recover = container.querySelector<HTMLButtonElement>('button[aria-label^="Upload on Send"]');
        expect(recover).not.toBeNull();
        await act(async () => { recover?.click(); });
        expect(files()[0].videoFrames).toEqual(selected);
        expect(fixture.write).not.toHaveBeenCalled();
        await act(async () => { expect(await submit()).toBe('saved'); });
        expect(fixture.write.mock.calls.map(call => call[0])).toEqual([parallel ? '/other' : '/repo']);
        expect(requests).not.toContain('commit');
    });
});

for (const action of ['remove clip', 'remove transcript', 'clear', 'submit note', 'submit original']) {
    test(`${action} after a mode switch during commit releases only abandoned stages`, async () => {
        expect(await review()).toBe(true);
        const source = files()[0];
        if (action === 'remove transcript') fixture.select(source);
        const mode = new AbortController();
        const request = globalThis.fetch;
        globalThis.fetch = async (url, init) => {
            if (String(url).endsWith('/commit')) mode.abort();
            return request(url, init);
        };
        expect(await saveAttachmentsHeldForSend(identity, '/repo', files(), key => key, ['image'], 'normal', undefined,
            { modeSignal: mode.signal })).toBe('stopped');
        const [note, transcript] = files();
        expect(note.file).not.toBe(source.file);
        expect(note.serverPath).toBe('/saved/video.mp4');
        expect(requests).toEqual(['stage', 'commit']);
        const input = useInputStore.getState();
        const released = new Promise<void>(resolve => { onRelease = resolve; });
        if (action === 'remove clip') input.removeAttachedFile(note.id);
        else if (action === 'remove transcript') input.removeAttachedFile(transcript.id);
        else if (action === 'clear') input.clearAttachedFiles(identity);
        else {
            input.clearAttachedFiles(identity, [action === 'submit note' ? note : source]);
            expect(requests).not.toContain('release');
            expect(frameStage(source)).toMatchObject({ confirmed: identity.sessionId });
            finishVideoSubmission([note]);
        }
        expect(files()).toEqual([]);
        expect(frameStage(source)).toBe(action === 'clear' ? 'expired' : null);
        await released;
        expect(requests).toEqual(['stage', 'commit', 'release']);
    });
}

test('partial commit keeps pins editable and an expired source retains its own saved path for retry', async () => {
    expect(await review()).toBe(true);
    const first = files()[0];
    const second = { ...first, id: 'second', filename: 'two.mp4', file: new File(['two'], 'two.mp4', { type: 'video/mp4' }) };
    rememberFrameStage(second, server, { draftId: 'draft', sessionId: 'ses_a', directory: '/repo', stageId: 'two', clipId: 'second' }, null, Date.now() + 60000);
    try {
        await committedVideo(first, 'ses_a', '/repo', false);
        refuseCommit = true;
        await expect(committedVideo(second, 'ses_a', '/repo', false)).rejects.toThrow();
        expect(requests).not.toContain('release');
        expect((await stagedFrames(first, [1077], new AbortController().signal, true))[0].ms).toBe(1040);
        extractStatus = 410;
        await expect(stagedFrames(first, [1100], new AbortController().signal)).rejects.toThrow();
        expect(frameStage(first)).toBe('expired');
        expect(savedFramePath(first, 'ses_a', '/other')).toBeUndefined();
        expect(savedFramePath(first, 'ses_other', '/repo')).toBeUndefined();
        expect(await save()).toBe('saved');
        expect(files()[0].serverPath).toBe('/saved/video.mp4');
        expect(requests.filter(a => a === 'commit')).toHaveLength(2);
        expect(fixture.write).not.toHaveBeenCalled();
        finishVideoSubmission(files());
        expect(frameStage(first)).toBeNull();
    } finally { discardFrameStage(second); }
});

test('opening the reviewed chip waits for the exact pending clip, and Done retains the returned frames', async () => {
    await withNotice(async (container, _render, mount) => {
        let complete!: (response: Response) => void;
        stageResponse = () => new Promise(resolve => { complete = resolve; });
        const strip = files()[0];
        const player = { current: null };
        const reviewing = review();
        await mount(React.createElement(FrameFooter, { strip, player, close: () => {} }));
        expect(container.textContent).toContain('Selecting video frames');
        expect(container.textContent).not.toContain('Done');
        await act(async () => { complete(batch()); await reviewing; });
        const selection = files()[0].videoFrames;
        expect(selection?.frames.length).toBe(1);
        const done = [...container.querySelectorAll('button')].find(button => button.textContent === 'Done');
        if (!done) throw new Error('Picker did not open');
        await act(async () => { done.click(); });
        expect(files()[0].videoFrames).toEqual(selection);
    });
});

for (const fps of [24, 30000 / 1001, 30, 60]) test(`server pins keep mixed and reverse steps exact at ${fps} fps`, async () => {
    await withNotice(async (container, _render, mount) => {
        expect(await review()).toBe(true);
        const probe = spyOn(metadata, 'probeVideoMetadata').mockResolvedValue({ sizeBytes: 4, duration: 2, fps });
        const video = document.createElement('video');
        let position = 0;
        Object.defineProperties(video, { duration: { value: 2 }, readyState: { value: 4 }, seeking: { value: false },
            currentTime: { get: () => position, set: (time: number) => { position = Math.floor(time * 1e6) / 1e6; } } });
        const click = async (name: string) => act(async () => {
            const button = [...container.querySelectorAll('button')].find(item => item.textContent?.includes(name));
            if (!button || button.disabled) throw new Error(`Missing button ${name}`);
            button.click();
        });
        try {
            await mount(React.createElement(FrameFooter, { strip: files()[0], player: { current: video }, close: () => {} }));
            await click('+1 frame');
            expect(Math.floor(position * fps)).toBe(1);
            await click('+0.5s');
            await click('−0.5s');
            await click('Pin frame');
            expect(targets).toEqual([[1 / fps * 1000]]);
            await click('Unpin');
            await click('+0.5s');
            await click('−1 frame');
            await click('−1 frame');
            await click('+1 frame');
            await click('−0.5s');
            await click('+1 frame');
            await click('Pin frame');
            expect(targets[1]).toEqual([1 / fps * 1000]);
            await click('Unpin');
            await click('−0.5s');
            await click('+1 frame');
            await click('Pin frame');
            expect(targets[2]).toEqual([1 / fps * 1000]);
            await click('Unpin');
            const justBefore = 1 / fps - 1e-9;
            await act(async () => {
                position = justBefore;
                video.dispatchEvent(new window.Event('seeking'));
                video.dispatchEvent(new window.Event('seeked'));
            });
            await click('Pin frame');
            expect(targets[3]).toEqual([justBefore * 1000]);
            await click('Unpin');
            position = 1;
            await click('+1 frame');
            await act(async () => { video.dispatchEvent(new window.Event('play')); });
            await click('Pin frame');
            expect(targets[4]).toEqual([position * 1000]);
        } finally { probe.mockRestore(); }
    });
});
