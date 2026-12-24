import { spyOn } from 'bun:test';
import { DictationClient } from '@/lib/dictation/dictation-client';
import { opencodeClient } from '@/lib/opencode/client';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { useConfigStore } from '@/stores/useConfigStore';
import { useInputStore } from '@/sync/input-store';
import { narrationChoice, narrationDestination } from './videoNarration';

export function narrationFixture(attachmentDraftKey: string | null = null, names = ['clip.mp4']) {
    const config = useConfigStore.getState();
    const input = useInputStore.getState();
    const { AudioDecoder, FileReader, Worker } = globalThis;
    const workers: Decoder[] = [];
    let beforeDecode: (() => void) | undefined;
    class Decoder {
        terminated = false;
        onmessage?: (event: { data: ArrayBuffer[] }) => void;
        postMessage() {
            workers.push(this);
            beforeDecode?.();
            queueMicrotask(() => this.onmessage?.({ data: [new Uint8Array([1, 2]).buffer] }));
        }
        terminate() { this.terminated = true; }
    }
    class Reader {
        result = '';
        onload?: () => void;
        async readAsDataURL(file: File) {
            this.result = `data:${file.type};base64,${Buffer.from(await file.arrayBuffer()).toString('base64')}`;
            this.onload?.();
        }
    }
    Object.assign(globalThis, { AudioDecoder: Decoder, Worker: Decoder, FileReader: Reader });
    const start = spyOn(DictationClient.prototype, 'startDictationStream').mockResolvedValue({ ackSeq: -1 });
    const audio = spyOn(DictationClient.prototype, 'sendRecording').mockResolvedValue(undefined);
    const finish = spyOn(DictationClient.prototype, 'finishDictationStream').mockResolvedValue({ text: 'Open the menu.' });
    const cancel = spyOn(DictationClient.prototype, 'cancelDictationStream');
    const write = spyOn(opencodeClient, 'writeOpenCodeTempFiles').mockImplementation(async (_, files) =>
        files.map(({ filename }) => ({ filename, path: `/repo/${filename}` })));
    useConfigStore.setState({ dictationEnabled: true, sttProvider: 'local', sttLocalModel: 'fixture' });
    const clips: AttachedFile[] = names.map((filename) => ({
        filename, id: filename, file: new File(['clip'], filename, { type: 'video/mp4' }),
        source: 'local', mimeType: 'video/mp4', size: 4, dataUrl: '', saveOnSend: true,
    }));
    useInputStore.setState({ attachmentDraftKey, attachedFiles: clips });
    return {
        start, audio, finish, cancel, write, workers, clips,
        onDecode: (callback: () => void) => { beforeDecode = callback; },
        select: (clip = clips[0]) => narrationChoice(clip).setState(narrationDestination(useConfigStore.getState())),
        restore() {
            for (const spy of [start, audio, finish, cancel, write]) spy.mockRestore();
            Object.assign(globalThis, { AudioDecoder, FileReader, Worker });
            useConfigStore.setState(config, true);
            useInputStore.setState(input, true);
        },
    };
}
