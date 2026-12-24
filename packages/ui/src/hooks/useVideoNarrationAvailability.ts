import { useEffect, useState } from 'react';
import { probeVideoMetadata } from '@/lib/video/metadata';
import { narrationTooLong } from '@/lib/video/narrationLimit';

export function useVideoNarrationAvailability(file: File) {
    const [audio, setAudio] = useState<{ file: File; tooLong: boolean }>();
    useEffect(() => {
        let current = true;
        void probeVideoMetadata(file).then(async (metadata) => {
            if (!current || !metadata.hasAudio) return;
            const tooLong = await narrationTooLong(file, metadata.duration).catch(() => true);
            if (current) setAudio({ file, tooLong });
        });
        return () => { current = false; };
    }, [file]);
    return audio?.file === file ? audio : undefined;
}
