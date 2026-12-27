/** A fake YouTube on this computer, and a tubepost server that talks to it. Nothing goes to the internet. */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {after} from 'node:test';
import {SignInError} from '../src/auth.js';
import {loadConfig} from '../src/config.js';
import {Jobs} from '../src/jobs.js';
import {createServer} from '../src/server.js';
import {createWorker} from '../src/worker.js';
import {createYouTube} from '../src/youtube.js';

const cleanup: (() => unknown)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f(); });

type Any = Record<string, any>;
export interface Fake {
  base: string;
  videos: Record<string, Any>;
  playlists: Record<string, Any>;
  items: Any[];
  thumbs: Record<string, Buffer>;
  captions: Record<string, string>;
  calls: string[];
  sessions: Record<string, Any>;
  /** make a call fail: [status, reason], or 'drop' to cut the connection */
  fail?: (call: string) => [number, string] | 'drop' | undefined;
  /** cut the connection once, after this many bytes of a piece */
  cutOnce?: number;
  /** receive everything, then lose the answer once */
  loseReplyOnce?: boolean;
  uploadStatus: string;
  rejectionReason?: string;
}

export const fakeYouTube = async (): Promise<Fake> => {
  const y: Fake = {base: '', videos: {}, playlists: {}, items: [], thumbs: {}, captions: {}, calls: [], sessions: {}, uploadStatus: 'processed'};
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://x');
    const chunks: Buffer[] = [];
    try { for await (const c of req) chunks.push(c as Buffer); } catch { return; }
    let b = Buffer.concat(chunks);
    const name = `${req.method} ${u.pathname.replace(/^\/(upload\/)?youtube\/v3\//, '')}`;
    y.calls.push(name);
    const json = (code: number, j: unknown, h = {}) => { res.writeHead(code, {'content-type': 'application/json', ...h}); res.end(JSON.stringify(j)); };
    const err = (code: number, reason: string) => json(code, {error: {message: reason, errors: [{reason}]}});
    if (!req.headers.authorization) return err(401, 'authError');
    const forced = y.fail?.(name);
    if (forced === 'drop') return req.socket.destroy();
    if (forced) return err(...forced);
    if (name === 'GET channels') return json(200, {items: [{id: 'CH', snippet: {title: 'Test'}}]});
    if (name === 'POST videos') {
      const id = `s${Object.keys(y.sessions).length}`;
      y.sessions[id] = {meta: JSON.parse(b.toString()), notify: u.searchParams.get('notifySubscribers'), size: Number(req.headers['x-upload-content-length']), got: Buffer.alloc(0)};
      return json(200, {}, {location: `${y.base}/session/${id}`});
    }
    if (u.pathname.startsWith('/session/')) {
      const s = y.sessions[u.pathname.split('/')[2]];
      if (!s) return err(404, 'notFound');
      if (s.video) return json(200, {id: s.video});
      if (b.length) {
        const from = Number(/bytes (\d+)-/.exec(req.headers['content-range']!)![1]);
        if (from !== s.got.length) return err(400, 'wrongOffset');
        const cut = y.cutOnce;
        if (cut) { b = b.subarray(0, cut); y.cutOnce = undefined; }
        s.got = Buffer.concat([s.got, b]);
        if (cut) return req.socket.destroy();
      }
      if (s.got.length < s.size) return json(308, {}, s.got.length ? {range: `bytes=0-${s.got.length - 1}`} : {});
      s.video = `vid${Object.keys(y.videos).length + 1}`;
      y.videos[s.video] = {...s.meta, notify: s.notify, data: s.got.toString()};
      if (y.loseReplyOnce) { y.loseReplyOnce = false; return req.socket.destroy(); }
      return json(201, {id: s.video});
    }
    const q = (k: string) => u.searchParams.get(k)!;
    if (name === 'GET videos') {
      const v = y.videos[q('id')];
      return json(200, {items: v ? [{status: {...v.status, uploadStatus: y.uploadStatus, rejectionReason: y.rejectionReason}}] : []});
    }
    if (name === 'POST thumbnails/set') { y.thumbs[q('videoId')] = b; return json(200, {}); }
    if (name === 'POST captions') { y.captions[/"videoId":"(\w+)"/.exec(b.toString())![1]] = b.toString(); return json(200, {}); }
    if (name === 'GET playlists') return json(200, {items: Object.entries(y.playlists).map(([id, p]) => ({id, ...p}))});
    if (name === 'POST playlists') { const id = `pl${Object.keys(y.playlists).length + 1}`; y.playlists[id] = JSON.parse(b.toString()); return json(200, {id}); }
    if (name === 'GET playlistItems') return json(200, {items: y.items.filter((i) => i.playlistId === q('playlistId') && i.resourceId.videoId === q('videoId'))});
    if (name === 'POST playlistItems') { y.items.push(JSON.parse(b.toString()).snippet); return json(200, {}); }
    return err(404, `unexpected ${name}`);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  y.base = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  return y;
};

export const KEY = 'test-key-that-is-long-enough';
export const JPG = Buffer.from('ffd8ffe000104a46494600', 'hex');
export type Form = Record<string, string | string[] | {data: string | Buffer; name: string; type?: string}>;
export const VIDEO = {data: 'the whole video', name: 'My clip.mp4', type: 'video/mp4'};
export const BASIC: Form = {video: VIDEO, title: 'Hello', madeForKids: 'false'};

export const tempHome = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tubepost-'));
  cleanup.push(() => fs.rmSync(home, {recursive: true, force: true}));
  return home;
};

export const setup = async ({env = {}, home = tempHome(), y, chunk = 4, start = '2027-01-01T00:00:00Z'}: {env?: Record<string, string>; home?: string; y?: Fake; chunk?: number; start?: string} = {}) => {
  y ??= await fakeYouTube();
  const clock = {now: new Date(start), signedIn: true};
  const now = () => new Date(clock.now);
  const config = loadConfig({TUBEPOST_HOME: home, ...env});
  const jobs = new Jobs(home, now);
  const yt = createYouTube({getToken: async () => { if (!clock.signedIn) throw new SignInError('Not signed in'); return 'fake'; }, base: y.base, wait: async () => {}, chunk});
  const worker = createWorker({config, jobs, yt, now, log: {info() {}, warn() {}}});
  const app = await createServer({config, apiKey: KEY, jobs, yt, worker, version: 'test', now});
  let closed = false;
  const close = async () => { if (closed) return; closed = true; await app.close(); jobs.close(); };
  cleanup.push(close);

  const headers = {authorization: `Bearer ${KEY}`};
  const request = async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) => {
    const r = await app.inject({method, url, headers, ...(payload && {payload})});
    return {code: r.statusCode, body: r.json() as Any};
  };
  const post = async (form: Form, extra: Record<string, string> = {}) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(form)) {
      if (typeof v === 'string') fd.append(k, v);
      else if (Array.isArray(v)) v.forEach((x) => fd.append(k, x));
      else fd.append(k, new Blob([new Uint8Array(Buffer.from(v.data as string))], {type: v.type ?? 'application/octet-stream'}), v.name);
    }
    const r = new Response(fd);
    const res = await app.inject({method: 'POST', url: '/v1/videos', headers: {...headers, 'content-type': r.headers.get('content-type')!, ...extra}, payload: Buffer.from(await r.arrayBuffer())});
    return {code: res.statusCode, body: res.json() as Any};
  };
  /** let the worker do everything it can do right now */
  const run = async () => { for (let i = 0; i < 50 && await worker.tick(); i++); };
  const job = async (id: string) => (await request('GET', `/v1/jobs/${id}`)).body;
  const pass = (minutes: number) => { clock.now = new Date(clock.now.getTime() + minutes * 60e3); };
  return {y, clock, config, jobs, worker, app, home, request, post, run, job, pass, close};
};
