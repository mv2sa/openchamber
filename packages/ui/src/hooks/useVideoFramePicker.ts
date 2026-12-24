import React from 'react';
import { extractFrames, pinnedFrameAt, sampleTimes, type FrameCount, type FrameSelection } from '@/lib/video/keyframes';
import { probeVideoMetadata } from '@/lib/video/metadata';

export function useVideoFramePicker(
    player: React.RefObject<HTMLVideoElement | null>,
    clip: { id: string; file: File },
    initial?: FrameSelection,
) {
    const [selection, setSelection] = React.useState(initial);
    const [time, setTime] = React.useState(0);
    const [duration, setDuration] = React.useState(0);
    const [ready, setReady] = React.useState(false);
    const [fps, setFps] = React.useState<number>();
    const [pending, setPending] = React.useState<FrameCount | null>(null);
    const [failed, setFailed] = React.useState(false);

    React.useEffect(() => {
        const video = player.current;
        if (!video) return;
        let disposed = false;
        if (clip.file.type.startsWith('video/')) {
            void probeVideoMetadata(clip.file).then(metadata => { if (!disposed && metadata.fps) setFps(metadata.fps); });
        }
        let previous: VideoFrameCallbackMetadata | undefined;
        let callback: number | undefined;
        let remaining = 12;
        const measure = (_now: number, current: VideoFrameCallbackMetadata) => {
            const interval = previous && current.presentedFrames === previous.presentedFrames + 1
                ? current.mediaTime - previous.mediaTime : 0;
            if (interval >= 1 / 240 && interval <= 1) {
                setFps(rate => rate ?? 1 / interval);
                return;
            }
            previous = current;
            if (--remaining > 0) callback = video.requestVideoFrameCallback(measure);
        };
        const reset = () => { previous = undefined; };
        video.addEventListener('seeking', reset);
        callback = video.requestVideoFrameCallback?.(measure);
        const update = () => {
            setTime(Math.round(video.currentTime * 1000));
            setDuration(Number.isFinite(video.duration) ? video.duration : 0);
            setReady(!video.seeking && video.readyState >= 2);
        };
        const events = ['loadedmetadata', 'loadeddata', 'timeupdate', 'seeking', 'seeked', 'pause', 'error'];
        events.forEach(event => video.addEventListener(event, update));
        update();
        return () => {
            disposed = true;
            if (callback !== undefined) video.cancelVideoFrameCallback(callback);
            video.removeEventListener('seeking', reset);
            events.forEach(event => video.removeEventListener(event, update));
        };
    }, [player, clip.file]);

    React.useEffect(() => {
        const video = player.current;
        const frames = selection?.frames;
        if (!video?.requestVideoFrameCallback || !frames?.some(frame => frame.pinned)) return;
        let previous = pinnedFrameAt(frames, Math.round(video.currentTime * 1000));
        const trackPin = () => {
            const ms = Math.round(video.currentTime * 1000);
            const current = pinnedFrameAt(frames, ms);
            if (current !== previous) setTime(ms);
            previous = current;
            callback = video.requestVideoFrameCallback(trackPin);
        };
        let callback = video.requestVideoFrameCallback(trackPin);
        return () => video.cancelVideoFrameCallback(callback);
    }, [player, selection]);

    React.useEffect(() => {
        const video = player.current;
        if (pending === null || !duration || !video?.currentSrc) return;
        const controller = new AbortController();
        const kept = selection?.frames.filter(frame => frame.pinned) ?? [];
        const times = sampleTimes(duration, pending, kept, fps);
        const run = async () => {
            try {
                const samples = await extractFrames(video.currentSrc, times, controller.signal);
                if (!controller.signal.aborted) {
                    setSelection({ count: pending, frames: [...kept, ...samples].sort((a, b) => a.ms - b.ms) });
                }
            } catch {
                if (!controller.signal.aborted) setFailed(true);
            } finally {
                if (!controller.signal.aborted) setPending(null);
            }
        };
        void run();
        return () => controller.abort();
    }, [pending, duration, selection, player, fps]);

    const choose = (next: FrameCount | null) => {
        setFailed(false);
        setPending(next);
    };
    return { time, setTime, duration, ready, fps, pending, failed, setFailed, choose, selection, setSelection };
}
