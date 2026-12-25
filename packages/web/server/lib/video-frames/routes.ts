import { randomUUID } from 'node:crypto';
import { constants, copyFile, lstat, mkdir, open, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { Application, ExpressFactory, Request, RequestHandler } from '../shared/http-contracts.js';
import { isString } from '../shared/guards.js';
import { available, extract, inspect, VideoError } from './media.js';

const ttlMs = 30 * 60 * 1000;
const maxSize = 100 * 1024 * 1024;
const api = '/api/video-frames';
const id = z.string().min(1).max(256).refine((value) => value.trim() === value);
const sessionId = z.string().regex(/^[A-Za-z0-9_-]{4,128}$/);
const scope = z.strictObject({
  runtimeId: z.uuid(), draftId: id, clipId: id, sessionId: sessionId.nullable(),
  directory: z.string().min(1).max(4096).refine((value) => path.isAbsolute(value) && path.resolve(value) === value
    && !/^\/(?:nodes|spaces)(?:\/|$)/.test(value) && !value.includes('\\') && !value.includes('\0')),
});
const metadata = scope.extend({
  filename: z.string().min(1).max(255).refine((name) => path.basename(name) === name && !name.includes('\\')
    && !/\p{Cc}/u.test(name) && name !== '.' && name !== '..' && Buffer.byteLength(name) <= 255),
  size: z.int().positive(),
});
const reference = scope.extend({ stageId: z.uuid() });
const samples = reference.extend({ timesMs: z.array(z.number().min(0).max(86400000)).min(1).max(16) });
const commit = reference.extend({ confirmedSessionId: sessionId });
const sessionRecord = z.object({ id: z.string(), location: z.object({ directory: z.string() }), time: z.object({ created: z.int() }) });

interface Dependencies {
  express: ExpressFactory;
  runtime: () => object | null;
  owner: (req: Request) => Promise<string | null>;
  session: (sessionId: string, signal: AbortSignal) => Promise<z.infer<typeof sessionRecord>>;
  tempDirectory: (signal: AbortSignal) => Promise<string>;
  media?: { available: typeof available; inspect: typeof inspect; extract: typeof extract };
}

interface Stage {
  owner: string;
  scope: z.infer<typeof metadata>;
  created: number;
  stageId: string;
  source: FileHandle;
  index: Awaited<ReturnType<typeof inspect>>;
  lifetime: AbortController;
  timer: NodeJS.Timeout;
  busy: boolean;
  confirmedSessionId: string | null;
  saved?: { path: string; ino: bigint; dev: bigint; ctimeNs: bigint };
}

const invalid = () => new VideoError(400, 'invalid');
const tooLarge = () => new VideoError(413, 'too_large');
const expired = () => new VideoError(410, 'expired');
const changed = () => new VideoError(409, 'destination_changed');
const busy = () => new VideoError(429, 'busy');
const unavailable = () => new VideoError(503, 'unavailable');

function readUpload(req: Request) {
  const value = req.headers['x-openchamber-video'];
  if (!isString(value) || value.length > 8192 || req.headers['content-type'] !== 'application/octet-stream'
    || req.headers['content-encoding']) throw invalid();
  let info;
  try {
    info = metadata.parse(JSON.parse(decodeURIComponent(value)));
  } catch {
    throw invalid();
  }
  if (info.size > maxSize || Number(req.headers['content-length']) > maxSize) throw tooLarge();
  if (req.headers['content-length'] && Number(req.headers['content-length']) !== info.size) throw invalid();
  return info;
}

async function upload(req: Request, size: number, signal: AbortSignal) {
  const file = path.join(os.tmpdir(), `oc-video-${randomUUID()}`);
  const source = await open(file, 'wx+', 0o600);
  const stop = () => { if (!req.complete) req.destroy(); };
  try {
    await unlink(file);
    signal.throwIfAborted();
    signal.addEventListener('abort', stop, { once: true });
    let bytes = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      signal.throwIfAborted();
      if (!Buffer.isBuffer(chunk)) throw invalid();
      bytes += chunk.length;
      if (bytes > size) throw tooLarge();
      await source.writeFile(chunk);
    }
    if (bytes !== size) throw invalid();
    return source;
  } catch (error) {
    await source.close();
    throw error;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

function matches(stage: Stage, ref: z.infer<typeof reference>, owner: string) {
  const target = stage.scope;
  return stage.owner === owner && target.runtimeId === ref.runtimeId && target.draftId === ref.draftId
    && target.directory === ref.directory && target.sessionId === ref.sessionId && target.clipId === ref.clipId;
}

async function confirmDestination(deps: Dependencies, signal: AbortSignal, target: Stage['scope'], requested: string, created: number) {
  signal.throwIfAborted();
  const result = sessionRecord.safeParse(await deps.session(requested, signal));
  if (!result.success || result.data.id !== requested || result.data.location.directory !== target.directory
    || (target.sessionId === null && result.data.time.created < created)) throw changed();
}

async function save(stage: Stage, requested: string, deps: Dependencies, signal: AbortSignal, recheck: () => Promise<void>) {
  if (stage.confirmedSessionId && stage.confirmedSessionId !== requested) throw changed();
  const confirm = async () => {
    await confirmDestination(deps, signal, stage.scope, requested, stage.created);
    await recheck();
  };
  await confirm();
  stage.confirmedSessionId = requested;
  if (stage.saved) {
    const stat = await lstat(stage.saved.path, { bigint: true }).catch(() => null);
    if (!stat || stat.dev !== stage.saved.dev || stat.ino !== stage.saved.ino || stat.ctimeNs !== stage.saved.ctimeNs) throw changed();
    await recheck();
    return { path: stage.saved.path };
  }
  const root = await deps.tempDirectory(signal);
  await recheck();
  if (!path.isAbsolute(root) || root === '/') throw unavailable();
  const attachments = path.join(root, 'openchamber');
  for (const directory of [root, attachments]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o002)) throw unavailable();
  }
  const folder = path.join(attachments, randomUUID().replaceAll('-', '').slice(0, 16));
  const name = stage.scope.filename.replace(/[<>:"|?*]/g, '_');
  const file = path.join(folder, /\.(?:mp4|m4v|mov|webm|mkv|3gp)$/i.test(name) ? name : 'clip.video');
  await recheck();
  await mkdir(folder, { mode: 0o700 });
  let copied = false;
  try {
    await copyFile(`/proc/self/fd/${stage.source.fd}`, file, constants.COPYFILE_EXCL);
    copied = true;
    const stat = await lstat(file, { bigint: true });
    if (!stat.isFile() || stat.size !== BigInt(stage.scope.size) || (stat.mode & 0o077n)) throw unavailable();
    await confirm();
    stage.saved = { path: file, dev: stat.dev, ino: stat.ino, ctimeNs: stat.ctimeNs };
    return { path: file };
  } catch (error) {
    if (copied) await unlink(file);
    await rmdir(folder);
    throw error;
  }
}

export function registerVideoFrameRoutes(app: Application, deps: Dependencies) {
  const media = deps.media ?? { available, inspect, extract };
  const stages = new Map<string, Stage>();
  const shutdown = new AbortController();
  let runtime: object | null = null;
  let runtimeId = randomUUID();
  let running = 0;
  let probing: Promise<boolean> | undefined;
  const supported = () => probing ??= media.available().finally(() => { probing = undefined; });
  const release = (stage: Stage) => {
    stages.delete(stage.stageId);
    clearTimeout(stage.timer);
    stage.lifetime.abort(expired());
    if (!stage.busy) void stage.source.close();
  };
  const clear = () => { for (const stage of stages.values()) release(stage); };
  const current = () => {
    const next = deps.runtime();
    if (runtime !== next) {
      clear();
      runtime = next;
      runtimeId = randomUUID();
    }
    return runtime && !shutdown.signal.aborted ? runtimeId : null;
  };

  const route = (action: 'capability' | 'stage' | 'extract' | 'commit' | 'release'): RequestHandler => async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const disconnect = new AbortController();
    const deadline = AbortSignal.timeout(action === 'stage' ? 120000 : 45000);
    let signal = AbortSignal.any([shutdown.signal, disconnect.signal, deadline]);
    let active: Stage | undefined;
    let counted = false;
    let pending: FileHandle | undefined;
    let createdStage: Stage | undefined;
    res.once('close', () => {
      if (!res.writableFinished) {
        disconnect.abort();
        if (createdStage) release(createdStage);
      }
    });
    try {
      if (req.originalUrl.includes('?') || req.headers['x-opencode-directory']) throw invalid();
      const owner = await deps.owner(req);
      const instance = current();
      if (!owner || !instance) {
        if (action === 'capability') return res.json({ available: false });
        throw new VideoError(403, 'unavailable');
      }
      const recheck = async () => {
        signal.throwIfAborted();
        if (owner !== await deps.owner(req) || instance !== current()) throw expired();
        if (active && active.created + ttlMs <= Date.now()) {
          release(active);
          throw expired();
        }
        signal.throwIfAborted();
      };
      if (action === 'capability') {
        if (!await supported()) return res.json({ available: false });
        await recheck();
        return res.json({ available: true, runtimeId: instance, ttlMs });
      }
      if (action === 'release') {
        const ref = reference.parse(req.body);
        const stage = stages.get(ref.stageId);
        if (stage && matches(stage, ref, owner)) release(stage);
        return res.json({ ok: true });
      }
      if (running >= 2) throw busy();
      running++;
      counted = true;
      if (action === 'stage') {
        const info = readUpload(req);
        if (info.runtimeId !== instance) throw expired();
        if (stages.size + running > 16) throw busy();
        const created = Date.now();
        if (!await supported()) throw unavailable();
        if (info.sessionId) await confirmDestination(deps, signal, info, info.sessionId, created);
        await recheck();
        pending = await upload(req, info.size, signal);
        await recheck();
        signal = AbortSignal.any([signal, AbortSignal.timeout(45000)]);
        const index = await media.inspect(pending, signal);
        const frames = await media.extract(pending, index, signal);
        await recheck();
        const stageId = randomUUID();
        const expiresAt = created + ttlMs;
        const timer = setTimeout(() => release(stage), expiresAt - Date.now());
        timer.unref();
        const stage: Stage = { owner, created, stageId, scope: info, confirmedSessionId: info.sessionId, index, source: pending, lifetime: new AbortController(), timer, busy: false };
        stages.set(stageId, stage);
        pending = undefined;
        createdStage = stage;
        return res.json({ stageId, expiresAt, durationMs: index.durationMs, frames });
      }
      const ref = action === 'commit' ? commit.parse(req.body) : samples.parse(req.body);
      const stage = stages.get(ref.stageId);
      if (!stage || !matches(stage, ref, owner)) throw expired();
      if (stage.created + ttlMs <= Date.now()) {
        release(stage);
        throw expired();
      }
      if (stage.busy) throw busy();
      active = stage;
      active.busy = true;
      signal = AbortSignal.any([signal, stage.lifetime.signal]);
      if ('confirmedSessionId' in ref) return res.json(await save(stage, ref.confirmedSessionId, deps, signal, recheck));
      if (stage.confirmedSessionId) await confirmDestination(deps, signal, stage.scope, stage.confirmedSessionId, stage.created);
      const frames = await media.extract(stage.source, stage.index, signal, ref.timesMs);
      await recheck();
      return res.json({ stageId: stage.stageId, expiresAt: stage.created + ttlMs, durationMs: stage.index.durationMs, frames });
    } catch (error) {
      if (createdStage) release(createdStage);
      if (res.destroyed || res.headersSent) return;
      const failure = signal.aborted ? (signal.reason instanceof VideoError ? signal.reason : new VideoError(504, 'timeout'))
        : error instanceof VideoError ? error : error instanceof z.ZodError ? invalid() : unavailable();
      return res.status(failure.status).json({ code: failure.message });
    } finally {
      if (counted) running--;
      if (active) {
        active.busy = false;
        if (active.lifetime.signal.aborted) await active.source.close();
      }
      await pending?.close();
    }
  };
  const json = deps.express.json({ limit: '16kb', inflate: false });
  const parse: RequestHandler = (req, res, next) => json(req, res, (error) => {
    if (!error) return next();
    res.setHeader('Cache-Control', 'no-store');
    res.status(400).json({ code: 'invalid' });
  });
  app.get(`${api}/capability`, route('capability'));
  app.post(`${api}/stage`, route('stage'));
  app.post(`${api}/extract`, parse, route('extract'));
  app.post(`${api}/commit`, parse, route('commit'));
  app.post(`${api}/release`, parse, route('release'));
  app.use(api, (_req, res) => res.status(404).json({ code: 'invalid' }));
  return { close() { shutdown.abort(); clear(); } };
}
