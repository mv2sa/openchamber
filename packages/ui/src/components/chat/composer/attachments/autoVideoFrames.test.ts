import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import * as keyframes from '@/lib/video/keyframes';
import * as metadata from '@/lib/video/metadata';
import { useInputStore } from '@/sync/input-store';
import { useConfigStore } from '@/stores/useConfigStore';
import { restoreQueuedAttachments } from '@/stores/messageQueueAttachments';
import { attachmentFilePart, attachedFilesForModel, filesForModel } from '@/sync/model-attachment-paths';
import { pathNoteText } from '@/sync/attachment-files';
import { saveAttachmentsHeldForSend } from '../input/saveAttachmentsHeldForSend';
import { narrationFixture } from '../input/videoNarration.test-utils';
import { narrationChoice } from '../input/videoNarration';
import { createComposerText } from '../state/composerText';
import { autoFrameSource, prepareAutoFrames } from './autoVideoFrames';

const vision = ['text', 'image'];
const target = { providerID: 'test', modelID: 'vision' };
const files = () => useInputStore.getState().attachedFiles;
const image = 'data:image/jpeg;base64,AA==';
let fixture: ReturnType<typeof narrationFixture>;
const spies: Array<{ mockRestore: () => void }> = [];
let captures: number[][];

beforeEach(() => {
    fixture = narrationFixture(null, ['long.webm', 'short.webm']);
    useConfigStore.setState({ getModelMetadata: () => ({ id: 'vision', providerId: 'test', modalities: { input: vision } }) });
    captures = [];
    spies.push(spyOn(metadata, 'probeVideoMetadata').mockImplementation(async file => ({
        sizeBytes: file.size, duration: file === fixture.clips[0].file ? 122 : 6, fps: 25,
    })), spyOn(keyframes, 'extractFrames').mockImplementation(async (_, times) => {
        captures.push(times);
        return times.map(ms => ({ ms, pinned: false, url: image }));
    }));
});

afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    fixture.restore();
});

test('immediate submission joins the draft extraction and delivers independent frame groups on Send and Queue', async () => {
    const first = files()[0];
    const preparation = prepareAutoFrames(first, first.file, null);
    const saving = saveAttachmentsHeldForSend(null, '/repo', files(), key => key, vision);
    expect(fixture.write).not.toHaveBeenCalled();
    expect(await preparation.finished).toBe(true);
    expect(await saving).toBe('saved');
    expect(captures.map(group => group.length)).toEqual([12, 6]);
    expect(fixture.start).not.toHaveBeenCalled();
    const sent = await filesForModel(target, files().map(attachmentFilePart), '/repo', () => true);
    const queue = await attachedFilesForModel(target, files(), '/repo', () => true);
    for (const parts of [sent, queue.map(attachmentFilePart)]) {
        expect(parts).toHaveLength(20);
        for (const [start, times] of [[0, captures[0]], [13, captures[1]]] as const) {
            expect(pathNoteText(parts[start].url)).toContain(times.map(keyframes.frameTime).join(', '));
            expect(parts.slice(start + 1, start + 1 + times.length).map(file => file.url)).toEqual(times.map(() => image));
        }
    }
    expect(fixture.write).toHaveBeenCalledTimes(2);
    const restored = restoreQueuedAttachments(queue);
    expect(restored).toHaveLength(2);
    expect(restored.map(clip => clip.videoFrames?.frames.length)).toEqual([12, 6]);
    for (const clip of restored) expect(pathNoteText(clip.dataUrl)).not.toContain('Video frames');
    const repeated = await attachedFilesForModel(target, restored, '/repo', () => true);
    expect(repeated).toHaveLength(20);
    expect(pathNoteText(repeated[0].dataUrl)?.match(/Video frames/g)).toHaveLength(1);
});

test('clearing, pinning and removing a clip supersede a late automatic result', async () => {
    const [first, second] = files();
    const pending = prepareAutoFrames(first, first.file, null);
    const input = useInputStore.getState();
    input.setVideoFrames(first, { count: 'pins', frames: [] });
    expect(await pending.finished).toBe(false);
    expect(files()[0].videoFrameState).toBe('cleared');
    const pin = { ms: 1210, pinned: true, url: image };
    input.setVideoFrames(second, { count: 'pins', frames: [pin] });
    expect(await saveAttachmentsHeldForSend(null, '/repo', files(), key => key, vision)).toBe('saved');
    expect(captures).toEqual([]);
    expect(files()[0].videoFrames).toBeUndefined();
    expect(files()[1].videoFrames?.frames).toEqual([pin]);
    input.setAttachedFiles([first]);
    const removed = prepareAutoFrames(first, first.file, null);
    input.removeAttachedFile(first.id);
    expect(await removed.finished).toBe(false);
    expect(files()).toHaveLength(0);
});

test('switching away cancels local work without marking it cleared, and editing cancels a waiting submission', async () => {
    const clip = files()[0];
    for (const inputs of [undefined, ['text'], ['image', 'video']]) expect(autoFrameSource(clip, inputs)).toBeUndefined();
    const job = prepareAutoFrames(clip, clip.file, null);
    job.cancel();
    expect(await job.finished).toBe(false);
    const text = createComposerText('Watch [long.webm]');
    const saving = saveAttachmentsHeldForSend(null, '/repo', [clip], key => key, vision, 'normal', text);
    text.set('Different message');
    expect(await saving).toBe('stopped');
    expect(fixture.write).not.toHaveBeenCalled();
    expect(files()[0].videoFrames?.frames).toHaveLength(12);
});

test('a failed automatic capture stops the upload and retains successful siblings', async () => {
    const first = files()[0];
    spies.push(spyOn(metadata, 'probeVideoMetadata').mockImplementation(async file => ({ sizeBytes: file.size,
        duration: file === first.file ? undefined : 5 })));
    expect(await saveAttachmentsHeldForSend(null, '/repo', files(), key => key, vision)).toBe('stopped');
    expect(fixture.write).not.toHaveBeenCalled();
    expect(files()[0].videoFrameState).toBe('failed');
    expect(files()[1].videoFrames?.frames).toHaveLength(6);
});

test('revoking transcription during automatic selection keeps audio and video local', async () => {
    const clip = files()[0];
    fixture.select(clip);
    const saving = saveAttachmentsHeldForSend(null, '/repo', [clip], key => key, vision);
    narrationChoice(clip).setState(null);
    expect(await saving).toBe('stopped');
    expect(fixture.start).not.toHaveBeenCalled();
    expect(fixture.write).not.toHaveBeenCalled();
});
