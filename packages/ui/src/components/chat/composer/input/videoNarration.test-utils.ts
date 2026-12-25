import { spyOn } from 'bun:test';
import { DictationClient } from '@/lib/dictation/dictation-client';
import { opencodeClient } from '@/lib/opencode/client';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { useConfigStore } from '@/stores/useConfigStore';
import { useInputStore } from '@/sync/input-store';
import { getChatDraftIdentityKey, type ChatDraftIdentity } from '@/lib/chatDraftPersistence';
import * as metadata from '@/lib/video/metadata';
import { discardFrameStage, rememberFrameStage } from '@/sync/staged-video';
import { narrationChoice, narrationDestination } from './videoNarration';

export function reviewedNarrationFixture(identity: ChatDraftIdentity, clear: boolean) {
    const fixture = narrationFixture(getChatDraftIdentityKey(identity));
    const [clip] = fixture.clips;
    const frame = { ms: 500, pinned: true, url: 'data:image/jpeg;base64,/9j/2Q==' };
    clip.videoFrames = { count: 'auto', frames: [{ ...frame, ms: 0, pinned: false }] };
    const latest = clear ? [] : [frame];
    const originalFetch = globalThis.fetch;
    const probe = spyOn(metadata, 'probeVideoMetadata').mockResolvedValue({ duration: 1, sizeBytes: clip.size });
    const commits: string[] = [];
    globalThis.fetch = async (url) => {
        if (String(url).endsWith('/api/video-frames/commit')) {
            commits.push(clip.id);
            useInputStore.getState().setVideoFrames(clip, { count: 'pins', frames: latest });
            return Response.json({ path: '/saved/clip.mp4' });
        }
        if (String(url).endsWith('/api/video-frames/release')) return Response.json({ ok: true });
        if (String(url).includes('/api/magic-prompts')) return Response.json({ version: 1, overrides: {} });
        throw new Error('network disabled');
    };
    rememberFrameStage(clip, { host: 'test', runtimeId: 'runtime', current: () => true }, {
        stageId: 'stage', clipId: clip.id, draftId: 'draft', directory: identity.directory, sessionId: identity.sessionId,
    }, null, Date.now() + 60000);
    useConfigStore.setState({ getModelMetadata: (providerId, id) => ({ providerId, id, modalities: { input: ['text', 'image'] } }) });
    fixture.select();
    return { ...fixture, clip, frame, commits, restore() {
        discardFrameStage(clip);
        globalThis.fetch = originalFetch;
        probe.mockRestore();
        fixture.restore();
    } };
}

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
