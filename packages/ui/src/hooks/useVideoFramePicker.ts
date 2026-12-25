import React from 'react';
import { extractFrames, pinnedFrameAt, sampleTimes, type FrameCount, type FrameSelection } from '@/lib/video/keyframes';
import { probeVideoMetadata } from '@/lib/video/metadata';
import { frameStage, stagedFrames } from '@/sync/staged-video';

type StepSequence = {
    origin: number;
    frames: number;
    halfSeconds: number;
    fps?: number;
    duration: number;
    source: string;
    target: number;
    readback: number;
    awaitingSeek: boolean;
};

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
    const pinRequest = React.useRef<AbortController | null>(null);
    const steps = React.useRef<StepSequence | null>(null);
    const [pinning, setPinning] = React.useState(false);
    React.useEffect(() => () => pinRequest.current?.abort(), [clip.file]);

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
        const resetSteps = () => { steps.current = null; };
        const reset = () => {
            previous = undefined;
            if (!steps.current?.awaitingSeek || video.currentTime !== steps.current.readback) resetSteps();
        };
        const finishSeek = () => {
            if (steps.current?.awaitingSeek && video.currentTime === steps.current.readback) steps.current.awaitingSeek = false;
            else resetSteps();
        };
        video.addEventListener('play', resetSteps);
        video.addEventListener('emptied', resetSteps);
        video.addEventListener('seeking', reset);
        video.addEventListener('seeked', finishSeek);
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
            resetSteps();
            if (callback !== undefined) video.cancelVideoFrameCallback(callback);
            video.removeEventListener('play', resetSteps);
            video.removeEventListener('emptied', resetSteps);
            video.removeEventListener('seeking', reset);
            video.removeEventListener('seeked', finishSeek);
            events.forEach(event => video.removeEventListener(event, update));
        };
    }, [player, clip.id, clip.file]);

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
                const samples = !times.length ? [] : frameStage(clip)
                    ? (await stagedFrames(clip, times, controller.signal)).filter(sample => !kept.some(pin => pin.ms === sample.ms))
                    : await extractFrames(video.currentSrc, times, controller.signal);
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
    }, [pending, duration, selection, player, fps, clip]);

    const currentSteps = (video: HTMLVideoElement) => {
        const last = steps.current;
        return last && video.paused && video.currentTime === last.readback && video.currentSrc === last.source
            && video.duration === last.duration && fps === last.fps ? last : null;
    };
    const step = (unit: 'frame' | 'halfSecond', direction: 1 | -1) => {
        const video = player.current;
        if (!video || !Number.isFinite(video.duration) || (unit === 'frame' && !fps)) return;
        const staged = Boolean(frameStage(clip));
        const last = staged ? currentSteps(video) : null;
        const origin = last?.origin ?? video.currentTime;
        const frames = (last?.frames ?? 0) + (unit === 'frame' ? direction : 0);
        const halfSeconds = (last?.halfSeconds ?? 0) + (unit === 'halfSecond' ? direction : 0);
        const base = origin + halfSeconds / 2;
        const target = frames && fps ? staged ? (base * fps + frames) / fps : base + frames / fps : base;
        const end = Math.max(0, video.duration - 0.001);
        const clamped = Math.max(0, Math.min(end, target));
        video.pause();
        video.currentTime = staged ? Math.ceil(clamped * 1e6) / 1e6 : clamped;
        steps.current = staged && target > 0 && target < end ? {
            origin, frames, halfSeconds, fps, duration: video.duration, source: video.currentSrc,
            target, readback: video.currentTime, awaitingSeek: true,
        } : null;
    };
    const pinTime = (video: HTMLVideoElement) => (currentSteps(video)?.target ?? video.currentTime) * 1000;
    const choose = (next: FrameCount | null) => {
        pinRequest.current?.abort();
        pinRequest.current = null;
        setPinning(false);
        setFailed(false);
        setPending(next);
    };
    const pinOnServer = async (ms: number, apply: (pin: FrameSelection['frames'][number]) => void) => {
        if (pinRequest.current) return;
        const controller = new AbortController();
        pinRequest.current = controller;
        setPinning(true);
        try {
            const [pin] = await stagedFrames(clip, [ms], controller.signal, true);
            if (!controller.signal.aborted) apply(pin);
        } catch {
            if (!controller.signal.aborted) setFailed(true);
        } finally {
            if (!controller.signal.aborted) {
                pinRequest.current = null;
                setPinning(false);
            }
        }
    };
    return { time, setTime, duration, ready, fps, step, pinTime, pending, pinning, pinOnServer, failed, setFailed, choose, selection, setSelection };
}
