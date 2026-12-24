import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { captureFrame, extractFrames } from './keyframes';

const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
let browser: Window;
let misses: number;
let draws: number[];
let encoded: number;
let decoder: HTMLVideoElement;

beforeEach(() => {
    browser = new Window();
    Object.assign(globalThis, { document: browser.document });
    misses = 0;
    draws = [];
    encoded = 0;
    const create = document.createElement.bind(document);
    decoder = create('video');
    let seconds = 0;
    Object.defineProperties(decoder, {
        videoWidth: { value: 360 }, videoHeight: { value: 640 }, readyState: { value: 4 },
        src: { set: () => queueMicrotask(() => decoder.onloadedmetadata?.(new Event('loadedmetadata'))) },
        currentTime: { get: () => seconds, set: (time: number) => {
            seconds = time;
            queueMicrotask(() => decoder.onseeked?.(new Event('seeked')));
        } },
        requestVideoFrameCallback: { value: (run: () => void) => { queueMicrotask(run); return 1; } },
        cancelVideoFrameCallback: { value: () => {} },
    });
    Object.defineProperty(document, 'createElement', { configurable: true, value: (tag: string) => {
        if (tag === 'video') return decoder;
        if (tag !== 'canvas') return create(tag);
        let alpha = 0;
        return {
            getContext: () => ({
                drawImage: () => {
                    draws.push(seconds);
                    if (draws.length > misses) alpha = 255;
                },
                getImageData: () => ({ data: [0, 0, 0, alpha] }),
            }),
            toDataURL: () => { encoded++; return 'data:image/jpeg;base64,AA=='; },
        };
    } });
});

afterEach(() => {
    browser.close();
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else Reflect.deleteProperty(globalThis, 'document');
});

test('a silent draw retries the same timestamp and keeps genuine opaque black samples and pins', async () => {
    misses = 1;
    const frames = await extractFrames('blob:clip', [0, 11113], new AbortController().signal);
    expect(draws).toEqual([0, 0, 11.113]);
    expect(frames.map(frame => frame.ms)).toEqual([0, 11113]);
    expect(encoded).toBe(2);
    expect(captureFrame(decoder, 11113, true).pinned).toBe(true);
});

test('a permanently transparent decoder fails the batch without encoding blank JPEGs', async () => {
    misses = Infinity;
    await expect(extractFrames('blob:clip', [22225, 33338], new AbortController().signal)).rejects.toThrow('not painted');
    expect(draws).toEqual([22.225, 22.225, 22.225]);
    expect(() => captureFrame(decoder, 22225, true)).toThrow('not painted');
    expect(encoded).toBe(0);
});
