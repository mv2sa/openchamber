import { DictationClient, type DictationStartOptions } from '@/lib/dictation/dictation-client';
import { afterDelay } from '@/lib/timing/afterDelay';

function extractAudio(file: File, signal: AbortSignal): Promise<ArrayBuffer[]> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./audioTranscript.worker.ts', import.meta.url), { type: 'module' });
        const stop = () => {
            cancelDeadline();
            signal.removeEventListener('abort', fail);
            worker.terminate();
        };
        const fail = () => {
            stop();
            reject(new Error('Audio extraction failed'));
        };
        const cancelDeadline = afterDelay(60_000, fail);
        signal.addEventListener('abort', fail, { once: true });
        worker.onerror = worker.onmessageerror = fail;
        worker.onmessage = ({ data }: MessageEvent<ArrayBuffer[] | null>) => {
            if (!data) return fail();
            stop();
            resolve(data);
        };
        try {
            worker.postMessage(file);
        } catch {
            fail();
        }
    });
}

export const createRecordingClient = (openSocket?: ConstructorParameters<typeof DictationClient>[0]) =>
    new DictationClient(openSocket, { delaysMs: [], budgetMs: 0 });

export async function transcribeVideo(file: File, options: DictationStartOptions, signal: AbortSignal): Promise<string> {
    const audio = await extractAudio(file, signal);
    signal.throwIfAborted();
    if (!audio.length) return '';

    const client = createRecordingClient();
    const id = `dic_${crypto.randomUUID()}`;
    const cancel = () => {
        client.cancelDictationStream(id);
        client.dispose();
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
        await client.startDictationStream(id, 'audio/pcm;rate=16000;bits=16', { ...options, recording: true });
        signal.throwIfAborted();
        const finalSeq = audio.length - 1;
        await client.sendRecording(id, audio, signal);
        audio.length = 0;
        signal.throwIfAborted();
        const { text } = await client.finishDictationStream(id, finalSeq);
        signal.throwIfAborted();
        return text.trim();
    } finally {
        signal.removeEventListener('abort', cancel);
        if (client.isStreamActive(id)) cancel();
        client.dispose();
    }
}
