import { locationOf } from '@/lib/locations/location';
import { subscribeRuntimeEndpointWillChange } from '@/lib/runtime-switch';
import { generateUuid } from '@/lib/uuid';
import { releaseFrameStage, uploadForFrames, type FrameServer } from '@/lib/video/frameServer';
import { useInputStore } from '@/sync/input-store';
import { useSessionUIStore, type NewSessionDraftState } from '@/sync/session-ui-store';
import { frameStage, rememberFrameStage } from '@/sync/staged-video';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { missedVideoDraw } from '../attachments/autoVideoFrames';
import { useAttachmentUploads } from './saveAttachmentsHeldForSend';

export type FrameTarget = { sessionId: string | null; draft: number | null; directory: string };

export function frameTargetFor(draft: NewSessionDraftState | null, sessionId: string | null, sessionDirectory?: string | null): FrameTarget | null {
    if (draft && (!draft.open || draft.pendingWorktreeRequestId || draft.worktreeStartDirectory)) return null;
    const directory = draft ? draft.target === 'chat' ? draft.preparedChatDirectory : draft.bootstrapPendingDirectory ?? draft.directoryOverride : sessionDirectory;
    if ((!draft && !sessionId) || !directory?.startsWith('/') || locationOf(directory).kind !== 'local') return null;
    return { draft: draft?.draftId ?? null, sessionId: draft ? null : sessionId, directory };
}

export function stillHere(target: FrameTarget, clip: AttachedFile, draftKey: string | null) {
    const input = useInputStore.getState();
    if (input.attachmentDraftKey !== draftKey || !input.attachedFiles.includes(clip)) return false;
    const { currentSessionId, newSessionDraft, currentSessionDirectory, getDirectoryForSession } = useSessionUIStore.getState();
    const current = frameTargetFor(newSessionDraft.open ? newSessionDraft : null, currentSessionId,
        currentSessionId ? getDirectoryForSession(currentSessionId) ?? currentSessionDirectory : null);
    return current?.draft === target.draft && current.sessionId === target.sessionId && current.directory === target.directory;
}

export async function reviewOnServer(clip: AttachedFile, draftKey: string | null, server: FrameServer,
    target: FrameTarget, controller: AbortController) {
    const { signal } = controller;
    const current = () => !signal.aborted && server.current() && stillHere(target, clip, draftKey);
    if (!current() || !clip.saveOnSend || !missedVideoDraw(clip.file) || useAttachmentUploads.getState().has(draftKey)
        || (clip.videoFrameState !== 'failed' && frameStage(clip) !== 'expired')) return false;
    const cancel = () => controller.abort();
    const check = () => { if (!current()) cancel(); };
    const stop = [useInputStore.subscribe(check), useSessionUIStore.subscribe(check), subscribeRuntimeEndpointWillChange(cancel)];
    const progress = (loaded: number) => {
        if (!current()) return;
        const uploads = new Map(useAttachmentUploads.getState());
        uploads.set(draftKey, { filename: clip.filename, loaded, size: clip.file.size, cancel, review: clip });
        useAttachmentUploads.setState(uploads, true);
    };
    try {
        progress(0);
        const scope = { draftId: generateUuid(), clipId: clip.id, sessionId: target.sessionId, directory: target.directory };
        const result = await uploadForFrames(server, scope, clip.file, clip.filename, signal, progress);
        const ref = { ...scope, stageId: result.stageId };
        if (!current() || result.expiresAt <= Date.now()) {
            void releaseFrameStage(server, ref);
            return false;
        }
        const unique = new Map(result.frames.map(frame => [frame.ms, { ...frame, pinned: false }]));
        rememberFrameStage(clip, server, ref, target.draft, result.expiresAt);
        useInputStore.getState().setVideoFrames(clip, clip.videoFrames ?? { count: 'auto', frames: [...unique.values()] }, draftKey);
        return true;
    } catch { return false; }
    finally {
        stop.forEach(unsubscribe => unsubscribe());
        const uploads = new Map(useAttachmentUploads.getState());
        if (uploads.get(draftKey)?.cancel === cancel) {
            uploads.delete(draftKey);
            useAttachmentUploads.setState(uploads, true);
        }
    }
}
