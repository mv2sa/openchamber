import { generateUuid } from '@/lib/uuid';
import { attachmentByteSize, pathNoteText } from '@/sync/attachment-files';
import { FRAME_LIMIT, frameTime, type Frame } from './keyframes';

export function frameParts(note: string, selected: Frame[]) {
    const frames = selected.slice(0, FRAME_LIMIT);
    const id = generateUuid();
    const stamps = frames.map(frame => `${frameTime(frame.ms)}${frame.pinned ? ' (user-selected)' : ''}`);
    return {
        text: `${note.trimEnd()}\nVideo frames ${id} in order: ${stamps.join(', ')}\n`,
        images: frames.map(({ ms, pinned, url }) => ({
            filename: `frame-${id}-${ms}${pinned ? '-pin' : ''}.jpg`,
            url,
            mime: 'image/jpeg',
            size: attachmentByteSize(url),
        })),
    };
}

type DisplayFile = { filename?: string; url?: string; mime?: string; inlineImage?: Blob };

export function groupedFrames<T extends DisplayFile>(files: T[]) {
    const owners = new Map<string, T>();
    const groups = new Map<T, Array<Frame & { file: T }>>();
    const grouped = new Set<T>();
    for (const file of files) {
        if (!file.mime?.startsWith('text/plain') || !file.url) continue;
        const id = pathNoteText(file.url)?.match(/\nVideo frames ([a-f0-9-]{36}) in order: [^\n]+\n$/)?.[1];
        if (id) owners.set(id, file);
    }
    if (owners.size) {
        for (const file of files) {
            if (file.mime !== 'image/jpeg' || !file.url) continue;
            const match = file.filename?.match(/^frame-([a-f0-9-]{36})-(\d{1,12})(-pin)?\.jpg$/);
            if (!match) continue;
            const owner = owners.get(match[1]);
            if (!owner) continue;
            const frames = groups.get(owner) ?? [];
            if (frames.length >= FRAME_LIMIT) continue;
            frames.push({ file, ms: Number(match[2]), pinned: Boolean(match[3]), url: file.url, inlineImage: file.inlineImage });
            groups.set(owner, frames);
            grouped.add(file);
        }
        for (const frames of groups.values()) frames.sort((a, b) => a.ms - b.ms);
    }
    return { groups, grouped };
}
