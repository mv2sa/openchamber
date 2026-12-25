import { createStore, type StoreApi } from 'zustand/vanilla';
import { afterDelay } from '@/lib/timing/afterDelay';
import { captureRuntimeInstance, subscribeRuntimeEndpointWillChange } from '@/lib/runtime-switch';
import { commitFrameStage, extractFromStage, FrameServerError, releaseFrameStage, type FrameRef, type FrameServer } from '@/lib/video/frameServer';
import type { Frame } from '@/lib/video/keyframes';
import { probeVideoMetadata } from '@/lib/video/metadata';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { prepareFileReference, prepareSavedCopyNote, readFileAsDataUrl } from './attachment-notes';

type Clip = Pick<AttachedFile, 'file' | 'id'>;
type Stage = {
    server: FrameServer;
    ref: FrameRef;
    draft: number | null;
    expiresAt: number;
    confirmed: string | null;
    cancelExpiry: () => void;
};
type State = Stage | 'expired' | null;

const videos = new WeakMap<File, Map<string, StoreApi<State>>>();
const pathChoices = new WeakMap<File, { id: string; draft: number; directory: string; current: () => boolean }>();
const savedCopies = new WeakMap<StoreApi<State>, { sessionId: string; directory: string; current: () => boolean; path: string }>();
const committedSources = new WeakMap<File, AttachedFile>();

export function chooseChatVideoPath(clip: Clip, draft: number, directory: string) {
    pathChoices.set(clip.file, { id: clip.id, draft, directory, current: captureRuntimeInstance() });
}

export function choseChatVideoPath(clip: Clip, draft: number, directory: string) {
    const choice = pathChoices.get(clip.file);
    return choice?.id === clip.id && choice.draft === draft && choice.directory === directory && choice.current();
}

export function frameStageStore({ file, id }: Clip) {
    const byId = videos.get(file) ?? new Map<string, StoreApi<State>>();
    let store = byId.get(id);
    if (!store) {
        store = createStore<State>(() => null);
        byId.set(id, store);
        videos.set(file, byId);
    }
    return store;
}

export const frameStage = (clip: Clip) => videos.get(clip.file)?.get(clip.id)?.getState() ?? null;

export function savedFramePath(clip: Clip, sessionId?: string | null, directory?: string | null) {
    const store = videos.get(clip.file)?.get(clip.id);
    const saved = store && savedCopies.get(store);
    return saved && saved.current() && saved.directory === directory && saved.sessionId === sessionId ? saved.path : undefined;
}

export const hasSavedVideo = (clip: Clip) => savedCopies.get(frameStageStore(clip))?.current() === true;

export function submittedVideoSource(file: AttachedFile) {
    const source = committedSources.get(file.file);
    if (!source || source.id !== file.id) return file;
    return { ...source, sourceDocumentId: file.sourceDocumentId, videoFrames: file.videoFrames, videoFrameState: file.videoFrameState };
}

export function finishVideoSubmission(files: readonly AttachedFile[]) {
    for (const file of files) {
        const source = submittedVideoSource(file);
        if (frameStage(source)) discardFrameStage(source);
        committedSources.delete(file.file);
    }
}

function releaseSource(clip: Clip, next: 'expired' | null) {
    const stage = frameStage(clip);
    if (!stage) return;
    if (stage !== 'expired') {
        stage.cancelExpiry();
        void releaseFrameStage(stage.server, stage.ref);
    }
    frameStageStore(clip).setState(next, true);
}

export function discardFrameStage(clip: Clip, expired = false) {
    if (!frameStage(clip)) return;
    savedCopies.delete(frameStageStore(clip));
    releaseSource(clip, expired ? 'expired' : null);
}

export function rememberFrameStage(clip: Clip, server: FrameServer, ref: FrameRef, draft: number | null, expiresAt: number) {
    if (!savedFramePath(clip, ref.sessionId, ref.directory)) savedCopies.delete(frameStageStore(clip));
    releaseSource(clip, null);
    const expire = () => releaseSource(clip, 'expired');
    const cancelTimer = afterDelay(Math.max(0, expiresAt - Date.now()), expire);
    const unsubscribe = subscribeRuntimeEndpointWillChange(({ previousRuntimeKey, runtimeKey, previousApiBaseUrl, apiBaseUrl, privateRelay }) => {
        if (runtimeKey !== previousRuntimeKey || apiBaseUrl !== previousApiBaseUrl || privateRelay) discardFrameStage(clip, true);
    });
    const stage: Stage = {
        server, ref, draft, expiresAt, confirmed: ref.sessionId,
        cancelExpiry: () => { cancelTimer(); unsubscribe(); },
    };
    frameStageStore(clip).setState(stage, true);
}

function requireStage(clip: Clip) {
    const stage = frameStage(clip);
    if (!stage || stage === 'expired' || stage.ref.clipId !== clip.id || !stage.server.current()) throw new FrameServerError(410);
    if (Date.now() >= stage.expiresAt) {
        releaseSource(clip, 'expired');
        throw new FrameServerError(410);
    }
    return stage;
}

export function matchesFrameDraft(clip: Clip, draft: number, directory: string) {
    const stage = frameStage(clip);
    return !!stage && stage !== 'expired' && stage.server.current() && stage.ref.clipId === clip.id
        && stage.draft === draft && !stage.confirmed && stage.ref.directory === directory && Date.now() < stage.expiresAt;
}

export function confirmFrameDraft(files: AttachedFile[], draft: number, directory: string, sessionId: string) {
    for (const file of files) {
        if (!matchesFrameDraft(file, draft, directory)) throw new FrameServerError(409);
    }
    for (const file of files) requireStage(file).confirmed = sessionId;
}

function handleStageError(clip: Clip, stage: Stage, error: FrameServerError) {
    if (frameStage(clip) !== stage) return;
    if (error.status === 409) discardFrameStage(clip, true);
    if (error.status === 410) releaseSource(clip, 'expired');
}

export async function stagedFrames(clip: Clip, times: number[], signal: AbortSignal, pinned = false): Promise<Frame[]> {
    const stage = requireStage(clip);
    if (!times.length) return [];
    try {
        const result = await extractFromStage(stage.server, stage.ref, times, signal);
        signal.throwIfAborted();
        if (stage !== requireStage(clip)) throw new FrameServerError(410);
        const frames = new Map<number, Frame>();
        for (const { ms, url, requestedMs } of result) frames.set(ms, { ms, url, pinned, requestedMs });
        return [...frames.values()];
    } catch (error) {
        if (error instanceof FrameServerError) handleStageError(clip, stage, error);
        throw error;
    }
}

async function stagedVideoPath(clip: Clip, sessionId: string, directory: string, signal?: AbortSignal) {
    const saved = savedFramePath(clip, sessionId, directory);
    if (saved) return saved;
    const stage = requireStage(clip);
    if (!sessionId || stage.confirmed !== sessionId || stage.ref.directory !== directory) throw new FrameServerError(409);
    try {
        const path = await commitFrameStage(stage.server, stage.ref, sessionId, signal);
        if (frameStage(clip) !== stage) throw new FrameServerError(410);
        savedCopies.set(frameStageStore(clip), { path, sessionId, directory, current: stage.server.current });
        return path;
    } catch (error) {
        if (error instanceof FrameServerError) handleStageError(clip, stage, error);
        throw error;
    }
}

export async function committedVideo(file: AttachedFile, sessionId: string, directory: string, direct: boolean, signal?: AbortSignal): Promise<AttachedFile[]> {
    const path = await stagedVideoPath(file, sessionId, directory, signal);
    const metadata = await probeVideoMetadata(file.file);
    if (direct) {
        const { saveOnSend: _held, ...sent } = file;
        if (!sent.dataUrl) sent.dataUrl = await readFileAsDataUrl(file.file, file.mimeType);
        return [sent, await prepareSavedCopyNote(file, path, metadata)];
    }
    const note = await prepareFileReference(file.file, path, metadata);
    committedSources.set(note.file, file);
    return [{ ...note, id: file.id, filename: file.filename, videoFrames: file.videoFrames,
        videoFrameState: file.videoFrameState, sourceDocumentId: file.sourceDocumentId }];
}
