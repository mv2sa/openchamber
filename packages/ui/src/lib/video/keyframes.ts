import { afterDelay } from '@/lib/timing/afterDelay';

export const FRAME_LIMIT = 16;
const FRAME_GAP_MS = 100;
export type FrameCount = 'auto' | 'pins' | number;
export type Frame = { ms: number; requestedMs?: number; pinned: boolean; url: string; inlineImage?: Blob };
export type FrameSelection = { count: FrameCount; frames: Frame[] };

export function frameTime(ms: number) {
    const seconds = Math.floor(ms / 1000);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
}

export function frameTarget(count: FrameCount, duration: number, pins: number) {
    if (count === 'pins') return pins;
    const target = count === 'auto' ? Math.max(6, Math.min(12, Math.ceil(duration / 5))) : Math.max(1, Math.round(count));
    return Math.min(FRAME_LIMIT, Math.max(target, pins));
}

export function pinnedFrameAt(frames: Frame[], ms: number): Frame | undefined {
    let closest: Frame | undefined;
    let distance = FRAME_GAP_MS;
    for (const frame of frames) {
        const gap = Math.min(Math.abs(frame.ms - ms), Math.abs((frame.requestedMs ?? frame.ms) - ms));
        if (frame.pinned && gap < distance) {
            closest = frame;
            distance = gap;
        }
    }
    return closest;
}

export function pinFrame(frames: Frame[], pin: Frame, target = FRAME_LIMIT): Frame[] {
    const rest = frames.filter(frame => Math.abs(frame.ms - pin.ms) >= FRAME_GAP_MS);
    if (rest.length >= target) {
        const samples = rest.filter(frame => !frame.pinned);
        if (samples.length) {
            const nearest = samples.reduce((a, b) => Math.abs(a.ms - pin.ms) < Math.abs(b.ms - pin.ms) ? a : b);
            rest.splice(rest.indexOf(nearest), 1);
        } else if (rest.length >= FRAME_LIMIT) return frames;
    }
    return [...rest, pin].sort((a, b) => a.ms - b.ms);
}

export function sampleTimes(duration: number, count: FrameCount, pins: Frame[], fps?: number) {
    if (!Number.isFinite(duration) || duration <= 0) return [];
    const last = Math.max(0, Math.floor(1000 * duration - (fps ? 500 / fps : 1)));
    const target = Math.min(frameTarget(count, duration, pins.length), Math.floor(last / FRAME_GAP_MS) + 1,
        fps ? Math.max(1, Math.round(fps * duration)) : FRAME_LIMIT);
    const grid = Array.from({ length: target }, (_, i) => Math.round(last * (target === 1 ? 0.5 : i / (target - 1))));
    for (const pin of pins) {
        if (!grid.length) break;
        const nearest = grid.reduce((a, b) => Math.abs(a - pin.ms) < Math.abs(b - pin.ms) ? a : b);
        grid.splice(grid.indexOf(nearest), 1);
    }
    const times = grid.filter(ms => pins.every(pin => Math.abs(pin.ms - ms) >= FRAME_GAP_MS));
    while (times.length + pins.length < target) {
        const sorted = [...times, ...pins.map(pin => pin.ms)].sort((a, b) => a - b);
        const gaps = [-FRAME_GAP_MS, ...sorted, last + FRAME_GAP_MS];
        let best = 0;
        for (let i = 1; i < gaps.length - 1; i++) {
            if (gaps[i + 1] - gaps[i] > gaps[best + 1] - gaps[best]) best = i;
        }
        if (gaps[best + 1] - gaps[best] < 2 * FRAME_GAP_MS) break;
        times.push(Math.round((gaps[best] + gaps[best + 1]) / 2));
    }
    return times.sort((a, b) => a - b);
}

export class UnpaintedVideoFrame extends Error {}

export function captureFrame(video: HTMLVideoElement, ms: number, pinned: boolean): Frame {
    if (video.seeking || video.readyState < 2 || !video.videoWidth || !video.videoHeight) throw new Error('No decoded frame');
    const scale = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Canvas unavailable');
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const x = Math.floor(canvas.width / 2);
    const y = Math.floor(canvas.height / 2);
    if (context.getImageData(x, y, 1, 1).data[3] === 0) {
        if (!video.mediaKeys && context.fillRect) {
            context.fillStyle = 'rgb(37, 89, 151)';
            context.fillRect(x, y, 1, 1);
            const [r, g, b, a] = context.getImageData(x, y, 1, 1).data;
            if (r === 37 && g === 89 && b === 151 && a === 255) throw new UnpaintedVideoFrame('Video frame was not painted');
        }
        throw new Error('Video frame was not painted');
    }
    const url = canvas.toDataURL('image/jpeg', 0.85);
    if (!url.startsWith('data:image/jpeg;base64,')) throw new Error('JPEG encoding unavailable');
    return { ms, pinned, url };
}

export function extractFrames(src: string, times: number[], signal: AbortSignal): Promise<Frame[]> {
    if (!times.length) return Promise.resolve([]);
    return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const video = document.createElement('video');
        const frames: Frame[] = [];
        let cancelRetry: (() => void) | undefined;
        const finish = (error?: Error) => {
            cancelRetry?.();
            cancelTimeout();
            signal.removeEventListener('abort', fail);
            video.onloadedmetadata = video.onseeked = video.onerror = video.onencrypted = null;
            video.removeAttribute('src');
            video.load();
            if (error) reject(error);
            else resolve(frames);
        };
        const fail = () => finish(new Error('Frame extraction interrupted'));
        const cancelTimeout = afterDelay(20000, fail);
        const seek = () => {
            try {
                if (frames.length >= Math.min(times.length, FRAME_LIMIT)) finish();
                else video.currentTime = times[frames.length] / 1000;
            } catch (error) { finish(error instanceof Error ? error : new Error('Video seek failed')); }
        };
        signal.addEventListener('abort', fail, { once: true });
        video.muted = video.playsInline = true;
        video.preload = 'auto';
        video.crossOrigin = 'anonymous';
        video.onloadedmetadata = seek;
        const capture = (attempt: number) => {
            try {
                frames.push(captureFrame(video, times[frames.length], false));
                seek();
            } catch (error) {
                if (attempt >= 2 || error instanceof DOMException) return finish(error instanceof Error ? error : new Error('Frame capture failed'));
                let waiting = true;
                const retry = () => {
                    if (!waiting) return;
                    cancelRetry?.();
                    cancelRetry = undefined;
                    capture(attempt + 1);
                };
                const callback = video.requestVideoFrameCallback?.(retry);
                const clear = afterDelay(100 * (attempt + 1), retry);
                cancelRetry = () => {
                    waiting = false;
                    clear();
                    if (callback !== undefined) video.cancelVideoFrameCallback(callback);
                };
            }
        };
        video.onseeked = () => capture(0);
        video.onerror = fail;
        video.onencrypted = fail;
        video.src = src;
    });
}
