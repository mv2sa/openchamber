import { expect, spyOn, test } from 'bun:test';
import { toast } from '@/components/ui';
import { attachmentsCitedIn } from '@/lib/attachmentIdentity';
import { getChatDraftIdentityKey } from '@/lib/chatDraftPersistence';
import { formatMessage } from '@/lib/i18n';
import { dict as en } from '@/lib/i18n/messages/en';
import { dict as ar } from '@/lib/i18n/messages/ar';
import { useConfigStore } from '@/stores/useConfigStore';
import { useInputStore } from '@/sync/input-store';
import { toAttachedFile, toServerAttachment } from '@/stores/messageQueueAttachments';
import { saveAttachmentsHeldForSend, useAttachmentUploads } from './saveAttachmentsHeldForSend';
import { narrationCandidates, narrationChoice, narrationDestination, narrationNotice, selectedNarrations } from './videoNarration';
import { narrationFixture } from './videoNarration.test-utils';

const send = (inputs = ['text']) =>
    saveAttachmentsHeldForSend(null, '/repo', useInputStore.getState().attachedFiles, (key) => key, inputs);

test('checked transcription notices name only the selected destination', () => {
    const sttServerUrl = 'https://Speech.Example:8443/private?account=hidden#details';
    const t = formatMessage.bind(null, en);
    expect(t('chat.chatInput.narration.transcribe')).toBe('Transcribe audio');
    expect(narrationNotice({ sttProvider: 'local', sttServerUrl }, t)).toBe('Via OpenChamber server.');
    expect(narrationNotice({ sttProvider: 'opencode', sttServerUrl }, t)).toBe('Via OpenCode.');
    const remote = { sttProvider: 'openai-compatible', sttServerUrl } as const;
    expect(narrationNotice(remote, t)).toBe('Via speech.example.');
    expect(narrationNotice(remote, formatMessage.bind(null, ar))).toBe('عبر \u2068speech.example\u2069.');
    expect(narrationNotice({ ...remote, sttServerUrl: 'http://[::1]:8080/audio' }, t)).toBe('Via [::1].');
    for (const url of ['invalid', 'https:///private/path', 'ftp://speech.example', 'https://user:pass@speech.example']) {
        expect(narrationNotice({ ...remote, sttServerUrl: url }, t)).toBe('Via the configured server.');
    }
});

test('the displayed hostname never substitutes for the full destination in clip consent', () => {
    const f = narrationFixture();
    try {
        useConfigStore.setState({ sttProvider: 'openai-compatible', sttServerUrl: 'https://speech.test/v1', sttModel: 'model' });
        f.select();
        expect(selectedNarrations(f.clips)).toHaveLength(1);
        useConfigStore.setState({ sttServerUrl: 'https://speech.test:8443/v2' });
        expect(selectedNarrations(f.clips)).toEqual([]);
        expect(narrationNotice(useConfigStore.getState(), formatMessage.bind(null, en))).toBe('Via speech.test.');
        useConfigStore.setState({ sttServerUrl: 'https://user:pass@speech.test' });
        expect(narrationDestination(useConfigStore.getState())).toBeNull();
        expect(f.start).not.toHaveBeenCalled();
        expect(f.workers).toHaveLength(0);
    } finally { f.restore(); }
});

test('opt-in stays with one local clip and speech destination, never a restored attachment', async () => {
    const f = narrationFixture();
    try {
        expect(selectedNarrations(f.clips)).toEqual([]);
        f.select();
        expect(selectedNarrations(f.clips)).toHaveLength(1);
        expect(selectedNarrations([{ ...f.clips[0] }])).toEqual([]);
        useInputStore.getState().setVideoFrames(f.clips[0], { count: 1, frames: [{ ms: 500, pinned: true, url: 'data:image/jpeg;base64,AAAA' }] });
        expect(selectedNarrations(useInputStore.getState().attachedFiles)).toHaveLength(1);
        useConfigStore.setState({ sttProvider: 'opencode', sttOpencodeModel: '' });
        expect(narrationDestination(useConfigStore.getState())).toBeNull();
        useConfigStore.setState({ sttOpencodeModel: 'provider/speech' });
        expect(selectedNarrations(f.clips)).toEqual([]);
        f.select();
        expect(selectedNarrations(f.clips)).toHaveLength(1);
        useConfigStore.setState({ sttProvider: 'openai-compatible', sttServerUrl: 'https://speech.test/v1', sttModel: 'test' });
        expect(selectedNarrations(f.clips)).toEqual([]);
        f.select();
        expect(selectedNarrations(f.clips)).toHaveLength(1);
        narrationChoice(f.clips[0]).setState(null);
        expect(await send()).toBe('saved');
        expect(f.workers).toHaveLength(0);
        expect(f.start).not.toHaveBeenCalled();
        expect(useInputStore.getState().attachedFiles[0].agentPath).toBe('/repo/clip.mp4');
    } finally { f.restore(); }
});

test('a failed clip leaves both video groups intact and the other transcript follows its source through Queue', async () => {
    const f = narrationFixture(null, ['first.mp4', 'second.mp4']);
    const warning = spyOn(toast, 'warning').mockReturnValue('warning');
    try {
        for (const clip of f.clips) f.select(clip);
        f.finish.mockRejectedValueOnce(new Error('STT unavailable'));
        const frames = { count: 1, frames: [{ ms: 600, pinned: true, url: 'data:image/jpeg;base64,AAAA' }] };
        f.write.mockImplementationOnce(async (_, [file]) => {
            useInputStore.getState().setVideoFrames(f.clips[1], frames);
            return [{ filename: file.filename, path: `/repo/${file.filename}` }];
        });
        expect(f.start).not.toHaveBeenCalled();
        expect(await send(['text', 'video'])).toBe('saved');
        expect(f.start).toHaveBeenCalledTimes(2);
        expect(warning).toHaveBeenCalledTimes(1);
        const files = useInputStore.getState().attachedFiles;
        expect(files.map(file => file.videoFrames)).toEqual([undefined, undefined, frames, undefined, undefined]);
        expect(files.map((file) => file.filename)).toEqual([
            'first.mp4', 'first.mp4', 'second.mp4', 'second.mp4', 'second.mp4.transcript.txt',
        ]);
        expect(attachmentsCitedIn('[first.mp4]', files)).toHaveLength(2);
        expect(attachmentsCitedIn('[second.mp4]', files)).toHaveLength(3);
        expect(narrationCandidates(files).map(({ clip }) => clip.filename)).toEqual(['first.mp4']);
        expect(await files[4].file.text()).toBe('Audio transcript of "second.mp4":\nOpen the menu.\n');
        const restored = files.map((file) => toAttachedFile(toServerAttachment(file)));
        expect(restored[4].dataUrl).toBe(files[4].dataUrl);
        expect(narrationCandidates(restored).map(({ clip }) => clip.filename)).toEqual(['first.mp4']);
        expect(selectedNarrations(restored)).toEqual([]);
        expect(await send()).toBe('none');
        expect(f.workers.every((worker) => worker.terminated)).toBe(true);
    } finally { warning.mockRestore(); f.restore(); }
});

test('switching drafts stops the first recording before another clip starts, even if the first reply arrives late', async () => {
    const first = { sessionId: 'a', directory: '/repo', runtimeKey: 'local' };
    const second = { ...first, sessionId: 'b' };
    const f = narrationFixture(getChatDraftIdentityKey(first));
    try {
        let started = () => {};
        let complete = (_result: { text: string }) => {};
        const finishing = new Promise<void>((resolve) => { started = resolve; });
        const late = new Promise<{ text: string }>((resolve) => { complete = resolve; });
        f.finish.mockImplementationOnce(() => { started(); return late; });
        f.select();
        const saving = saveAttachmentsHeldForSend(first, '/repo', f.clips, (key) => key);
        await finishing;
        useInputStore.getState().selectAttachmentDraft(second);
        expect(f.cancel).toHaveBeenCalledTimes(1);
        expect(f.audio.mock.calls[0][2].aborted).toBe(true);
        const other = { ...f.clips[0], id: 'second', filename: 'second.mp4' };
        useInputStore.getState().setAttachedFiles([other]);
        f.select(other);
        expect(await send()).toBe('saved');
        complete({ text: 'late' });
        expect(await saving).toBe('stopped');
        expect(useInputStore.getState().getAttachedFiles(first)).toEqual(f.clips);
        expect(useInputStore.getState().attachedFiles.map((file) => file.filename)).toEqual(['second.mp4', 'second.mp4.transcript.txt']);
        expect(f.write).toHaveBeenCalledTimes(1);
        expect(useAttachmentUploads.getState().size).toBe(0);
    } finally { f.restore(); }
});

test('Cancel rejects late transcripts, retains the draft and releases stream and worker', async () => {
    const f = narrationFixture();
    try {
        let started = () => {};
        let complete = (_result: { text: string }) => {};
        const finishing = new Promise<void>((resolve) => { started = resolve; });
        const late = new Promise<{ text: string }>((resolve) => { complete = resolve; });
        f.finish.mockImplementation(() => { started(); return late; });
        f.select();
        const saving = send();
        await finishing;
        expect(await send()).toBe('stopped');
        useAttachmentUploads.getState().get(null)?.cancel();
        complete({ text: 'late' });
        expect(await saving).toBe('stopped');
        expect(f.cancel).toHaveBeenCalledTimes(1);
        expect(f.workers[0].terminated).toBe(true);
        expect(f.write).not.toHaveBeenCalled();
        expect(useInputStore.getState().attachedFiles).toEqual(f.clips);
        expect(useAttachmentUploads.getState().size).toBe(0);
    } finally { f.restore(); }
});
