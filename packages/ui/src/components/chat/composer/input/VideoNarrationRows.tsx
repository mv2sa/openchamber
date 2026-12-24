import { useStore } from 'zustand';
import { Checkbox } from '@/components/ui/checkbox';
import { attachmentsCitedIn } from '@/lib/attachmentIdentity';
import { useI18n } from '@/lib/i18n';
import { useVideoNarrationAvailability } from '@/hooks/useVideoNarrationAvailability';
import { MAX_NARRATION_MINUTES } from '@/lib/video/narrationLimit';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { useConfigStore } from '@/stores/useConfigStore';
import { type ComposerText, useComposerTextValue } from '../state/composerText';
import { useAttachmentUploads } from './saveAttachmentsHeldForSend';
import { narrationCandidates, narrationChoice, narrationDestination, narrationNotice } from './videoNarration';

function VideoNarrationRow({ clip, file, text, destination }: {
    clip: AttachedFile; file: File; text: ComposerText; destination: string;
}) {
    const { t } = useI18n();
    const cited = useComposerTextValue(text, (value) => attachmentsCitedIn(value, [clip]).length > 0);
    const audio = useVideoNarrationAvailability(file);
    const choice = narrationChoice(clip);
    const checked = useStore(choice) === destination;
    const notice = useConfigStore((state) => checked ? narrationNotice(state, t) : null);
    if (!cited || !audio) return null;
    if (audio.tooLong) return (
        <div className="flex oc-composer-row items-center gap-2 px-3 typography-meta text-muted-foreground">
            <span>{t('chat.chatInput.narration.limit', { minutes: MAX_NARRATION_MINUTES })}</span>
            <span dir="auto" className="oc-ui-start-align min-w-0 flex-1 truncate font-mono" title={clip.filename}>{clip.filename}</span>
        </div>
    );
    const label = t('chat.chatInput.narration.transcribe');
    return (
        <label className="block cursor-pointer px-3 typography-meta" onMouseDown={(event) => event.preventDefault()}>
            <span className="flex oc-composer-row items-center gap-2">
                <Checkbox checked={checked} onChange={(next) => choice.setState(next ? destination : null)}
                    ariaLabel={`${label}: ${clip.filename}`} />
                <span>{label}</span>
                <span dir="auto" className="oc-ui-start-align min-w-0 flex-1 truncate font-mono text-muted-foreground"
                    title={clip.filename}>{clip.filename}</span>
            </span>
            {notice && <span className="block pb-1 text-muted-foreground [overflow-wrap:anywhere]">{notice}</span>}
        </label>
    );
}

export function VideoNarrationRows({ files, text, draftKey }: {
    files: readonly AttachedFile[]; text: ComposerText; draftKey: string | null;
}) {
    const destination = useConfigStore(narrationDestination);
    const busy = useAttachmentUploads((uploads) => uploads.has(draftKey));
    if (!destination || busy || !files.length) return null;
    const candidates = narrationCandidates(files);
    if (!candidates.length) return null;
    return <div className="max-h-32 overflow-y-auto">
        {candidates.map(({ clip, file }) => (
            <VideoNarrationRow key={clip.id} clip={clip} file={file} text={text} destination={destination} />
        ))}
    </div>;
}
