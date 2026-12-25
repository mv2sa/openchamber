import { spawn } from 'node:child_process';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import { z } from 'zod';

const MiB = 1024 * 1024;
const binary = { ffmpeg: '/usr/bin/ffmpeg', ffprobe: '/usr/bin/ffprobe' };
const bwrap = '/usr/bin/bwrap';
const prlimit = '/usr/bin/prlimit';

export class VideoError extends Error {
  readonly status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

const unsupported = () => new VideoError(422, 'unsupported_video');

async function requireTrustedInstallation() {
  if (process.platform !== 'linux' || process.getuid?.() === 0) throw new VideoError(503, 'unavailable');
  for (const entry of ['/usr', '/usr/bin', '/usr/lib', '/usr/lib64', prlimit, bwrap, ...Object.values(binary)]) {
    const stat = await lstat(entry);
    if (stat.uid !== 0 || (stat.mode & 0o022) || stat.isSymbolicLink()) throw new VideoError(503, 'unavailable');
  }
}

async function run(tool: keyof typeof binary, args: string[], limit: number, signal: AbortSignal, source?: FileHandle) {
  await requireTrustedInstallation();
  const input = source && await open(`/proc/self/fd/${source.fd}`, 'r');
  try {
    signal.throwIfAborted();
    const child = spawn(prlimit, [
      '--as=1073741824', '--cpu=12', '--nofile=64', '--core=0', '--', bwrap,
      '--unshare-all', '--unshare-user', '--disable-userns', '--cap-drop', 'ALL', '--die-with-parent', '--new-session', '--clearenv',
      '--ro-bind', '/usr/lib', '/usr/lib', '--ro-bind', '/usr/lib64', '/usr/lib64',
      '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--ro-bind', binary[tool], '/tool',
      '--remount-ro', '/', '--', '/tool', '-hide_banner', '-v', 'error', ...args,
    ], { cwd: '/', env: {}, stdio: [input?.fd ?? 'ignore', 'pipe', 'ignore'] });
    return await new Promise<Buffer>((resolve, reject) => {
      const output: Buffer[] = [];
      let bytes = 0;
      const stop = () => { child.kill('SIGKILL'); };
      signal.addEventListener('abort', stop, { once: true });
      child.stdout?.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > limit) stop();
        else output.push(chunk);
      });
      child.stdout?.once('error', stop);
      child.once('error', reject);
      child.once('close', (code) => {
        signal.removeEventListener('abort', stop);
        if (signal.aborted) reject(signal.reason);
        else if (bytes > limit) reject(new VideoError(413, 'too_large'));
        else if (code !== 0 || !bytes) reject(unsupported());
        else resolve(Buffer.concat(output));
      });
    });
  } finally {
    await input?.close();
  }
}

export async function available() {
  try {
    const signal = AbortSignal.timeout(5000);
    for (const tool of ['ffprobe', 'ffmpeg'] as const) {
      const protocols = await run(tool, ['-protocols'], 16384, signal);
      if (!/^\s+fd$/m.test(protocols.toString())) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const inputOptions = [
  '-max_alloc', '134217728', '-max_pixels', '16777216', '-threads', '2',
  '-protocol_whitelist', 'fd', '-format_whitelist', 'mov,matroska,webm',
  '-codec_whitelist', 'h264,hevc,vp8,vp9,av1,libdav1d,aac,opus,vorbis,mp3,mp3float',
];
const probeSchema = z.object({
  format: z.object({ start_time: z.string() }),
  streams: z.array(z.object({
    time_base: z.string().regex(/^\d+\/\d+$/),
    codec_name: z.enum(['h264', 'hevc', 'vp8', 'vp9', 'av1']),
    duration_ts: z.int().positive().optional(), start_pts: z.int().optional(),
    width: z.int().positive().max(8192), height: z.int().positive().max(8192),
    codec_tag_string: z.string().optional(),
  })).length(1),
  packets: z.array(z.object({
    pts: z.int(), duration: z.int().nonnegative().optional(), flags: z.string(),
    side_data_list: z.array(z.object({ side_data_type: z.string() })).optional(),
  })).min(1).max(36000),
});

export async function inspect(source: FileHandle, signal: AbortSignal) {
  const data = await run('ffprobe', [...inputOptions, '-select_streams', 'V:0', '-show_entries',
    'stream=codec_name,codec_tag_string,time_base,width,height,duration_ts,start_pts:packet=pts,duration,flags:packet_side_data=side_data_type:format=start_time',
    '-of', 'json=compact=1', '-i', 'fd:'], 4 * MiB, signal, source);
  const parsed = probeSchema.safeParse(JSON.parse(data.toString()));
  if (!parsed.success) throw unsupported();
  const { streams: [video], packets, format } = parsed.data;
  if (!video || video.width * video.height > 16777216 || video.codec_tag_string === 'encv'
    || packets.some((p) => p.side_data_list?.some((side) => /encrypt/i.test(side.side_data_type)))) throw unsupported();
  const [num, den] = video.time_base.split('/').map(Number);
  const startUs = Math.max(0, Math.round(Number(format.start_time) * 1e6));
  if (!num || !den || !Number.isSafeInteger(num) || !Number.isSafeInteger(den) || !Number.isSafeInteger(startUs)) throw unsupported();
  const tick = BigInt(num) * 1000000n;
  const microsecond = BigInt(den);
  const millisecond = 1000n * microsecond;
  const streamStart = video.start_pts === undefined ? undefined : BigInt(video.start_pts) * tick;
  const origin = streamStart !== undefined && streamStart >= 0n && (streamStart + microsecond / 2n) / microsecond === BigInt(startUs)
    ? streamStart : BigInt(startUs) * microsecond;
  const displayed = packets.filter((p) => !p.flags.includes('D')).sort((a, b) => a.pts - b.pts);
  const points = displayed.map(({ pts }) => {
    const offset = BigInt(pts) * tick - origin;
    const ms = Number((offset + millisecond - 1n) / millisecond);
    if (ms < 0 || ms > 86400000) throw unsupported();
    return { ms, pts, presentationMs: Number(offset) / Number(millisecond) };
  });
  const last = points.at(-1);
  if (!last || points.some((point, i) => point.ms <= (points[i - 1]?.ms ?? -1))) throw unsupported();
  const end = video.duration_ts && streamStart !== undefined
    ? Number(streamStart + BigInt(video.duration_ts) * tick - origin) / Number(millisecond)
    : last.presentationMs + (displayed.at(-1)?.duration ?? 0) * num * 1000 / den;
  const durationMs = Math.max(last.ms + 1, Math.round(end));
  if (durationMs > 86400000) throw unsupported();
  return { durationMs, points };
}

type Index = Awaited<ReturnType<typeof inspect>>;

export async function extract(source: FileHandle, index: Index, signal: AbortSignal, timesMs?: number[]) {
  const { points, durationMs } = index;
  const first = points[0]?.ms;
  const last = points.at(-1)?.ms;
  if (first === undefined || last === undefined) throw unsupported();
  const span = last - first;
  const count = Math.min(points.length, Math.floor(span / 100) + 1, Math.max(6, Math.min(12, Math.ceil(durationMs / 5000))));
  const targets = timesMs ?? Array.from({ length: count }, (_, i) => first + Math.round(span * i / Math.max(1, count - 1)));
  const images = new Map<number, string>();
  const frames = [];
  let bytes = 0;
  for (const requestedMs of targets) {
    const boundary = requestedMs + 2 * Number.EPSILON * requestedMs;
    const point = points.findLast(({ presentationMs }) => presentationMs <= boundary) ?? points[0];
    if (!point) throw unsupported();
    const { ms, pts } = point;
    let url = images.get(pts);
    if (url && !timesMs) continue;
    if (!url) {
      const jpeg = await run('ffmpeg', ['-nostdin', '-xerror', '-copyts', ...inputOptions,
        '-ss', String(Math.max(0, ms - 2) / 1000), '-i', 'fd:', '-map', '0:V:0', '-an', '-sn', '-dn',
        '-filter_threads', '1', '-vf', `select=eq(pts\\,${pts}),scale='min(iw,1280)':'min(ih,1280)':force_original_aspect_ratio=decrease`,
        '-frames:v', '1', '-threads', '1', '-q:v', '3', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1'], 2 * MiB, signal, source);
      if (jpeg[0] !== 255 || jpeg[1] !== 216 || jpeg.at(-2) !== 255 || jpeg.at(-1) !== 217) throw unsupported();
      url = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
      images.set(pts, url);
    }
    bytes += url.length;
    if (bytes > 10 * MiB) throw new VideoError(413, 'too_large');
    frames.push({ ms, requestedMs, url });
  }
  return frames;
}
