import React from 'react';
import { useStore } from 'zustand';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { StatusImage } from '@/components/ui/status-image';
import { useI18n } from '@/lib/i18n';
import { captureFrame, FRAME_LIMIT, frameTarget, frameTime, pinFrame, pinnedFrameAt, type Frame, type FrameSelection } from '@/lib/video/keyframes';
import { useVideoFramePicker } from '@/hooks/useVideoFramePicker';
import { useInputStore } from '@/sync/input-store';
import { frameStage, frameStageStore, hasSavedVideo } from '@/sync/staged-video';
import { useFramesPending } from '@/hooks/useAutoVideoFrames';
import type { VideoFilmstrip } from './types';

type Clip = { id: string; file: File };

export function FrameTile({ frame, open, remove }: {
    frame: Frame;
    open: (trigger: HTMLElement) => void;
    remove?: () => void;
}) {
    const { t } = useI18n();
    const time = frameTime(frame.ms);
    return (
        <div className="relative h-16 w-24 flex-none snap-start" data-video-frame={frame.ms}>
            <button type="button" onClick={event => open(event.currentTarget)}
                aria-label={frame.pinned ? t('chat.frames.pinned', { time }) : time}
                className="oc-tile relative size-full cursor-pointer overflow-hidden rounded-lg">
                <StatusImage src={frame.url} blob={frame.inlineImage} alt="" variant="thumbnail" lazy
                    className="absolute inset-0 size-full" imgClassName="size-full object-cover" />
                <span dir="ltr" className="absolute bottom-1 inset-e-1 flex items-center gap-0.5 rounded bg-foreground/90 px-1 typography-micro tabular-nums text-background dark:bg-background/90 dark:text-foreground">
                    {frame.pinned && <Icon name="pushpin-2" className="size-3" />}{time}
                </span>
            </button>
            {remove && <button type="button" aria-label={`${t('chat.chatInput.contextPreview.remove')} ${time}`}
                className="absolute top-0 inset-e-0 grid size-9 place-items-end pb-4 ps-4" onClick={remove}>
                <span className="grid size-5 place-items-center rounded-full bg-background text-foreground shadow-sm">
                    <Icon name="close" className="size-4" />
                </span>
            </button>}
        </div>
    );
}

type Player = React.RefObject<HTMLVideoElement | null>;

function seek(player: Player, seconds: number) {
    const video = player.current;
    if (!video || !Number.isFinite(video.duration)) return;
    video.pause();
    video.currentTime = Math.max(0, Math.min(video.duration - 0.001, seconds));
}

function Scrubber({ frames, player, remove }: { frames: Frame[]; player: Player; remove?: (frame: Frame) => void }) {
    if (!frames.length) return null;
    return <div dir="ltr" className="flex max-w-full shrink-0 justify-center-safe gap-1.5 overflow-x-auto p-1">
        {frames.map(frame => <FrameTile key={frame.ms} frame={frame} open={() => seek(player, frame.ms / 1000)}
            remove={remove && (() => remove(frame))} />)}
    </div>;
}

function Picker({ player, clip, initial, close }: { player: Player; clip: Clip; initial?: FrameSelection; close: () => void }) {
    const { t } = useI18n();
    const { time, setTime, duration, ready, fps, step, pinTime, pending, pinning, pinOnServer, failed, setFailed, choose, selection, setSelection } = useVideoFramePicker(player, clip, initial);
    const busy = pinning || pending !== null;
    const expired = useStore(frameStageStore(clip)) === 'expired';
    const frames = selection?.frames ?? [];
    const pins = frames.filter(frame => frame.pinned);
    const pinned = Boolean(pinnedFrameAt(pins, time));
    const mode = pending ?? selection?.count ?? 'pins';
    const count = pending === null ? frames.length : frameTarget(mode, duration, pins.length);

    const togglePin = () => {
        const video = player.current;
        if (!video || video.seeking) return;
        video.pause();
        const ms = Math.round(video.currentTime * 1000);
        setTime(ms);
        const current = pinnedFrameAt(pins, ms);
        if (current) {
            setFailed(false);
            setSelection({ count: mode, frames: mode === 'pins'
                ? frames.filter(frame => frame !== current)
                : frames.map(frame => frame === current ? { ...frame, pinned: false } : frame) });
            return;
        }
        const apply = (frame: Frame) => {
            const next = pinFrame(frames, frame, mode === 'pins' ? FRAME_LIMIT : count);
            setFailed(false);
            setSelection({ count: mode, frames: next });
        };
        if (frameStage(clip)) return void pinOnServer(pinTime(video), apply);
        try {
            apply(captureFrame(video, ms, true));
        } catch { setFailed(true); }
    };

    const remove = (frame: Frame) => {
        choose(null);
        const remaining = frames.filter(item => item !== frame);
        setSelection({ count: remaining.some(item => !item.pinned) ? remaining.length : 'pins', frames: remaining });
    };
    const finish = (value?: FrameSelection) => {
        if (value !== initial) useInputStore.getState().setVideoFrames(clip, value ?? { count: 'pins', frames: [] });
        close();
    };
    return <div className="flex min-w-0 shrink-0 flex-col gap-1 p-2">
        <Scrubber player={player} frames={frames} remove={remove} />
        <div className="flex flex-wrap items-center justify-center gap-1">
            <output dir="ltr" className="typography-meta tabular-nums">{frameTime(time)}</output>
            <div dir="ltr" className="flex items-center">
                <Button size="sm" variant="ghost" disabled={!duration} onClick={() => step('halfSecond', -1)}>−0.5s</Button>
                <Button size="sm" variant="ghost" disabled={!duration || !fps} onClick={() => step('frame', -1)}>−1 {t('chat.frames.frame')}</Button>
                <Button size="sm" variant="ghost" disabled={!duration || !fps} onClick={() => step('frame', 1)}>+1 {t('chat.frames.frame')}</Button>
                <Button size="sm" variant="ghost" disabled={!duration} onClick={() => step('halfSecond', 1)}>+0.5s</Button>
            </div>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-1">
            <Button size="sm" variant="outline" onClick={togglePin} aria-pressed={pinned}
                disabled={!ready || busy || (!pinned && (expired || pins.length >= FRAME_LIMIT))}>
                <Icon name="pushpin-2" />
                <span className="grid">
                    <span className="col-start-1 row-start-1">{t(pinned ? 'chat.frames.unpin' : 'chat.frames.pin')}</span>
                    <span aria-hidden="true" className="invisible col-start-1 row-start-1 after:content-[attr(data-label)]"
                        data-label={t(pinned ? 'chat.frames.pin' : 'chat.frames.unpin')} />
                </span>
            </Button>
            <Button size="sm" variant="chip" disabled={!duration || expired} aria-pressed={mode === 'auto'} onClick={() => choose('auto')}>{t('chat.frames.auto')}</Button>
            <div dir="ltr" className="flex items-center gap-1" role="group" aria-label={t('chat.frames.extract')}>
                <Button size="icon" variant="ghost" disabled={expired || count <= Math.max(1, pins.length)} onClick={() => choose(count - 1)}>−</Button>
                <output className="typography-ui-label tabular-nums" aria-busy={busy}>{count}</output>
                <Button size="icon" variant="ghost" disabled={expired || !duration || count >= FRAME_LIMIT} onClick={() => choose(count + 1)}>+</Button>
            </div>
            <Button size="sm" variant="chip" disabled={!pins.length} aria-pressed={mode === 'pins' && pins.length > 0} onClick={() => choose('pins')}>{t('chat.frames.only')}</Button>
            <div className="flex items-center gap-1">
                {busy
                    ? <Button size="sm" variant="ghost" onClick={() => choose(null)}>{t('dialog.common.actions.cancel')}</Button>
                    : <Button size="sm" variant="ghost" disabled={!frames.length && !initial} onClick={() => finish()}>{t('chat.frames.skip')}</Button>}
                <Button size="sm" disabled={busy} onClick={() => finish(selection)}>{t('chat.frames.done')}</Button>
            </div>
        </div>
        {expired ? <p role="status" className="text-center typography-meta">{t(hasSavedVideo(clip) ? 'chat.frames.saved' : 'chat.frames.expired')}</p>
            : failed && <p role="alert" className="text-center typography-meta text-destructive">{t('chat.frames.failed')}</p>}
    </div>;
}

export function FrameFooter({ player, strip, close }: { player: Player; strip: VideoFilmstrip; close: () => void }) {
    const { t } = useI18n();
    const file = useInputStore(state => 'id' in strip
        ? state.attachedFiles.find(item => item.id === strip.id && item.file === strip.file) : undefined);
    const pending = useFramesPending(file);
    if ('frames' in strip) return <Scrubber player={player} frames={strip.frames} />;
    if (pending) return <p role="status" className="p-2 text-center typography-meta">{t('chat.frames.preparing')}</p>;
    return file ? <Picker key={file.id} player={player} clip={strip} initial={file.videoFrames} close={close} /> : null;
}
