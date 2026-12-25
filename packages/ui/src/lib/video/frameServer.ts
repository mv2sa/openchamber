import { z } from 'zod';
import { isDesktopShell, isVSCodeRuntime, isWebRuntime } from '@/lib/desktop';
import { isRelayModeActive } from '@/lib/relay/runtime-tunnel';
import { isRuntimeRelayPending } from '@/lib/runtime-auth';
import { runtimeFetch, type RuntimeFetchOptions } from '@/lib/runtime-fetch';
import { captureRuntimeInstance, getRuntimeApiBaseUrl, isBundledAppPage, isSshForwardedRuntime } from '@/lib/runtime-switch';
import { FRAME_LIMIT } from './keyframes';

const id = z.uuid();
const millis = z.number().int().nonnegative().safe();
const capability = z.object({ available: z.literal(true), runtimeId: id, ttlMs: z.literal(1800000) });
const batch = z.object({
    stageId: id, expiresAt: millis, durationMs: millis.positive(),
    frames: z.array(z.object({
        ms: millis, requestedMs: z.number().min(0).max(86400000),
        url: z.string().max(4 * 1024 * 1024).regex(/^data:image\/jpeg;base64,\/9j\/[a-zA-Z0-9+/]*={0,2}$/),
    })).min(1).max(FRAME_LIMIT),
});
const saved = z.object({ path: z.string().regex(/^\/[^\r\n\0]+$/) });

export type FrameServer = { runtimeId: string; host: string; current: () => boolean };
export type FrameScope = { draftId: string; clipId: string; directory: string; sessionId: string | null };
export type FrameRef = FrameScope & { stageId: string };
export class FrameServerError extends Error {
    constructor(readonly status: number) { super('Frame request failed'); }
}

function directHost() {
    if (!isWebRuntime() || isDesktopShell() || isVSCodeRuntime() || isRelayModeActive() || isRuntimeRelayPending() || isSshForwardedRuntime()) return null;
    try {
        const url = new URL(getRuntimeApiBaseUrl() || window.location.href, window.location.href);
        if (!['http:', 'https:'].includes(url.protocol) || (!isBundledAppPage() && url.origin !== window.location.origin)) return null;
        return url.host;
    } catch { return null; }
}

async function request<T>(action: string, schema: z.ZodType<T>, current: () => boolean, init: RuntimeFetchOptions): Promise<T> {
    if (!current()) throw new DOMException('Server changed', 'AbortError');
    const response = await runtimeFetch(`/api/video-frames/${action}`, {
        ...init, cache: 'no-store', redirect: 'error', isCurrentVisit: current,
    });
    if (!response.ok) throw new FrameServerError(response.status);
    const result: unknown = await response.json();
    if (!current()) throw new DOMException('Server changed', 'AbortError');
    return schema.parse(result);
}

export async function availableFrameServer(signal: AbortSignal): Promise<FrameServer | null> {
    const host = directHost();
    if (!host) return null;
    const visit = captureRuntimeInstance();
    const endpoint = getRuntimeApiBaseUrl();
    const current = () => visit() && getRuntimeApiBaseUrl() === endpoint && directHost() === host;
    try {
        const { runtimeId } = await request('capability', capability, current, { signal });
        return { runtimeId, host, current };
    } catch { return null; }
}

export async function uploadForFrames(server: FrameServer, scope: FrameScope, file: File, filename: string,
    signal: AbortSignal, onUploadProgress: (loaded: number) => void) {
    const metadata = { ...scope, runtimeId: server.runtimeId, filename, size: file.size };
    return request('stage', batch, server.current, {
        method: 'POST', body: file, signal, onUploadProgress,
        headers: { 'Content-Type': 'application/octet-stream', 'X-OpenChamber-Video': encodeURIComponent(JSON.stringify(metadata)) },
    });
}

function post<T>(server: FrameServer, action: string, schema: z.ZodType<T>, data: FrameRef, signal?: AbortSignal) {
    return request(action, schema, server.current, {
        method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...data, runtimeId: server.runtimeId }),
    });
}

export async function extractFromStage(server: FrameServer, ref: FrameRef, timesMs: number[], signal: AbortSignal) {
    const payload = { ...ref, timesMs };
    const result = await post(server, 'extract', batch, payload, signal);
    if (result.stageId !== ref.stageId || result.frames.length !== timesMs.length
        || result.frames.some((frame, index) => frame.requestedMs !== timesMs[index])) throw new Error('Unexpected frame selection');
    return result.frames;
}

export async function commitFrameStage(server: FrameServer, ref: FrameRef, confirmedSessionId: string, signal?: AbortSignal) {
    const payload = { ...ref, confirmedSessionId };
    return (await post(server, 'commit', saved, payload, signal)).path;
}

export const releaseFrameStage = (server: FrameServer, ref: FrameRef) =>
    post(server, 'release', z.object({ ok: z.literal(true) }), ref).catch(() => undefined);
