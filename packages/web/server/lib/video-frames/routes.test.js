import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { createUiAuth } from '../ui-auth/ui-auth.js';
import { createTunnelAuth } from '../tunnels/tunnel-auth.js';
import { createApiAuthGate } from '../server-frame/api-auth-gate.js';
import { consumeRelayProof, relayProofHeaders } from '../relay/provenance.js';
import { localVideoRuntime, videoFrameAccess, videoOwner } from './access.js';
import { registerVideoFrameRoutes } from './routes.js';
import { available } from './media.js';

const disposers = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (disposers.length) await disposers.pop()();
});

const api = '/api/video-frames';
const filename = 'Café 01.mp4';
const body = Buffer.from('synthetic media fixture');
const sample = { requestedMs: 100, ms: 100, url: 'data:image/jpeg;base64,/9j/2Q==' };
const scope = { draftId: 'draft-A', directory: '/chats/2026-12-24/abc', sessionId: null, clipId: '1234-clip' };
const media = () => ({
  available: vi.fn(async () => true),
  inspect: vi.fn(async () => ({ durationMs: 1000 })),
  extract: vi.fn(async () => [sample]),
});

async function stand(options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'oc-video-test-'));
  disposers.push(() => rm(root, { force: true, recursive: true }));
  const app = express();
  const processOwner = {};
  const deps = {
    express, runtime: () => processOwner, owner: async () => 'browser',
    session: vi.fn(async (id) => ({ id, location: { directory: scope.directory }, time: { created: Date.now() } })),
    tempDirectory: async () => root, media: media(), ...options,
  };
  const service = registerVideoFrameRoutes(app, deps);
  disposers.push(() => service.close());
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  disposers.push(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const capability = () => request(origin).get(`${api}/capability`).expect('Cache-Control', 'no-store');
  const { runtimeId } = (await capability()).body;
  const target = { ...scope, runtimeId };
  const post = (action, payload) => request(origin).post(`${api}/${action}`).send(payload);
  const stage = (changes = {}, data = body) => request(origin).post(`${api}/stage`)
    .set('Content-Type', 'application/octet-stream')
    .set('X-OpenChamber-Video', encodeURIComponent(JSON.stringify({ ...target, filename, size: data.length, ...changes })))
    .send(data);
  const start = async (changes = {}) => {
    const result = await stage(changes).expect(200);
    return { ...target, ...changes, stageId: result.body.stageId };
  };
  return { root, deps, origin, capability, post, stage, start, target, service };
}

describe('video frame access', () => {
  it('checks live host trust before saving and stops serving clips on shutdown', async () => {
    const isTrusted = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const info = vi.fn();
    const access = videoFrameAccess({
      openCodeLifecycleState: { isOpenCodeReady: true, openCodeProcess: { exitCode: null, signalCode: null } },
      openCodeLifecycleRuntime: { sharesLocalFilesystem: () => true },
      skipStart: false,
      openCodeTrust: { isTrusted },
      openCodeSessionClient: () => ({
        session: { get: async ({ sessionID }) => ({ id: sessionID, location: { directory: scope.directory }, time: { created: Date.now() } }) },
        server: { info },
      }),
    }, { enabled: true, resolveAuthContext: async () => ({ type: 'session', token: 'fixture' }) }, {}, createTunnelAuth());
    const { root, start, post, service, capability } = await stand(access);
    info.mockResolvedValue({ paths: { tmp: root } });
    const payload = { ...await start(), confirmedSessionId: 'new-session' };
    await post('commit', payload).expect(503);
    expect(isTrusted).toHaveBeenCalledWith(scope.directory);
    expect(info).not.toHaveBeenCalled();
    const saved = (await post('commit', payload).expect(200)).body;
    service.close();
    await capability().expect(200, { available: false });
    expect(await readFile(saved.path)).toEqual(body);
  });

  it('requires an authenticated password session and rejects passwordless cookies', async () => {
    const password = randomUUID();
    const ui = createUiAuth({ password });
    const open = createUiAuth({});
    disposers.push(() => { ui.dispose(); open.dispose(); });
    const tunnel = createTunnelAuth();
    const app = express();
    app.post('/login', express.json(), ui.handleSessionCreate);
    app.use('/api', createApiAuthGate({ uiAuthController: ui, tunnelAuthController: tunnel }));
    const runtime = {};
    const service = registerVideoFrameRoutes(app, { express, runtime: () => runtime, owner: videoOwner(ui, {}, tunnel), media: media() });
    disposers.push(() => service.close());
    vi.useFakeTimers({ toFake: ['Date'] });
    disposers.push(() => vi.useRealTimers());
    const client = request.agent(app);
    await client.get(`${api}/capability`).expect(401);
    const login = await client.post('/login').set('Host', 'localhost:4040').send({ password }).expect(200);
    const cookie = login.headers['set-cookie'][0].split(';')[0];
    const second = await client.post('/login').set('Host', 'localhost:4040').send({ password }).expect(200);
    const otherCookie = second.headers['set-cookie'][0].split(';')[0];
    const resolve = videoOwner(ui, {}, tunnel);
    const who = (value) => resolve({ headers: { host: 'localhost:4040', cookie: value } });
    const firstOwner = await who(cookie);
    const secondOwner = await who(otherCookie);
    expect(Boolean(firstOwner && secondOwner && firstOwner !== secondOwner)).toBe(true);
    await client.get(`${api}/capability`).set('Host', 'localhost:4040').set('Cookie', cookie).expect(200)
      .expect(({ body }) => expect(body.available).toBe(true));
    expect(await videoOwner(open, {}, tunnel)({ headers: { cookie } })).toBeNull();
  });

  it('requires a verified mobile or browser client, rejects a revoked bearer even with a cookie and refuses relay requests', async () => {
    const ui = { enabled: true, resolveAuthContext: vi.fn() };
    const client = { id: 'device', clientKind: 'mobile', authMethod: 'pairing' };
    const clients = { authenticateBearerToken: vi.fn(async () => ({ ok: true, client })) };
    const owner = videoOwner(ui, clients, createTunnelAuth());
    const req = { headers: { authorization: `Bearer ${randomUUID()}`, cookie: 'fixture' } };
    expect(await owner(req)).toBe('client:device');
    client.clientKind = 'desktop';
    expect(await owner(req)).toBeNull();
    client.clientKind = 'browser';
    client.authMethod = 'open';
    expect(await owner(req)).toBeNull();
    client.authMethod = 'password';
    clients.authenticateBearerToken.mockResolvedValueOnce(null);
    expect(await owner(req)).toBeNull();
    expect(ui.resolveAuthContext).not.toHaveBeenCalled();
    Object.assign(req.headers, relayProofHeaders());
    consumeRelayProof(req);
    expect(await owner(req)).toBeNull();
  });

  it('rejects an external, shared, stopped, WSL or unavailable server and unavailable media sandbox', async () => {
    const state = { isOpenCodeReady: true, openCodeProcess: { exitCode: null, signalCode: null } };
    expect(localVideoRuntime(state, true, false)).toBe(state.openCodeProcess);
    for (const key of ['isExternalOpenCode', 'isRestartingOpenCode', 'isShuttingDown', 'useWslForOpencode']) {
      expect(localVideoRuntime({ ...state, [key]: true }, true, false)).toBeNull();
    }
    expect(localVideoRuntime(state, true, true)).toBeNull();
    expect(localVideoRuntime(state, false, false)).toBeNull();
    expect(localVideoRuntime({ ...state, openCodeProcess: null }, true, false)).toBeNull();
    const { deps, capability, stage } = await stand();
    deps.media.available.mockResolvedValue(false);
    await capability().expect(200, { available: false });
    await stage().expect(503);
    deps.owner = async () => null;
    await stage().expect(403);
    expect(deps.media.inspect).not.toHaveBeenCalled();
  });
});

describe('staged source lifecycle', () => {
  it('keeps the source private, confirms first Send and replays the committed result until released', async () => {
    const { root, post, start, deps } = await stand();
    const ref = await start();
    expect(await readdir(root)).toEqual([]);
    expect(deps.session).not.toHaveBeenCalled();
    const pin = await post('extract', { ...ref, timesMs: [100] }).expect(200);
    expect(pin.body.frames).toEqual([sample]);
    expect(deps.media.inspect).toHaveBeenCalledTimes(1);
    const payload = { ...ref, confirmedSessionId: 'new-session' };
    const first = (await post('commit', payload).expect(200)).body;
    await post('extract', { ...ref, timesMs: [100.125] }).expect(200);
    expect(path.basename(first.path)).toBe(filename);
    expect((await stat(first.path)).mode & 0o777).toBe(0o600);
    await post('commit', payload).expect(200, first);
    await post('commit', { ...payload, confirmedSessionId: 'different' }).expect(409);
    expect(await readdir(path.join(root, 'openchamber'))).toHaveLength(1);
    await post('release', ref).expect(200);
    await post('release', ref).expect(200);
    await post('extract', { ...ref, timesMs: [100] }).expect(410);
    expect(await readFile(first.path)).toEqual(body);
  });

  it('rejects another draft, clip, location, session, owner, runtime and stale references', async () => {
    const { post, start, deps, capability } = await stand();
    const ref = await start({ sessionId: 'existing' });
    const payload = { ...ref, confirmedSessionId: 'existing' };
    for (const field of ['draftId', 'clipId', 'sessionId', 'directory', 'runtimeId']) {
      const other = field === 'runtimeId' ? randomUUID() : field === 'directory' ? '/other' : 'other';
      await post('commit', { ...payload, [field]: other }).expect(410);
    }
    await post('commit', { ...payload, confirmedSessionId: 'other' }).expect(409);
    deps.owner = async () => 'other';
    await post('release', ref).expect(200);
    await post('commit', payload).expect(410);
    deps.owner = async () => 'browser';
    await post('extract', { ...ref, timesMs: [100] }).expect(200);
    const newRuntime = {};
    deps.runtime = () => newRuntime;
    expect((await capability()).body.runtimeId).not.toBe(ref.runtimeId);
    await post('commit', payload).expect(410);
    expect(deps.session).toHaveBeenCalledTimes(2);
  });

  it('rolls back a move during publication, rejects an older session and refuses replaced saved files', async () => {
    const { root, deps, post, start } = await stand();
    const payload = { ...await start(), confirmedSessionId: 'fresh' };
    const session = { id: 'fresh', location: { directory: scope.directory }, time: { created: Date.now() } };
    deps.session.mockResolvedValueOnce({ ...session, id: 'wrong' }).mockResolvedValueOnce({ ...session, time: { created: 1 } })
      .mockResolvedValueOnce(session).mockResolvedValueOnce({ ...session, location: { directory: '/previous' } });
    for (let i = 0; i < 3; i++) await post('commit', payload).expect(409);
    await post('commit', { ...payload, confirmedSessionId: 'another' }).expect(409);
    expect(await readdir(path.join(root, 'openchamber'))).toEqual([]);
    const saved = (await post('commit', payload).expect(200)).body;
    await writeFile(saved.path, 'replacement');
    await post('commit', payload).expect(409);
  });

  it('rejects arbitrary paths, remote destinations, over-budget files, malformed pins and expired clips', async () => {
    const { stage, post, start, deps } = await stand();
    for (const fields of [{ filename: '../test.mp4' }, { path: '/test.mp4' }, { directory: '/nodes/device/x' }, { directory: '/spaces/xyz' }]) {
      await stage(fields).expect(400);
    }
    await stage({ size: 100 * 1024 * 1024 + 1 }).expect(413);
    await stage({ size: 3 }).expect(400);
    expect(deps.media.inspect).not.toHaveBeenCalled();
    const ref = await start();
    for (const timesMs of [[], [-0.1], [86400000.1], [null], ['1'], Array(17).fill(1)]) await post('extract', { ...ref, timesMs }).expect(400);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1800001);
    await post('extract', { ...ref, timesMs: [0] }).expect(410);
  });

  it('cancels the active decoder on disconnect and releases the anonymous source', async () => {
    const { origin, deps, target } = await stand();
    const started = Promise.withResolvers();
    deps.media.inspect.mockImplementationOnce((file, signal) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
      started.resolve(file);
    }));
    const controller = new AbortController();
    const result = fetch(`${origin}${api}/stage`, { method: 'POST', signal: controller.signal, body,
      headers: { 'Content-Type': 'application/octet-stream', 'X-OpenChamber-Video': encodeURIComponent(JSON.stringify({ ...target, filename, size: body.length })) } });
    const file = await started.promise;
    const closed = new Promise((resolve) => file.once('close', resolve));
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    await closed;
    expect(deps.media.extract).not.toHaveBeenCalled();
  });

  it('serializes commits and cancels pending work on release', async () => {
    const { post, start, deps } = await stand();
    const ref = await start();
    const pending = Promise.withResolvers();
    deps.session.mockImplementationOnce((_, signal) => new Promise((_, reject) => {
      pending.resolve();
      signal.addEventListener('abort', () => reject(signal.reason));
    }));
    const payload = { ...ref, confirmedSessionId: 'new-session' };
    const saving = post('commit', payload).then((res) => res.status);
    await pending.promise;
    await post('commit', payload).expect(429);
    await post('release', ref).expect(200);
    expect(await saving).toBe(410);
  });

  it('retains the existing session and original bytes through a failed pin and a failed commit', async () => {
    const { deps, post, stage, target } = await stand();
    const source = Buffer.alloc(1024 * 1024 + 17, 'multi-chunk');
    const sessionId = 'already-created';
    const initial = await stage({ sessionId }, source).expect(200);
    const ref = { ...target, sessionId, stageId: initial.body.stageId };
    const pin = { ...ref, timesMs: [100] };
    deps.media.extract.mockRejectedValueOnce(new Error('temporary decoder failure'));
    await post('extract', pin).expect(503);
    await post('extract', pin).expect(200);
    const payload = { ...ref, confirmedSessionId: sessionId };
    deps.session.mockRejectedValueOnce(new Error('offline'));
    await post('commit', payload).expect(503);
    const saved = await post('commit', payload).expect(200);
    expect((await readFile(saved.body.path)).equals(source)).toBe(true);
    expect(deps.media.inspect).toHaveBeenCalledTimes(1);
  });

  it('closes all staged sources and refuses in-flight results when the host goes away', async () => {
    const { deps, start, service, post, capability } = await stand();
    const ref = await start();
    const file = deps.media.inspect.mock.calls[0][0];
    const closed = new Promise((resolve) => file.once('close', resolve));
    const started = Promise.withResolvers();
    deps.media.extract.mockImplementationOnce((_, __, signal) => new Promise((_, reject) => {
      started.resolve();
      signal.addEventListener('abort', () => reject(signal.reason));
    }));
    const result = post('extract', { ...ref, timesMs: [1] }).then((res) => res.status);
    await started.promise;
    service.close();
    await closed;
    expect(await result).toBeGreaterThanOrEqual(400);
    await capability().expect(200, { available: false });
  });
});

it('extracts the displayed VFR frame, respects rotation and audio tails, and keeps black frames', async (context) => {
  if (!await available()) return context.skip('Requires trusted Linux FFmpeg and Bubblewrap');
  const { root, stage, post, target } = await stand({ media: undefined });
  const ffmpeg = (...args) => execFileSync('/usr/bin/ffmpeg', ['-v', 'error', '-nostdin', ...args]);
  const input = path.join(root, 'synthetic.mp4');
  const rotated = path.join(root, 'rotated.mp4');
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=180x120:r=10:d=1', '-f', 'lavfi', '-i', 'anullsrc=d=3', '-vf',
    "select='eq(n,0)+eq(n,2)+eq(n,6)+eq(n,9)'", '-fps_mode', 'vfr', '-c:v', 'libx264', '-c:a', 'aac', input);
  ffmpeg('-display_rotation:v:0', '90', '-i', input, '-c', 'copy', rotated);
  const initial = (await stage({}, await readFile(rotated)).expect(200)).body;
  expect(initial.durationMs).toBeLessThan(1500);
  const ref = { ...target, stageId: initial.stageId };
  const { frames } = (await post('extract', { ...ref, timesMs: [599.999999, 600, 2700, 599] }).expect(200)).body;
  expect(frames.map((frame) => frame.ms)).toEqual([200, 600, 900, 200]);
  expect(frames[0].url).toEqual(frames[3].url);
  const expected = ffmpeg('-i', rotated, '-an', '-filter_threads', '1', '-vf', 'select=eq(n\\,1),scale=120:180',
    '-frames:v', '1', '-threads', '1', '-q:v', '3', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1');
  expect(Buffer.from(frames[0].url.split(',')[1], 'base64').equals(expected)).toBe(true);
  expect(frames[1].url).not.toEqual(frames[0].url);
  const black = path.join(root, 'black.mp4');
  ffmpeg('-f', 'lavfi', '-i', 'color=c=black:s=180x120:r=10:d=1', '-c:v', 'libx264', black);
  const response = await stage({ clipId: 'black' }, await readFile(black)).expect(200);
  expect(response.body.frames).toHaveLength(6);
  expect(new Set(response.body.frames.map((frame) => frame.url)).size).toBe(1);
  const webm = path.join(root, 'video.webm');
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=180x120:r=10:d=1', '-f', 'lavfi', '-i', 'anullsrc=d=2', '-c:v', 'libvpx-vp9', '-c:a', 'libopus', webm);
  const web = await stage({ clipId: 'webm', filename: 'video.webm' }, await readFile(webm)).expect(200);
  const video = await post('extract', { ...target, clipId: 'webm', stageId: web.body.stageId, timesMs: [0, 200, 1999] }).expect(200);
  expect(video.body.frames.map((frame) => frame.ms)).toEqual([0, 200, 900]);
  await stage({ clipId: 'invalid' }, Buffer.from('nonvideo')).expect(422, { code: 'unsupported_video' });
});

it.for([
  ['24', 24, '0'], ['30000/1001', 30000 / 1001, '0'], ['30', 30, '0'], ['60', 60, '0'], ['30', 30, '3.333333'],
])('pins the displayed picture at %s fps with a nonzero or zero origin (#%#)', async ([rate, fps, origin], context) => {
  if (!await available()) return context.skip('Requires trusted Linux FFmpeg and Bubblewrap');
  const { root, stage, post, target } = await stand({ media: undefined });
  const file = path.join(root, 'steps.mp4');
  const ffmpeg = (...args) => execFileSync('/usr/bin/ffmpeg', ['-v', 'error', '-nostdin', ...args]);
  ffmpeg('-f', 'lavfi', '-i', `color=black:s=96x64:r=${rate},geq=lum='16+N*12':cb=128:cr=128`,
    '-frames:v', '13', '-c:v', 'libx264', '-output_ts_offset', origin, file);
  const initial = (await stage({}, await readFile(file)).expect(200)).body;
  const timesMs = [0];
  const ordinals = [0];
  for (const step of [1, 2, 11, 12]) {
    const targetMs = step / fps * 1000;
    timesMs.push(targetMs - 0.000001, targetMs);
    ordinals.push(step - 1, step);
  }
  timesMs.push(1000);
  ordinals.push(12);
  const { frames } = (await post('extract', { ...target, stageId: initial.stageId, timesMs }).expect(200)).body;
  expect(frames.map((frame) => frame.requestedMs)).toEqual(timesMs);
  const expected = new Map();
  for (const n of new Set(ordinals)) {
    const bytes = ffmpeg('-i', file, '-filter_threads', '1', '-vf', `select=eq(n\\,${n}),scale=96:64`,
      '-frames:v', '1', '-threads', '1', '-q:v', '3', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1');
    expected.set(n, bytes.toString('base64'));
  }
  expect(new Set(expected.values()).size).toBe(expected.size);
  const pictures = [...expected];
  expect(frames.map(({ url }) => pictures.find(([, jpeg]) => `data:image/jpeg;base64,${jpeg}` === url)?.[0])).toEqual(ordinals);
  expect(frames.map(({ ms }) => ms)).toEqual(ordinals.map((n) => Math.ceil(n * 1000 / fps)));
});
