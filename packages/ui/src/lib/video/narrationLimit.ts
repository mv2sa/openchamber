import type { Input, InputAudioTrack } from 'mediabunny';

export const MAX_NARRATION_MINUTES = 15;
const MAX_NARRATION_SECONDS = MAX_NARRATION_MINUTES * 60;
export const NARRATION_SAMPLE_RATE = 16_000;
export const MAX_NARRATION_SAMPLES = MAX_NARRATION_SECONDS * NARRATION_SAMPLE_RATE;

export function narrationFrameCount(previous: number, incoming: number, padding: number): number {
    if (previous + incoming > MAX_NARRATION_SAMPLES + padding) throw new Error('Narration too long');
    return Math.min(incoming, Math.max(0, MAX_NARRATION_SAMPLES - previous));
}

export function opusPaddingSamples(videoEnd: number, delay: number, duration: number | null): number {
    if (!duration || duration < videoEnd || videoEnd > MAX_NARRATION_SECONDS || delay <= 0 || delay >= 0.02) return 0;
    const excessMicroseconds = Math.round((duration - videoEnd - delay) * 1_000_000);
    return excessMicroseconds <= 1000 ? Math.ceil(0.02 * NARRATION_SAMPLE_RATE) : 0;
}

export async function narrationPadding(input: Input, audio: InputAudioTrack): Promise<number> {
    const video = await input.getPrimaryVideoTrack();
    if (!video) return 0;
    const end = await video.computeDuration();
    if (end > MAX_NARRATION_SECONDS) return 0;
    const codec = await audio.getCodec();
    if (codec === 'opus') {
        const delay = -await audio.getFirstTimestamp();
        const duration = await audio.getDurationFromMetadata();
        return opusPaddingSamples(end, delay, duration);
    }
    if (codec === 'aac' && await audio.computeDuration() <= MAX_NARRATION_SECONDS) {
        const rate = await audio.getSampleRate();
        return rate >= 8000 ? Math.ceil(1024 * NARRATION_SAMPLE_RATE / rate) : 0;
    }
    return 0;
}

export async function narrationTooLong(file: File, duration?: number): Promise<boolean> {
    if (!duration || duration <= MAX_NARRATION_SECONDS) return false;
    if (duration > MAX_NARRATION_SECONDS + 0.021) return true;
    const { Input, BlobSource, WEBM, MATROSKA, MP4, QTFF } = await import('mediabunny');
    const input = new Input({ source: new BlobSource(file), formats: [WEBM, MATROSKA, MP4, QTFF] });
    try {
        const audio = await input.getPrimaryAudioTrack();
        return !audio || !await narrationPadding(input, audio);
    } finally {
        input.dispose();
    }
}
