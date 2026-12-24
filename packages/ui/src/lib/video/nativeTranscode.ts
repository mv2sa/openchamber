import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { JsonValue } from '@openchamber/sdk';
import { z } from 'zod';
import { getClientPlatform } from '@/lib/platform';
import { fetchBypassingRuntimeBridge } from '@/lib/runtime-fetch';
import type { NativeTranscode } from './downscale';
import { DownscaleError } from './downscalePolicy';

export const stagedVideoSchema = z.object({
    path: z.string().regex(/^\/(?:[\w.-]+\/)+[\da-f-]{36}\.(?:mov|mp4)$/i)
        .refine((path) => !path.split('/').some((part) => part === '.' || part === '..')),
    size: z.number().int().positive().max(1024 ** 3),
});
export type StagedVideo = z.infer<typeof stagedVideoSchema> & { name: string; type: string };

export function isStagedVideo(file: File | StagedVideo): file is StagedVideo {
    return 'path' in file && !('arrayBuffer' in file);
}

interface VideoPlugin {
    begin(request: { id: string; source?: string; size: number }): Promise<void>;
    append(request: { id: string; chunk: string }): Promise<void>;
    compress(request: { id: string; targetBytes: number }): Promise<JsonValue>;
    release(request: { id: string }): Promise<void>;
    addListener(event: 'progress', listener: (value: JsonValue) => void): Promise<PluginListenerHandle>;
}

const plugin = registerPlugin<VideoPlugin>('VideoTranscode');
const progressSchema = z.object({ id: z.string(), fraction: z.number().min(0).max(1), retry: z.boolean() });
const errorSchema = z.object({ error: z.enum(['unsupported', 'decode', 'tooLong', 'tooLarge', 'failed']) });

export function nativeEncoder(): NativeTranscode | undefined {
    const platform = getClientPlatform();
    return (platform === 'ios' || platform === 'android') && Capacitor.isPluginAvailable('VideoTranscode')
        ? transcodeWithPlugin(plugin) : undefined;
}

export async function readStagedVideo(video: StagedVideo, limit: number, signal?: AbortSignal): Promise<File> {
    if (video.size > limit) throw new DownscaleError('tooLarge');
    const url = new URL(Capacitor.convertFileSrc(video.path));
    if (url.protocol !== window.location.protocol || url.host !== window.location.host
        || url.pathname !== `/_capacitor_file_${video.path}`) throw new DownscaleError('failed');
    const parts: Blob[] = [];
    const step = getClientPlatform() === 'ios' ? 2 * 1024 * 1024 : video.size;
    for (let start = 0; start < video.size; start += step) {
        const end = Math.min(start + step, video.size);
        const headers = step < video.size ? { Range: `bytes=${start}-${end - 1}` } : undefined;
        const response = await fetchBypassingRuntimeBridge(url, { headers, signal, redirect: 'error', cache: 'no-store', credentials: 'omit' });
        if (!response.ok || (headers && response.status !== 206)) throw new DownscaleError('failed');
        const part = await response.blob();
        if (part.size !== end - start) throw new DownscaleError('failed');
        parts.push(part);
    }
    return new File(parts, video.name, { type: video.type });
}

async function copyPick(file: File, id: string, bridge: VideoPlugin, signal: AbortSignal) {
    for (let start = 0; start < file.size; start += 256 * 1024) {
        const bytes = new Uint8Array(await file.slice(start, start + 256 * 1024).arrayBuffer());
        signal.throwIfAborted();
        let chunk = '';
        for (let i = 0; i < bytes.length; i += 8192) chunk += String.fromCharCode(...bytes.subarray(i, i + 8192));
        await bridge.append({ id, chunk });
        signal.throwIfAborted();
    }
}

export function transcodeWithPlugin(bridge: VideoPlugin): NativeTranscode {
    return async ({ file, signal, target, onProgress }) => {
        const id = crypto.randomUUID();
        let releasing: Promise<void> | undefined;
        const release = () => releasing ??= bridge.release({ id }).catch(() => undefined);
        const listener = await bridge.addListener('progress', (event) => {
            const parsed = progressSchema.safeParse(event);
            if (!parsed.success || parsed.data.id !== id || signal.aborted) return;
            onProgress({ phase: parsed.data.retry ? 'retry' : 'encoding', fraction: parsed.data.fraction, bytes: 0 });
        });
        try {
            signal.throwIfAborted();
            const source = isStagedVideo(file) ? file.path.split('/').pop() : undefined;
            await bridge.begin({ id, source, size: file.size });
            signal.throwIfAborted();
            signal.addEventListener('abort', release, { once: true });
            globalThis.window?.addEventListener('pagehide', release, { once: true });
            if (!isStagedVideo(file)) await copyPick(file, id, bridge, signal);
            const result = await bridge.compress({ id, targetBytes: target.bytes });
            signal.throwIfAborted();
            const failure = errorSchema.safeParse(result);
            if (failure.success) throw new DownscaleError(failure.data.error);
            const output = stagedVideoSchema.parse(result);
            return await readStagedVideo({
                ...output, type: 'video/mp4', name: `${file.name.replace(/\.[^.]+$/, '')}-compressed.mp4`,
            }, target.bytes, signal);
        } finally {
            signal.removeEventListener('abort', release);
            globalThis.window?.removeEventListener('pagehide', release);
            await Promise.all([listener.remove().catch(() => undefined), release()]);
        }
    };
}
