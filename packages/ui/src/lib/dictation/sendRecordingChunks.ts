import { afterDelay } from '@/lib/timing/afterDelay';
import type { DictationClient } from './dictation-client';

const WINDOW_SIZE = 8;

export async function sendRecordingChunks(
    client: DictationClient,
    dictationId: string,
    chunks: readonly ArrayBuffer[],
    signal: AbortSignal,
    acknowledgements: Map<string, (seq: number) => void>,
): Promise<void> {
    for (let first = 0; first < chunks.length; first += WINDOW_SIZE) {
        signal.throwIfAborted();
        const end = Math.min(first + WINDOW_SIZE, chunks.length);
        await new Promise<void>((resolve, reject) => {
            const stop = (error?: Error) => {
                cancelDeadline();
                signal.removeEventListener('abort', cancelled);
                unsubscribe();
                disconnect();
                acknowledgements.delete(dictationId);
                if (error) reject(error);
                else resolve();
            };
            const cancelled = () => stop(new Error('Dictation cancelled'));
            const cancelDeadline = afterDelay(30_000, () => stop(new Error('Dictation upload timed out')));
            const unsubscribe = client.subscribeStreamError((id, error) => {
                if (id === dictationId) stop(error);
            });
            const disconnect = client.subscribeConnectionStatus((connected) => {
                if (!connected) stop(new Error('Dictation connection lost'));
            });
            signal.addEventListener('abort', cancelled, { once: true });
            acknowledgements.set(dictationId, (seq) => { if (seq === end - 1) stop(); });
            for (let i = first; i < end; i++) {
                const bytes: Uint8Array & { toBase64?: () => string } = new Uint8Array(chunks[i]);
                const audio = bytes.toBase64?.() ?? btoa(String.fromCharCode(...bytes));
                if (!client.sendDictationStreamChunk(dictationId, i, audio)) return stop(new Error('Dictation connection lost'));
            }
        });
    }
}
