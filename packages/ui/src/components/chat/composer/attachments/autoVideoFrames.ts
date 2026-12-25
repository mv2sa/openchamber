import type { AttachedFile } from '@/stores/types/sessionTypes';
import { localVideoFile, useInputStore } from '@/sync/input-store';
import { videoOwner } from '@/sync/video-frames';
import { probeVideoMetadata } from '@/lib/video/metadata';
import { extractFrames, sampleTimes, UnpaintedVideoFrame } from '@/lib/video/keyframes';

type Preparation = { finished: Promise<boolean>; cancel: () => void };
const jobs = new WeakMap<AttachedFile, Preparation>();
const missedDraws = new WeakSet<File>();
export const missedVideoDraw = (file: File) => missedDraws.has(file);
let decoder = Promise.resolve();

export const autoFrameSource = (clip: AttachedFile, inputs?: readonly string[]) =>
    inputs?.includes('image') && !inputs.includes('video') ? localVideoFile(clip) : undefined;

export const pendingFrames = (clip: AttachedFile) => jobs.get(clip)?.finished;

export function prepareAutoFrames(clip: AttachedFile, source: File, draftKey: string | null): Preparation {
    const pending = jobs.get(clip);
    if (pending) return pending;
    const controller = new AbortController();
    const { signal } = controller;
    const selected = () => {
        const state = useInputStore.getState();
        const files = draftKey && state.attachmentDraftKey !== draftKey ? state.attachmentDrafts.get(draftKey) : state.attachedFiles;
        return files?.find(file => videoOwner(file) === videoOwner(clip));
    };
    const run = async () => {
        let src: string | undefined;
        try {
            if (signal.aborted) return false;
            const current = selected();
            if (current !== clip) return Boolean(current?.videoFrames);
            const { duration, fps } = await probeVideoMetadata(source);
            if (signal.aborted) return false;
            const times = sampleTimes(duration ?? 0, 'auto', [], fps);
            if (!times.length) throw new Error('Video duration unavailable');
            src = URL.createObjectURL(source);
            const frames = await extractFrames(src, times, signal);
            if (signal.aborted) return false;
            useInputStore.getState().setVideoFrames(clip, { count: 'auto', frames }, draftKey);
            return Boolean(selected()?.videoFrames);
        } catch (error) {
            if (!signal.aborted && selected() === clip) {
                if (error instanceof UnpaintedVideoFrame) missedDraws.add(source);
                else missedDraws.delete(source);
                useInputStore.getState().setVideoFrames(clip, 'failed', draftKey);
            }
            return false;
        } finally {
            if (src) URL.revokeObjectURL(src);
            if (jobs.get(clip) === job) jobs.delete(clip);
        }
    };
    const finished = decoder.then(run);
    decoder = finished.then(() => {}, () => {});
    const job: Preparation = { finished, cancel: () => {
        if (jobs.get(clip) === job) jobs.delete(clip);
        controller.abort();
    } };
    jobs.set(clip, job);
    return job;
}
