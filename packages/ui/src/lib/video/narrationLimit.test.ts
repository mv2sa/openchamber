import { expect, test } from 'bun:test';
import { narrationFrameCount, narrationTooLong, opusPaddingSamples } from './narrationLimit';

test('a known long clip is ineligible before decode, unknown duration must be checked against decoded samples', async () => {
    const file = new File([], 'clip.webm');
    expect(await narrationTooLong(file, 900.1)).toBe(true);
    expect(await narrationTooLong(file, 900)).toBe(false);
    expect(await narrationTooLong(file, 899.999)).toBe(false);
    expect(await narrationTooLong(file, undefined)).toBe(false);
    expect(narrationFrameCount(14_399_999, 1, 0)).toBe(1);
    expect(() => narrationFrameCount(14_400_000, 1, 0)).toThrow('too long');
});

test('even verified codec padding cannot contribute a single sample beyond fifteen minutes', () => {
    expect(narrationFrameCount(14_399_999, 209, 320)).toBe(1);
    expect(narrationFrameCount(14_400_208, 112, 320)).toBe(0);
    expect(() => narrationFrameCount(14_400_320, 1, 320)).toThrow('too long');
});

test('Opus delay plus one millisecond of muxer rounding is accepted at exactly 900 seconds', () => {
    expect(opusPaddingSamples(900, 0.007, 900.008)).toBe(320);
    expect(opusPaddingSamples(900, 0.007, 900.008001)).toBe(0);
    expect(opusPaddingSamples(900.001, 0.007, 900.008)).toBe(0);
    expect(opusPaddingSamples(900, 0.007, null)).toBe(0);
    expect(opusPaddingSamples(900, 0.007, 5)).toBe(0);
    expect(opusPaddingSamples(900, 0, 900.001)).toBe(0);
});
