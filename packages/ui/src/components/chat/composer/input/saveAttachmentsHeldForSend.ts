import { create } from 'zustand';
import { toast } from '@/components/ui';
import { getChatDraftIdentityKey, isNewSessionDraftIdentity, type ChatDraftIdentity } from '@/lib/chatDraftPersistence';
import type { useI18n } from '@/lib/i18n';
import { OpencodeApiError } from '@/lib/opencode/client';
import { captureRuntimeInstance, subscribeRuntimeEndpointWillChange } from '@/lib/runtime-switch';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { useInputStore } from '@/sync/input-store';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { choseChatVideoPath, frameStage, matchesFrameDraft, savedFramePath } from '@/sync/staged-video';
import { narrationChoice, prepareNarrations, selectedNarrations } from './videoNarration';
import type { useComposerSessionScope } from './useComposerSessionScope';
import type { SubmitOptions } from './chatInputProps';
import type { ComposerText } from '../state/composerText';
import { autoFrameSource, prepareAutoFrames } from '../attachments/autoVideoFrames';

type Upload = { filename: string; loaded: number; size: number; cancel: () => void; transcribing?: boolean; review?: AttachedFile };
export const useAttachmentUploads = create<ReadonlyMap<string | null, Upload>>(() => new Map());

type FileScope = Pick<ReturnType<typeof useComposerSessionScope>,
    'newSessionDraftOpen' | 'newSessionDraft' | 'isBtwActive' | 'btwDirectory' | 'currentSessionDirectoryForSync' | 'currentDirectory' | 'chatDraftIdentity'>;

type Preparation = { clip?: SubmitOptions['compressedClip']; modeSignal?: AbortSignal; frameInputs?: readonly string[] };

export function saveComposerAttachments(
    scope: FileScope, queueDirectory: string | undefined, sent: readonly AttachedFile[],
    t: ReturnType<typeof useI18n>['t'], mediaInputs: readonly string[] | undefined, composerText: ComposerText, preparation: Preparation = {},
) {
    const { clip } = preparation;
    const { newSessionDraftOpen, newSessionDraft, isBtwActive, btwDirectory, currentSessionDirectoryForSync, currentDirectory } = scope;
    const prepared = newSessionDraft.preparedChatDirectory;
    const chatDirectory = prepared && sent.some(file => frameStage(file) || choseChatVideoPath(file, newSessionDraft.draftId, prepared)) ? prepared : null;
    const draftDirectory = newSessionDraft.target === 'chat' ? chatDirectory : newSessionDraft.bootstrapPendingDirectory ?? newSessionDraft.directoryOverride;
    if (clip && !sent.some((file) => file.id === clip.id)) return 'stopped';
    if (newSessionDraftOpen && (chatDirectory || sent.some(frameStage))) {
        const live = useSessionUIStore.getState().newSessionDraft;
        if (!live.open || live.draftId !== newSessionDraft.draftId || live.target !== newSessionDraft.target
            || !draftDirectory || draftDirectory !== (live.target === 'chat' ? live.preparedChatDirectory : live.bootstrapPendingDirectory ?? live.directoryOverride)) return 'stopped';
        if (sent.some(file => frameStage(file) && !matchesFrameDraft(file, live.draftId, draftDirectory))) return 'stopped';
    }
    if (newSessionDraftOpen && !draftDirectory && sent.some((file) => (file.saveOnSend || file.saveCopyOnSend) && file.mimeType.startsWith('video/'))) {
        if (sent.some(file => file.videoFrameState === 'failed' && autoFrameSource(file, mediaInputs))) return 'stopped';
        toast.info(t('chat.chatInput.chooseProject'));
        return 'stopped';
    }
    const sessionDirectory = (isBtwActive ? btwDirectory : queueDirectory) ?? currentSessionDirectoryForSync;
    const directory = (newSessionDraftOpen ? draftDirectory : sessionDirectory) ?? currentDirectory;
    return saveAttachmentsHeldForSend(scope.chatDraftIdentity, directory ?? undefined, sent, t, mediaInputs, 'normal', composerText, preparation);
}

export const saveAttachmentsHeldForSend = async (
    target: ChatDraftIdentity | null,
    directory: string | undefined,
    sent: readonly AttachedFile[],
    t: ReturnType<typeof useI18n>['t'],
    mediaInputs?: readonly string[],
    inputMode: 'normal' | 'shell' = 'normal',
    composerText?: ComposerText,
    { clip: intent, frameInputs = mediaInputs, modeSignal }: Preparation = {},
): Promise<'none' | 'saved' | 'stopped'> => {
    if (inputMode === 'shell') return 'none';
    const isSendCurrent = intent?.isCurrent;
    if (isSendCurrent?.() === false || modeSignal?.aborted) return 'stopped';
    if (sent.some(file => frameStage(file) && (!target || (frameStage(file) === 'expired' && !savedFramePath(file, target.sessionId, directory))))) return 'stopped';
    const selected = selectedNarrations(sent);
    const automatic = sent.flatMap(clip => {
        const source = autoFrameSource(clip, frameInputs);
        return source && !clip.videoFrames && clip.videoFrameState !== 'cleared' ? [{ clip, source }] : [];
    });
    const saves = sent.some(file => (file.saveOnSend || file.saveCopyOnSend) && !(target && isNewSessionDraftIdentity(target) && frameStage(file)));
    if (!selected.length && !automatic.length && !saves) return 'none';
    const isCurrentRuntime = captureRuntimeInstance();
    const draftKey = target ? getChatDraftIdentityKey(target) : useInputStore.getState().attachmentDraftKey;
    const staged = sent.filter(frameStage);
    if ((selected.length || automatic.length || staged.length) && useInputStore.getState().attachmentDraftKey !== draftKey) return 'stopped';
    if (useAttachmentUploads.getState().has(draftKey)) return 'stopped';
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const unsubscribeIntent = intent?.onInvalidate(cancel);
    const preparingVideo = selected.length > 0 || automatic.length > 0 || sent.some(file => (file.saveOnSend || file.saveCopyOnSend) && file.mimeType.startsWith('video/'));
    const unsubscribeText = preparingVideo && !intent ? composerText?.subscribe(cancel) : undefined;
    const unsubscribeDraft = selected.length || automatic.length || staged.length || intent ? useInputStore.subscribe(({ attachmentDraftKey }) => {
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
                return 'stopped';
            }
            const ready = await Promise.all(automatic.map(({ clip, source }) => prepareAutoFrames(clip, source, draftKey).finished));
            if (controller.signal.aborted || !isCurrentRuntime() || modeSignal?.aborted || !ready.every(Boolean)) return 'stopped';
            if (selected.some(({ clip, destination }) => narrationChoice(clip).getState() !== destination)) return 'stopped';
        }
        if (selected.length) modeSignal?.addEventListener('abort', cancel, { once: true });
        const transcripts = selected.length ? await prepareNarrations(selected, controller.signal, ({ filename }) => {
            const uploads = new Map(useAttachmentUploads.getState());
            uploads.set(draftKey, { filename, loaded: 0, size: 0, cancel, transcribing: true });
            useAttachmentUploads.setState(uploads, true);
        }, ({ filename }) => toast.warning(t('chat.chatInput.narration.failed', { filename }))) : undefined;
        modeSignal?.removeEventListener('abort', cancel);
        if (controller.signal.aborted || modeSignal?.aborted || !isCurrentRuntime()) return 'stopped';
        const failed = await useInputStore.getState().saveAttachmentsHeldForSend(target, directory, ids, {
            signal: controller.signal, onProgress, mediaInputs, transcripts, isSendCurrent, modeSignal,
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
        modeSignal?.removeEventListener('abort', cancel);
        unsubscribeIntent?.();
        unsubscribeText?.();
        unsubscribeDraft?.();
        unsubscribe();
        const uploads = new Map(useAttachmentUploads.getState());
        uploads.delete(draftKey);
        useAttachmentUploads.setState(uploads, true);
    }
    return !modeSignal?.aborted && useInputStore.getState().attachmentDraftKey === draftKey ? 'saved' : 'stopped';
};
