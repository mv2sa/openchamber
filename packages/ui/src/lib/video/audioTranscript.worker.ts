import { MAX_NARRATION_SAMPLES, NARRATION_SAMPLE_RATE as sampleRate, narrationFrameCount, narrationPadding } from './narrationLimit';

async function extract(file: File) {
    const { Input, BlobSource, MP4, QTFF, WEBM, MATROSKA, Conversion, Output, NullTarget, WavOutputFormat } = await import('mediabunny');
    const input = new Input({ source: new BlobSource(file), formats: [MP4, QTFF, WEBM, MATROSKA] });
    try {
        const track = await input.getPrimaryAudioTrack();
        if (!track || !await track.canDecode()) throw new Error('No decodable audio');
        const chunks: ArrayBuffer[] = [];
        let pcm = new Int16Array(sampleRate);
        let length = 0;
        let frames = 0;
        let audible = false;
        let padding: number | undefined;
        function flush() {
            chunks.push(length === pcm.length ? pcm.buffer : pcm.slice(0, length).buffer);
            pcm = new Int16Array(sampleRate);
            length = 0;
        }
        const conversion = await Conversion.init({
            input, tracks: 'primary', copy: false, tags: {}, showWarnings: false,
            output: new Output({ format: new WavOutputFormat(), target: new NullTarget() }),
            video: { discard: true },
            audio: {
                codec: 'pcm-s16', numberOfChannels: 1, sampleRate,
                async process(sample) {
                    if (frames + sample.numberOfFrames > MAX_NARRATION_SAMPLES) {
                        padding ??= await narrationPadding(input, track);
                    }
                    const count = narrationFrameCount(frames, sample.numberOfFrames, padding ?? 0);
                    frames += sample.numberOfFrames;
                    let frameOffset = 0;
                    while (frameOffset < count) {
                        const frameCount = Math.min(pcm.length - length, count - frameOffset);
                        const part = pcm.subarray(length, length + frameCount);
                        sample.copyTo(part, { planeIndex: 0, format: 's16', frameOffset, frameCount });
                        audible ||= part.some((value) => Math.abs(value) > 1);
                        length += frameCount;
                        frameOffset += frameCount;
                        if (length === pcm.length) flush();
                    }
                    return sample;
                },
            },
        });
        if (!conversion.isValid) throw new Error('Unsupported audio');
        await conversion.execute();
        if (length) flush();
        return audible ? chunks : [];
    } finally {
        input.dispose();
    }
}

self.onmessage = (event: MessageEvent<File>) => {
    void extract(event.data).then((chunks) => self.postMessage(chunks, { transfer: chunks }), () => self.postMessage(null));
};
