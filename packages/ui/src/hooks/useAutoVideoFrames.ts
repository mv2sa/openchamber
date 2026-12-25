import React from 'react';
import { useStore } from 'zustand';
import { availableFrameServer, type FrameServer } from '@/lib/video/frameServer';
import { discardFrameStage, frameStageStore } from '@/sync/staged-video';
import type { FrameTarget } from '@/components/chat/composer/input/frameUpload';
import { useAttachmentUploads } from '@/components/chat/composer/input/saveAttachmentsHeldForSend';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { missedVideoDraw, pendingFrames, prepareAutoFrames } from '@/components/chat/composer/attachments/autoVideoFrames';

export function useFrameReviewLifetime(draftKey: string | null, draft: number | null, enabled: boolean) {
    React.useLayoutEffect(() => () => {
        const upload = useAttachmentUploads.getState().get(draftKey);
        if (enabled && upload?.review) upload.cancel();
    }, [draftKey, draft, enabled]);
}

export function useFrameReview(clip: AttachedFile, draftKey: string | null, target: FrameTarget | null | undefined, canReview: boolean) {
    const stage = useStore(frameStageStore(clip));
    React.useEffect(() => {
        if (!stage || stage === 'expired' || !target) return;
        if (stage.ref.directory !== target.directory || stage.confirmed !== target.sessionId
            || (!stage.confirmed && stage.draft !== target.draft)) discardFrameStage(clip, true);
    }, [stage, target, clip]);
    const failed = clip.videoFrameState === 'failed' || stage === 'expired';
    const eligible = Boolean(canReview && failed && target && clip.saveOnSend && missedVideoDraw(clip.file));
    const [server, setServer] = React.useState<FrameServer | null>(null);
    const [uploadFailed, setUploadFailed] = React.useState(false);
    React.useEffect(() => {
        if (!eligible) return;
        const controller = new AbortController();
        void availableFrameServer(controller.signal).then(result => { if (!controller.signal.aborted) setServer(result); });
        return () => {
            controller.abort();
            setServer(null);
            setUploadFailed(false);
        };
    }, [eligible, clip.file, draftKey, target?.draft, target?.directory, target?.sessionId]);
    return { stage, failed, server: eligible && server?.current() ? server : null, uploadFailed, setUploadFailed };
}

export function useAutoVideoFrames(clip: AttachedFile, source: File | undefined, draftKey: string | null) {
    React.useLayoutEffect(() => {
        if (!source || clip.videoFrames || clip.videoFrameState) return;
        return prepareAutoFrames(clip, source, draftKey).cancel;
    }, [clip, draftKey, source]);
}

export function useFramesPending(clip?: AttachedFile) {
    const pending = clip && pendingFrames(clip);
    const reviewing = useAttachmentUploads(uploads => Boolean(clip && [...uploads.values()].some(({ review }) =>
        review?.id === clip.id && review.file === clip.file)));
    const [completed, setCompleted] = React.useState<Promise<boolean>>();
    React.useEffect(() => {
        if (pending) void pending.then(() => setCompleted(pending));
    }, [pending]);
    return reviewing || (pending && completed !== pending);
}
