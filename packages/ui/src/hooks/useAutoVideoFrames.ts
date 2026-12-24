import React from 'react';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { pendingFrames, prepareAutoFrames } from '@/components/chat/composer/attachments/autoVideoFrames';

export function useAutoVideoFrames(clip: AttachedFile, source: File | undefined, draftKey: string | null) {
    React.useLayoutEffect(() => {
        if (!source || clip.videoFrames || clip.videoFrameState) return;
        return prepareAutoFrames(clip, source, draftKey).cancel;
    }, [clip, draftKey, source]);
}

export function useFramesPending(clip?: AttachedFile) {
    const pending = clip && pendingFrames(clip);
    const [completed, setCompleted] = React.useState<Promise<boolean>>();
    React.useEffect(() => {
        if (pending) void pending.then(() => setCompleted(pending));
    }, [pending]);
    return pending && completed !== pending;
}
