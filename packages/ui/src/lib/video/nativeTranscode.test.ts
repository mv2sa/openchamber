import { Capacitor } from '@capacitor/core';
import type { JsonValue } from '@openchamber/sdk';
import { afterEach, expect, spyOn, test } from 'bun:test';
import { Window } from 'happy-dom';
import { downscaleVideo, type NativeTranscode } from './downscale';
import { transcodeWithPlugin } from './nativeTranscode';

const path = '/cache/oc-video/252a6c2f-20e7-4b42-b913-2737cf416137.mp4';
const source = {
    path: '/cache/oc-video/54fc01de-969c-4331-a1e5-efbc6860cc24.mov',
    name: 'recording.MOV', size: 167 * 1024 ** 2, type: 'video/quicktime',
};
const target = { bytes: 100 * 1024 ** 2, resolution: 1080 as const };
const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
const mocks: Array<{ mockRestore(): void }> = [];
afterEach(() => {
    for (const mock of mocks.splice(0)) mock.mockRestore();
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
});

function fixture(complete: () => Promise<JsonValue>) {
    const controller = new AbortController();
    const starts: Array<{ id: string; source?: string; size: number }> = [];
    const chunks: string[] = [];
    const releases = new Set<string>();
    const progress: number[] = [];
    let removed = false;
    let report = (_event: JsonValue) => {};
    const native = transcodeWithPlugin({
        begin: async (request) => { starts.push(request); },
        append: async ({ chunk }) => { chunks.push(chunk); },
        release: async ({ id }) => { releases.add(id); },
        addListener: async (_, listener) => {
            report = listener;
            return { remove: async () => { removed = true; } };
        },
        compress: async ({ id, targetBytes }) => {
            expect(targetBytes).toBe(target.bytes);
            report({ id: 'old', fraction: 0.8, retry: false });
            report({ id, fraction: 4, retry: false });
            report({ id, fraction: 0.22, retry: false });
            return complete();
        },
    });
    const run = (file: Parameters<NativeTranscode>[0]['file'] = source) => downscaleVideo({
        file, target, signal: controller.signal, onProgress: (event) => progress.push(event.fraction),
    }, native);
    return { run, starts, chunks, controller, progress, cleaned: () => removed && releases.has(starts[0].id) };
}

test('share compression reads only the bounded MP4 through the local handler and ignores foreign progress', async () => {
    const win = new Window({ url: 'capacitor://localhost' });
    Object.assign(win, { Capacitor: { getPlatform: () => 'ios' } });
    Object.assign(globalThis, { window: win });
    const size = 2 * 1024 * 1024 + 1;
    const calls: string[] = [];
    mocks.push(
        spyOn(Capacitor, 'convertFileSrc').mockImplementation((value) => `capacitor://localhost/_capacitor_file_${value}`),
        spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
            expect(String(url)).toBe(`capacitor://localhost/_capacitor_file_${path}`);
            calls.push(new Headers(options?.headers).get('Range') ?? '');
            return new Response(calls.length === 1 ? new Uint8Array(size - 1) : new Uint8Array([9]), { status: 206 });
        }),
    );
    const job = fixture(async () => ({ path, size }));
    try {
        const file = await job.run();
        expect(file.name).toBe('recording-compressed.mp4');
        expect(file.size).toBe(size);
        expect(file.type).toBe('video/mp4');
        expect(new Uint8Array(await file.slice(-1).arrayBuffer())).toEqual(new Uint8Array([9]));
        expect(job.starts[0].source).toBe(source.path.split('/').pop());
        expect(job.chunks).toEqual([]);
        expect(job.progress).toEqual([0.22]);
        expect(calls).toEqual(['bytes=0-2097151', 'bytes=2097152-2097152']);
        expect(job.cleaned()).toBe(true);
    } finally {
        win.close();
    }
});

test('a picked file stages bounded binary chunks, preserves all byte values and cleans up after refusal', async () => {
    const bytes = Uint8Array.from({ length: 262149 }, (_, i) => i % 256);
    const job = fixture(async () => ({ error: 'tooLong' }));
    await expect(job.run(new File([bytes], 'pick.mov'))).rejects.toThrow('tooLong');
    expect(job.starts[0].source).toBeUndefined();
    expect(job.chunks.map((chunk) => chunk.length)).toEqual([262144, 5]);
    expect(Buffer.from(job.chunks.join(''), 'latin1').equals(bytes)).toBe(true);
    expect(job.cleaned()).toBe(true);
});

test('cancellation interrupts native work and a late completion never reads the output', async () => {
    let started = () => {};
    const ready = new Promise<void>((resolve) => { started = resolve; });
    let finish = () => {};
    const job = fixture(() => new Promise((resolve) => {
        finish = () => resolve({ path, size: 1 });
        started();
    }));
    const result = job.run();
    await ready;
    job.controller.abort();
    finish();
    await expect(result).rejects.toBeInstanceOf(DOMException);
    expect(job.cleaned()).toBe(true);
});

test('oversize output and nonlocal paths fail before reading any data', async () => {
    for (const invalid of [{ path, size: target.bytes + 1 }, { path: `https://example.org${path}`, size: 1 }]) {
        const job = fixture(async () => invalid);
        await expect(job.run()).rejects.toThrow();
        expect(job.cleaned()).toBe(true);
    }
});
