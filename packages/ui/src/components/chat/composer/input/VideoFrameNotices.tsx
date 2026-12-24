import { Button } from '@/components/ui/button';
import { useAutoVideoFrames } from '@/hooks/useAutoVideoFrames';
import { useI18n } from '@/lib/i18n';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { useInputStore } from '@/sync/input-store';
import { autoFrameSource } from '../attachments/autoVideoFrames';
import { useComposerTextValue, type ComposerText } from '../state/composerText';

type Props = {
    files: AttachedFile[];
    inputs: readonly string[];
    otherVariantText?: string;
    draftKey: string | null;
    text: ComposerText;
    attachmentsToSend: (text: string) => AttachedFile[];
    open: (filename: string) => void;
};

function FrameNotice({ clip, source, draftKey, text, attachmentsToSend, open, multiple, otherVariantText }:
    Omit<Props, 'files' | 'inputs'> & { clip: AttachedFile; source: File; multiple: boolean }) {
    const { t } = useI18n();
    const cited = useComposerTextValue(text, value => attachmentsToSend(otherVariantText ? `${value}\n${otherVariantText}` : value).includes(clip));
    const count = clip.videoFrames?.frames.length;
    const state = clip.videoFrameState;
    useAutoVideoFrames(clip, cited ? source : undefined, draftKey);
    if (!cited) return null;
    const status = count ? t('chat.frames.selected', { frames: t(count === 1 ? 'chat.frames.one' : 'chat.frames.count', { count }) })
        : state === 'cleared' ? t('chat.frames.cleared') : state === 'failed' ? t('chat.frames.failed') : t('chat.frames.preparing');
    return <div className="px-3 py-1 typography-meta">
        <span role="status" className="text-muted-foreground">
            {multiple && <bdi className="[overflow-wrap:anywhere]">{clip.filename}: </bdi>}{status}
        </span>{' '}
        <Button size="sm" variant="link" onClick={() => open(clip.filename)}
            aria-label={`${t('chat.frames.extract')}: ${clip.filename}`}>{t('chat.frames.extract')}</Button>
        {state === 'failed' && <Button size="sm" variant="ghost" onClick={() =>
            useInputStore.getState().setVideoFrames(clip, { count: 'pins', frames: [] }, draftKey)}>{t('chat.frames.pathOnly')}</Button>}
    </div>;
}

export function VideoFrameNotices({ files, inputs, ...props }: Props) {
    const clips = files.flatMap(clip => {
        const source = autoFrameSource(clip, inputs);
        return source ? [{ clip, source }] : [];
    });
    if (!clips.length) return null;
    return <div className="max-h-32 overflow-y-auto">
        {clips.map(({ clip, source }) => <FrameNotice key={clip.id} {...props} clip={clip} source={source} multiple={clips.length > 1} />)}
    </div>;
}
