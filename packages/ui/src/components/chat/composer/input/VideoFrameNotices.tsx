import { Button } from '@/components/ui/button';
import { formatFileSize } from '@/lib/fileSize';
import { useAutoVideoFrames, useFrameReview } from '@/hooks/useAutoVideoFrames';
import { useI18n } from '@/lib/i18n';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { useInputStore } from '@/sync/input-store';
import { chooseChatVideoPath, discardFrameStage, frameStage, savedFramePath } from '@/sync/staged-video';
import { autoFrameSource } from '../attachments/autoVideoFrames';
import { reviewOnServer, stillHere, type FrameTarget } from './frameUpload';
import { useAttachmentUploads } from './saveAttachmentsHeldForSend';
import { useComposerTextValue, type ComposerText } from '../state/composerText';

type Props = {
    files: AttachedFile[];
    inputs: readonly string[];
    otherVariantText?: string;
    draftKey: string | null;
    target?: FrameTarget | null;
    chatDraft?: boolean;
    radius?: string;
    text: ComposerText;
    attachmentsToSend: (text: string) => AttachedFile[];
    open: (filename: string) => void;
};

function FrameNotice({ clip, source, draftKey, text, attachmentsToSend, open, multiple, otherVariantText, target, chatDraft }:
    Omit<Props, 'files' | 'inputs'> & { clip: AttachedFile; source?: File; multiple: boolean }) {
    const { t } = useI18n();
    const cited = useComposerTextValue(text, value => attachmentsToSend(otherVariantText ? `${value}\n${otherVariantText}` : value).includes(clip));
    const count = clip.videoFrames?.frames.length;
    const state = clip.videoFrameState;
    const parallel = otherVariantText !== undefined;
    const { stage, failed, server, uploadFailed, setUploadFailed } = useFrameReview(clip, draftKey, target, Boolean(cited && source && !parallel));
    const saved = !parallel && savedFramePath(clip, target?.sessionId, target?.directory);
    const needsChoice = Boolean(stage && (parallel || stage === 'expired' || !target));
    const onSend = needsChoice && (!source || parallel || !server);
    const choice = t(onSend ? 'chat.frames.onSend' : 'chat.frames.pathOnly');
    const useLocal = () => {
        if (chatDraft) {
            if (!target || target.draft === null || !stillHere(target, clip, draftKey)) return;
            chooseChatVideoPath(clip, target.draft, target.directory);
        }
        discardFrameStage(clip);
        useInputStore.getState().setVideoFrames(clip, (onSend && clip.videoFrames) || { count: 'pins', frames: [] }, draftKey);
    };
    const pending = useAttachmentUploads(uploads => uploads.get(draftKey));
    const busy = Boolean(pending);
    const review = async () => {
        if (!server || !target || busy) return;
        const controller = new AbortController();
        setUploadFailed(false);
        const unsubscribe = text.subscribe(() => {
            if (!attachmentsToSend(text.get()).includes(clip)) controller.abort();
        });
        const ready = await reviewOnServer(clip, draftKey, server, target, controller).finally(unsubscribe);
        if (!ready && !controller.signal.aborted) setUploadFailed(true);
    };
    useAutoVideoFrames(clip, cited ? source : undefined, draftKey);
    if (!cited || (!source && !needsChoice) || (pending?.review?.file === clip.file && pending.review.id === clip.id)) return null;
    const host = server && `\u2068${server.host}\u2069`;
    const consent = host && !uploadFailed && !saved && !needsChoice ? t('chat.frames.captureConsent', { server: host }) : null;
    if (failed || needsChoice) return <div className={`flex flex-col px-3 typography-meta bg-[var(--status-warning-background)] [overflow-wrap:anywhere] ${consent ? 'gap-1 py-1.5' : 'gap-1.5 py-2'}`}
        onMouseDown={event => event.preventDefault()}>
        <div role="status" className={consent ? 'leading-tight' : undefined}>
            <div><bdi className="font-medium">{clip.filename}</bdi> · <bdi className="text-muted-foreground tabular-nums">{formatFileSize(clip.size)}</bdi></div>
            {consent ? <p>{consent}</p> : <>
                {uploadFailed ? t('chat.frames.uploadFailed') : saved ? t('chat.frames.saved')
                    : needsChoice ? t(parallel ? 'chat.frames.parallel' : 'chat.frames.expired') : t('chat.frames.failed')}
                {host && <div>{t('chat.frames.consent', { server: host })}</div>}
            </>}
        </div>
        <div className={`flex flex-wrap items-center gap-1 ${consent ? '-me-2' : ''}`}>
            {server ? <Button type="button" size="sm" variant="outline" className="max-w-full whitespace-normal h-auto min-h-8" disabled={busy}
                aria-label={`${t('chat.frames.upload')}: ${clip.filename}`} onClick={review}>{t('chat.frames.upload')}</Button>
                : !needsChoice && <Button type="button" size="sm" variant="link" disabled={busy} onClick={() => open(clip.filename)}
                    aria-label={`${t('chat.frames.extract')}: ${clip.filename}`}>{t('chat.frames.extract')}</Button>}
            {!saved && <Button type="button" size="sm" variant="ghost" className={consent ? 'max-w-full whitespace-normal h-auto min-h-8' : undefined} disabled={busy || (chatDraft && !target)}
                aria-label={`${choice}: ${clip.filename}`} onClick={useLocal}>{choice}</Button>}
        </div>
    </div>;
    const status = count ? t('chat.frames.selected', { frames: t(count === 1 ? 'chat.frames.one' : 'chat.frames.count', { count }) })
        : state === 'cleared' ? t('chat.frames.cleared') : t('chat.frames.preparing');
    return <div className="px-3 py-1 typography-meta">
        <span role="status" className="text-muted-foreground">
            {multiple && <bdi className="[overflow-wrap:anywhere]">{clip.filename}: </bdi>}{status}
        </span>{' '}
        <Button size="sm" variant="link" onClick={() => open(clip.filename)}
            aria-label={`${t('chat.frames.extract')}: ${clip.filename}`}>{t('chat.frames.extract')}</Button>
    </div>;
}

export function VideoFrameNotices({ files, inputs, radius, ...props }: Props) {
    const clips = files.flatMap(clip => {
        const source = autoFrameSource(clip, inputs);
        return source || frameStage(clip) ? [{ clip, source }] : [];
    });
    if (!clips.length) return null;
    return <div className="max-h-[clamp(14rem,40dvh,18rem)] overflow-y-auto"
        style={{ borderStartStartRadius: radius, borderStartEndRadius: radius }}>
        {clips.map(({ clip, source }) => <FrameNotice key={clip.id} {...props} clip={clip} source={source} multiple={clips.length > 1} />)}
    </div>;
}
