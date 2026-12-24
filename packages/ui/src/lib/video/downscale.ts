import { isVSCodeRuntime } from '@/lib/desktop';
import { DownscaleError, type DownscaleTarget } from './downscalePolicy';
import { isStagedVideo, nativeEncoder, type StagedVideo } from './nativeTranscode';

type Progress = { phase: 'encoding' | 'retry'; fraction: number; bytes: number };
export type DownscaleRequest = { file: File; target: DownscaleTarget };
export type DownscaleReply =
    | { progress: Progress }
    | { file: File }
    | { error: DownscaleError['reason'] };

type Options = DownscaleRequest & { signal: AbortSignal; onProgress: (progress: Progress) => void };
type VideoOptions = Omit<Options, 'file'> & { file: File | StagedVideo };
export type NativeTranscode = (options: VideoOptions) => Promise<File>;

export function canDownscaleVideo(nativeTranscode = nativeEncoder()): boolean {
    if (nativeTranscode) return true;
    return !isVSCodeRuntime()
        && globalThis.Worker instanceof Function
        && globalThis.VideoEncoder instanceof Function
        && globalThis.VideoDecoder instanceof Function;
}

async function transcodeInWorker({ file, target, signal, onProgress }: Options): Promise<File> {
    if (!canDownscaleVideo()) throw new DownscaleError('unsupported');
    const worker = new Worker(new URL('./downscale.worker.ts', import.meta.url), { type: 'module' });
    let abort: (() => void) | undefined;
    try {
        return await new Promise<File>((resolve, reject) => {
            abort = () => reject(signal.reason);
            signal.addEventListener('abort', abort, { once: true });
            worker.onerror = worker.onmessageerror = () => reject(new DownscaleError('failed'));
            worker.onmessage = ({ data }: MessageEvent<DownscaleReply>) => {
                if ('progress' in data) onProgress(data.progress);
                else if ('error' in data) reject(new DownscaleError(data.error));
                else resolve(data.file);
            };
            worker.postMessage({ file, target } satisfies DownscaleRequest);
        });
    } finally {
        if (abort) signal.removeEventListener('abort', abort);
        worker.terminate();
    }
}

export async function downscaleVideo(options: VideoOptions, nativeTranscode = nativeEncoder()): Promise<File> {
    options.signal.throwIfAborted();
    const file = await (nativeTranscode ? nativeTranscode(options) : transcodeBrowserVideo(options));
    options.signal.throwIfAborted();
    if (!file.size) throw new DownscaleError('failed');
    if (file.size > options.target.bytes) throw new DownscaleError('tooLarge');
    return file;
}

async function transcodeBrowserVideo(options: VideoOptions) {
    if (isStagedVideo(options.file)) throw new DownscaleError('unsupported');
    return transcodeInWorker({ ...options, file: options.file });
}
