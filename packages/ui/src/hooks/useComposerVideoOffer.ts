import React from 'react';
import type { StoreApi } from 'zustand/vanilla';
import type { useComposerEditorState } from '@/components/chat/composer/input/useComposerEditorState';
import type { SubmitOptions } from '@/components/chat/composer/input/chatInputProps';
import type { ComposerSendHandlers } from '@/components/chat/composer/input/composerSendHandlers';
import type { ComposerText } from '@/components/chat/composer/state/composerText';
import type { NewSessionDraftState } from '@/sync/session-ui-store';
import { useInputStore } from '@/sync/input-store';
import { subscribeRuntimeEndpointWillChange } from '@/lib/runtime-switch';
import type { DownscaleTarget } from '@/lib/video/downscalePolicy';

type ComposerRef = ReturnType<typeof useComposerEditorState>['composerRef'];

export type VideoOffer = {
    file: import('@/lib/nativeSharedFiles').SharedFile;
    target: DownscaleTarget;
    progress: StoreApi<number | null>;
    stage: 'choice' | 'compressing' | 'pending' | 'project';
    compress: () => void;
    sendWhenReady: (send: (id: string) => void, text: ComposerText, modeSignal: AbortSignal) => void;
    attachOriginal?: () => void;
    cancel: () => void;
};

type VideoQueue = {
    draftKey: string | null;
    owner: string | null;
    newDraftId: number | null;
    project: string | null | undefined;
    onProjectSelected?: () => void;
    afterAttach?: () => void;
    cancelPreparation?: () => void;
    offers: VideoOffer[];
    changed: () => void;
};

const videoQueues = new WeakMap<ComposerRef, VideoQueue>();

export function composerVideoQueue(composerRef: ComposerRef, draftKey: string | null) {
    const queue = videoQueues.get(composerRef);
    return queue?.draftKey === draftKey ? queue : undefined;
}

export function pendingVideoOffer(composerRef: ComposerRef, draftKey: string | null) {
    return composerVideoQueue(composerRef, draftKey)?.offers[0];
}

export function holdForVideo(
    composerRef: ComposerRef, draftKey: string | null, options: SubmitOptions | undefined,
    submit: ComposerSendHandlers['handleSubmitRef'], text: ComposerText, modeSignal: AbortSignal | null,
) {
    const queue = composerVideoQueue(composerRef, draftKey);
    const offer = queue?.offers[0];
    if (!queue || !offer) return false;
    if (modeSignal && options?.startedInDraft === undefined && options?.presetText === undefined) {
        offer.sendWhenReady((id) => {
            if (modeSignal.aborted) return;
            const message = text.get();
            const target = queue.draftKey;
            const isCurrent = () => {
                const state = useInputStore.getState();
                return videoQueues.get(composerRef) === queue && state.attachmentDraftKey === target && queue.draftKey === target
                    && state.attachedFiles.some((file) => file.id === id) && message === text.get();
            };
            const onInvalidate = (cancel: () => void) => {
                queue.cancelPreparation = cancel;
                const unsubscribe = text.subscribe(cancel);
                return () => {
                    unsubscribe();
                    if (queue.cancelPreparation === cancel) queue.cancelPreparation = undefined;
                };
            };
            if (isCurrent()) void submit.current({ startedInDraft: target, delivery: options?.delivery, compressedClip: { id, isCurrent, onInvalidate } });
        }, text, modeSignal);
    }
    return true;
}

type VideoDraft = Pick<NewSessionDraftState, 'draftId' | 'target' | 'bootstrapPendingDirectory' | 'directoryOverride'>;

export function useComposerVideoOffer(composerRef: ComposerRef, draftKey: string | null, draft: VideoDraft | null, owner = draftKey) {
    const newDraftId = draft?.draftId ?? null;
    const project = draft ? draft.target === 'chat' ? null : draft.bootstrapPendingDirectory ?? draft.directoryOverride ?? null : undefined;
    const [visible, setVisible] = React.useState<VideoOffer & { canSend: boolean }>();
    React.useLayoutEffect(() => {
        const reset = () => {
            const queue = videoQueues.get(composerRef);
            if (!queue) return;
            queue.cancelPreparation?.();
            for (const offer of [...queue.offers]) offer.cancel();
            videoQueues.set(composerRef, { ...queue, afterAttach: undefined, cancelPreparation: undefined });
        };
        window.addEventListener('pagehide', reset);
        const unsubscribe = subscribeRuntimeEndpointWillChange(({ previousRuntimeKey, runtimeKey }) => {
            if (previousRuntimeKey !== runtimeKey) reset();
        });
        return () => {
            window.removeEventListener('pagehide', reset);
            unsubscribe();
            reset();
            videoQueues.delete(composerRef);
        };
    }, [composerRef]);
    React.useLayoutEffect(() => {
        const queue = videoQueues.get(composerRef);
        if (queue && queue.newDraftId === newDraftId && (draft || queue.owner === owner)) {
            if (queue.draftKey === draftKey && queue.project === project) {
                const resume = queue.afterAttach;
                queue.afterAttach = undefined;
                resume?.();
                return;
            }
            const firstProject = queue.project === null && project;
            const movingDraft = !queue.afterAttach && queue.offers.every(({ stage }) => stage === 'choice' || stage === 'compressing');
            if (draftKey && (firstProject || movingDraft)) {
                queue.cancelPreparation?.();
                queue.project = project;
                queue.draftKey = draftKey;
                queue.onProjectSelected?.();
                queue.changed();
                return;
            }
        }
        queue?.cancelPreparation?.();
        if (queue) for (const offer of [...queue.offers]) offer.cancel();
        const offers: VideoOffer[] = [];
        const changed = () => {
            const first = offers[0];
            setVisible(first ? { ...first, canSend: offers.length === 1 && first.stage === 'compressing' } : undefined);
        };
        videoQueues.set(composerRef, { draftKey, owner, newDraftId, project, offers, changed });
    });
    return visible;
}
