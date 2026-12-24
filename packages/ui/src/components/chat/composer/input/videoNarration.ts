import { createStore, type StoreApi } from 'zustand';
import { getDictationStartOptions } from '@/hooks/useDictation';
import { isVSCodeRuntime } from '@/lib/desktop';
import type { useI18n } from '@/lib/i18n';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { transcribeVideo } from '@/lib/video/audioTranscript';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { useConfigStore } from '@/stores/useConfigStore';
import { transcriptId } from '@/sync/attachment-notes';
import { localVideoFile } from '@/sync/input-store';
import { videoOwner } from '@/sync/video-frames';

const choices = new WeakMap<AttachedFile, StoreApi<string | null>>();

export function narrationChoice(clip: AttachedFile) {
    const owner = videoOwner(clip);
    let choice = choices.get(owner);
    if (!choice) {
        choice = createStore<string | null>(() => null);
        choices.set(owner, choice);
    }
    return choice;
}

function transcriptionHostname(serverUrl: string): string | null {
    try {
        const url = new URL(serverUrl);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
        return url.hostname;
    } catch {
        return null;
    }
}

export function narrationNotice(
    { sttProvider, sttServerUrl }: Pick<ReturnType<typeof useConfigStore.getState>, 'sttProvider' | 'sttServerUrl'>,
    t: ReturnType<typeof useI18n>['t'],
): string {
    if (sttProvider === 'local') return t('chat.chatInput.narration.noticeLocal');
    if (sttProvider === 'opencode') return t('chat.chatInput.narration.notice', { service: 'OpenCode' });
    const hostname = transcriptionHostname(sttServerUrl)?.replace(/\.$/, '');
    if (!hostname || !/^https?:\/\/[^/\\\s]/i.test(sttServerUrl.trim()) || !/^(?:[a-z0-9._-]+|\[[a-f0-9:]+\])$/i.test(hostname)) {
        return t('chat.chatInput.narration.noticeServer');
    }
    return t('chat.chatInput.narration.notice', { service: hostname });
}

export function narrationDestination(state: ReturnType<typeof useConfigStore.getState>): string | null {
    if (!state.dictationEnabled || isVSCodeRuntime() || !globalThis.Worker || !globalThis.AudioDecoder) return null;
    const { sttProvider, sttModel, sttServerUrl, sttOpencodeModel, sttLocalModel } = state;
    if (sttProvider === 'local' && !sttLocalModel.trim()) return null;
    if (sttProvider === 'opencode' && !sttOpencodeModel.trim()) return null;
    if (sttProvider === 'openai-compatible' && (!sttModel.trim() || !transcriptionHostname(sttServerUrl))) return null;
    return JSON.stringify([getRuntimeKey(), sttProvider, sttModel, sttServerUrl, state.sttEndpointPath, state.sttKeyProvider, sttOpencodeModel, sttLocalModel]);
}

export function narrationCandidates(files: readonly AttachedFile[]) {
    const ids = new Set(files.map((file) => file.id));
    return files.flatMap((clip) => {
        const file = localVideoFile(clip);
        return file && !ids.has(transcriptId(clip)) ? [{ clip, file }] : [];
    });
}

export function selectedNarrations(sent: readonly AttachedFile[]) {
    if (!sent.some((clip) => choices.has(videoOwner(clip)))) return [];
    const destination = narrationDestination(useConfigStore.getState());
    if (!destination) return [];
    return narrationCandidates(sent).flatMap(({ clip, file }) =>
        choices.get(videoOwner(clip))?.getState() === destination ? [{ clip, file, destination }] : []);
}

export async function prepareNarrations(
    selected: ReturnType<typeof selectedNarrations>,
    signal: AbortSignal,
    onStart: (clip: AttachedFile) => void,
    onFailure: (clip: AttachedFile) => void,
) {
    const transcripts = new Map<AttachedFile, string>();
    for (const { clip, file, destination } of selected) {
        signal.throwIfAborted();
        if (narrationDestination(useConfigStore.getState()) !== destination) continue;
        onStart(clip);
        try {
            const text = await transcribeVideo(file, { ...getDictationStartOptions(), correct: false }, signal);
            signal.throwIfAborted();
            if (!text || text.length > 64 * 1024) onFailure(clip);
            else transcripts.set(clip, text);
        } catch {
            signal.throwIfAborted();
            onFailure(clip);
        }
    }
    return transcripts;
}
