import { create } from 'zustand';
import { toast } from '@/components/ui';
import { getChatDraftIdentityKey, type ChatDraftIdentity } from '@/lib/chatDraftPersistence';
import type { useI18n } from '@/lib/i18n';
import { OpencodeApiError } from '@/lib/opencode/client';
import { captureRuntimeInstance, subscribeRuntimeEndpointWillChange } from '@/lib/runtime-switch';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { useInputStore } from '@/sync/input-store';
import { narrationChoice, prepareNarrations, selectedNarrations } from './videoNarration';
import type { useComposerSessionScope } from './useComposerSessionScope';
import type { SubmitOptions } from './chatInputProps';
import type { ComposerText } from '../state/composerText';
import { autoFrameSource, prepareAutoFrames } from '../attachments/autoVideoFrames';

type Upload = { filename: string; loaded: number; size: number; cancel: () => void; transcribing?: boolean };
export const useAttachmentUploads = create<ReadonlyMap<string | null, Upload>>(() => new Map());

type FileScope = Pick<ReturnType<typeof useComposerSessionScope>,
    'newSessionDraftOpen' | 'newSessionDraft' | 'isBtwActive' | 'btwDirectory' | 'currentSessionDirectoryForSync' | 'currentDirectory' | 'chatDraftIdentity'>;

export function saveComposerAttachments(
    scope: FileScope, queueDirectory: string | undefined, sent: readonly AttachedFile[],
    t: ReturnType<typeof useI18n>['t'], mediaInputs: readonly string[] | undefined, composerText: ComposerText, clip?: SubmitOptions['compressedClip'],
) {
    const { newSessionDraftOpen, newSessionDraft, isBtwActive, btwDirectory, currentSessionDirectoryForSync, currentDirectory } = scope;
    const draftDirectory = newSessionDraft.target === 'chat' ? null : newSessionDraft.bootstrapPendingDirectory ?? newSessionDraft.directoryOverride;
    if (clip && !sent.some((file) => file.id === clip.id)) return 'stopped';
    if (newSessionDraftOpen && !draftDirectory && sent.some((file) => (file.saveOnSend || file.saveCopyOnSend) && file.mimeType.startsWith('video/'))) {
        toast.info(t('chat.chatInput.chooseProject'));
        return 'stopped';
    }
    const sessionDirectory = (isBtwActive ? btwDirectory : queueDirectory) ?? currentSessionDirectoryForSync;
    const directory = (newSessionDraftOpen ? draftDirectory : sessionDirectory) ?? currentDirectory;
    return saveAttachmentsHeldForSend(scope.chatDraftIdentity, directory ?? undefined, sent, t, mediaInputs, 'normal', composerText, clip);
}

export const saveAttachmentsHeldForSend = async (
    target: ChatDraftIdentity | null,
    directory: string | undefined,
    sent: readonly AttachedFile[],
    t: ReturnType<typeof useI18n>['t'],
    mediaInputs?: readonly string[],
    inputMode: 'normal' | 'shell' = 'normal',
    composerText?: ComposerText,
    intent?: SubmitOptions['compressedClip'],
    frameInputs = mediaInputs,
): Promise<'none' | 'saved' | 'stopped'> => {
    const isSendCurrent = intent?.isCurrent;
    if (isSendCurrent && !isSendCurrent()) return 'stopped';
    const selected = inputMode === 'normal' ? selectedNarrations(sent) : [];
    const automatic = inputMode === 'normal' ? sent.flatMap(clip => {
        const source = autoFrameSource(clip, frameInputs);
        return source && !clip.videoFrames && clip.videoFrameState !== 'cleared' ? [{ clip, source }] : [];
    }) : [];
    if (!selected.length && !automatic.length && !sent.some((file) => file.saveOnSend || file.saveCopyOnSend)) return 'none';
    const isCurrentRuntime = captureRuntimeInstance();
    const draftKey = target ? getChatDraftIdentityKey(target) : useInputStore.getState().attachmentDraftKey;
    if ((selected.length || automatic.length) && useInputStore.getState().attachmentDraftKey !== draftKey) return 'stopped';
    if (useAttachmentUploads.getState().has(draftKey)) return 'stopped';
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const unsubscribeIntent = intent?.onInvalidate(cancel);
    const preparingVideo = selected.length > 0 || automatic.length > 0 || sent.some(file => (file.saveOnSend || file.saveCopyOnSend) && file.mimeType.startsWith('video/'));
    const unsubscribeText = preparingVideo && !intent ? composerText?.subscribe(cancel) : undefined;
    const unsubscribeDraft = selected.length || automatic.length || intent ? useInputStore.subscribe(({ attachmentDraftKey }) => {
        if (attachmentDraftKey !== draftKey || isSendCurrent?.() === false) cancel();
    }) : undefined;
    const unsubscribe = subscribeRuntimeEndpointWillChange(({ previousRuntimeKey, runtimeKey }) => {
        if (previousRuntimeKey !== runtimeKey) cancel();
    });
    const onProgress = ({ filename, size }: AttachedFile, loaded: number) => {
        const uploads = useAttachmentUploads.getState();
        const current = uploads.get(draftKey);
        if (!current?.transcribing && current?.filename === filename && loaded < size && loaded - current.loaded < size / 100) return;
        useAttachmentUploads.setState(new Map(uploads).set(draftKey, { filename, loaded, size, cancel }), true);
    };
    const ids = new Set(sent.map((file) => file.id));
    try {
        if (automatic.length) {
            if (automatic.some(({ clip }) => clip.videoFrameState === 'failed')) {
                toast.error(t('chat.frames.failed'));
                return 'stopped';
            }
            const ready = await Promise.all(automatic.map(({ clip, source }) => prepareAutoFrames(clip, source, draftKey).finished));
            if (controller.signal.aborted || !isCurrentRuntime() || !ready.every(Boolean)) return 'stopped';
            if (selected.some(({ clip, destination }) => narrationChoice(clip).getState() !== destination)) return 'stopped';
        }
        const transcripts = selected.length ? await prepareNarrations(selected, controller.signal, ({ filename }) => {
            const uploads = new Map(useAttachmentUploads.getState());
            uploads.set(draftKey, { filename, loaded: 0, size: 0, cancel, transcribing: true });
            useAttachmentUploads.setState(uploads, true);
        }, ({ filename }) => toast.warning(t('chat.chatInput.narration.failed', { filename }))) : undefined;
        if (controller.signal.aborted || !isCurrentRuntime()) return 'stopped';
        const failed = await useInputStore.getState().saveAttachmentsHeldForSend(target, directory, ids, {
            signal: controller.signal, onProgress, mediaInputs, transcripts, isSendCurrent,
        });
        if (controller.signal.aborted || !isCurrentRuntime() || (isSendCurrent && !isSendCurrent())) return 'stopped';
        if (failed.length > 0) {
            toast.error(t('chat.chatInput.toast.fileSaveFailed', { files: failed.join(', ') }));
            return 'stopped';
        }
        for (const { clip } of selected) narrationChoice(clip).setState(null);
    } catch (error) {
        if (!controller.signal.aborted && isCurrentRuntime()) {
            if (error instanceof OpencodeApiError && error.status === 413) toast.error(t('chat.chatInput.toast.uploadLimit'));
            else toast.error(t('chat.chatInput.toast.fileSaveFailed', { files: sent.map((file) => file.filename).join(', ') }));
        }
        return 'stopped';
    } finally {
        unsubscribeIntent?.();
        unsubscribeText?.();
        unsubscribeDraft?.();
        unsubscribe();
        const uploads = new Map(useAttachmentUploads.getState());
        uploads.delete(draftKey);
        useAttachmentUploads.setState(uploads, true);
    }
    return useInputStore.getState().attachmentDraftKey === draftKey ? 'saved' : 'stopped';
};
