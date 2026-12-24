import { expect, test } from 'bun:test';
import { frameTarget, frameTime, pinFrame, pinnedFrameAt, sampleTimes, type Frame } from './keyframes';

const pin = (ms: number): Frame => ({ ms, url: `pin:${ms}`, pinned: true });

test('the nearest pin owns the playhead within the same 100 ms exclusion window as capture', () => {
    const first = pin(1230), second = pin(1350);
    const frames = [first, second, { ...pin(1600), pinned: false }];
    expect(pinnedFrameAt(frames, 1130)).toBeUndefined();
    expect(pinnedFrameAt(frames, 1131)).toBe(first);
    expect(pinnedFrameAt(frames, 1290)).toBe(first);
    expect(pinnedFrameAt(frames, 1291)).toBe(second);
    expect(pinnedFrameAt(frames, 1449)).toBe(second);
    expect(pinnedFrameAt(frames, 1450)).toBeUndefined();
    expect(pinnedFrameAt(frames, 1600)).toBeUndefined();
});

test('auto covers short and long clips with one frame per five seconds inside the bounds', () => {
    expect([2, 35, 40, 60, 36000].map(duration => sampleTimes(duration, 'auto', []).length)).toEqual([6, 7, 8, 12, 12]);
    expect(sampleTimes(36000, 3, [], 25)).toEqual([0, 17999990, 35999980]);
    expect(sampleTimes(0.032, 16, [], 25)).toHaveLength(1);
    expect(sampleTimes(0.34, 16, [], 25)).toHaveLength(4);
    expect(sampleTimes(Infinity, 16, [])).toEqual([]);
    expect(frameTime(3600105)).toBe('60:00.105');
});

test('custom totals include pins and redistribute the samples, pins alone do no sampling', () => {
    const pins = [pin(5000), pin(5100)];
    expect(frameTarget(1, 10, 2)).toBe(2);
    expect(sampleTimes(10, 'pins', pins)).toEqual([]);
    expect(sampleTimes(10, 1, pins)).toEqual([]);
    expect(sampleTimes(10, 3, pins)).toHaveLength(1);
    const times = sampleTimes(10, 16, pins);
    expect(times).toHaveLength(14);
    expect(times[0]).toBe(0);
    expect(times.at(-1)).toBe(9999);
    expect(times.every(ms => pins.every(frame => Math.abs(ms - frame.ms) >= 100))).toBe(true);
    expect(sampleTimes(10, 1, [])).toEqual([5000]);
});

test('a quick event replaces nearby samples and pins without displacing a pin at the limit', () => {
    const samples = sampleTimes(10, 16, []).map(ms => ({ ...pin(ms), pinned: false }));
    const frames = pinFrame(samples, pin(1200));
    expect(frames).toHaveLength(16);
    expect(frames[2]).toEqual(pin(1200));
    expect(pinFrame(frames, pin(1201))[2]).toEqual(pin(1201));
    expect(pinFrame([pin(100), pin(200)], pin(150))).toEqual([pin(150)]);
    const full = samples.map(item => pin(item.ms));
    expect(pinFrame(full, pin(1200))).toEqual(full);
});
