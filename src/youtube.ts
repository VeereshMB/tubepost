/** The few YouTube Data API v3 calls tubepost needs. None of them deletes or edits existing videos. */
import fs from 'node:fs';
import type {GetToken} from './auth.js';

const WAIT = ['quotaExceeded', 'dailyLimitExceeded', 'rateLimitExceeded', 'userRateLimitExceeded', 'uploadLimitExceeded', 'uploadRateLimitExceeded', 'youtubeSignupRequired', 'accessNotConfigured', 'insufficientPermissions'];

export class YouTubeError extends Error {
  constructor(readonly status: number, readonly reason: string | undefined, message: string) {
    super(`YouTube: ${message}${reason ? ` (${reason})` : ''}`);
  }
  /** nothing is wrong with this video; the same request can work later */
  get wait() { return this.status === 401 || this.status === 429 || WAIT.includes(this.reason ?? ''); }
  get quota() { return ['quotaExceeded', 'dailyLimitExceeded', 'uploadLimitExceeded'].includes(this.reason ?? ''); }
}
/** The upload address vanished after all data was sent, so the video may or may not be on the channel */
export class MaybeUploadedError extends Error {}

const toError = async (r: Response) => {
  let j: {error?: {message?: string; errors?: {reason?: string}[]}} | undefined;
  try { j = JSON.parse(await r.text()); } catch { /* not JSON */ }
  return new YouTubeError(r.status, j?.error?.errors?.[0]?.reason, (j?.error?.message ?? `HTTP ${r.status}`).replace(/<[^>]+>/g, ''));
};
export const isPlaylistId = (s: string) => /^PL[\w-]{8,}$/.test(s);

export interface UploadSession { uri: string; lastSent?: boolean }
export interface UploadOptions {
  file: string;
  body: Record<string, unknown>;
  notifySubscribers: boolean;
  session?: UploadSession;
  /** false = only check whether the saved upload had finished; don't send more */
  resume?: boolean;
  signal?: AbortSignal;
  saveSession: (s: UploadSession | undefined) => void;
  progress: (bytes: number) => void;
}
export interface YouTubeOptions {
  getToken: GetToken;
  base?: string;
  wait?: (ms: number) => Promise<unknown>;
  /** must be a multiple of 256 KiB */
  chunk?: number;
}
type Item = Record<string, any>;

export const createYouTube = ({getToken, base = 'https://www.googleapis.com', wait = (ms) => new Promise((r) => setTimeout(r, ms)), chunk = 64 * 1024 ** 2}: YouTubeOptions) => {
  const send = async (url: string, opt: RequestInit & {headers?: Record<string, string>} = {}, {retry = false, ms = 120e3, signal}: {retry?: boolean; ms?: number; signal?: AbortSignal} = {}) => {
    for (let n = 0, fresh = false; ; n++) {
      signal?.throwIfAborted();
      const token = await getToken(fresh);
      let r: Response;
      try {
        r = await fetch(url, {...opt, headers: {...opt.headers, authorization: `Bearer ${token}`}, signal: AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])])});
      } catch (err) {
        signal?.throwIfAborted();
        if (!retry || n >= 4) throw err;
        await wait(2000 * 2 ** n);
        continue;
      }
      if (r.status === 401 && !fresh) { fresh = true; continue; }
      if (r.status >= 500 && retry && n < 4) { await wait(2000 * 2 ** n); continue; }
      return r;
    }
  };
  const call = async (method: string, resource: string, query: Record<string, string>, body?: unknown): Promise<Item> => {
    const r = await send(`${base}/youtube/v3/${resource}?${new URLSearchParams(query)}`, {
      method, ...(body ? {body: JSON.stringify(body), headers: {'content-type': 'application/json; charset=UTF-8'}} : {}),
    }, {retry: method === 'GET'}); // a repeated create could make a duplicate, so only reads are retried
    if (!r.ok) throw await toError(r);
    return r.json() as Promise<Item>;
  };

  const channel = async () => {
    const c = (await call('GET', 'channels', {part: 'snippet', mine: 'true'})).items?.[0];
    if (!c) throw new YouTubeError(400, 'youtubeSignupRequired', 'this Google account has no YouTube channel');
    return {id: c.id as string, title: c.snippet.title as string};
  };

  /**
   * Resumable upload in pieces. The upload address is saved between runs, and a continued upload first asks
   * YouTube how much it has (maybe all of it), so the same file is not uploaded twice.
   * Returns undefined only with resume: false, when the saved upload had not finished.
   */
  const upload = async (o: UploadOptions): Promise<string | undefined> => {
    const {size} = fs.statSync(o.file);
    const blob = await fs.openAsBlob(o.file);
    let session = o.session;
    let from: number | null = session ? null : 0; // null = ask YouTube how far it got
    let fails = 0, best = 0;
    const start = async () => {
      const r = await send(`${base}/upload/youtube/v3/videos?${new URLSearchParams({uploadType: 'resumable', part: Object.keys(o.body).join(','), notifySubscribers: String(o.notifySubscribers)})}`, {
        method: 'POST', body: JSON.stringify(o.body),
        headers: {'content-type': 'application/json; charset=UTF-8', 'x-upload-content-length': String(size), 'x-upload-content-type': 'application/octet-stream'},
      }, {retry: true, signal: o.signal}); // safe: an unused upload address creates nothing
      if (!r.ok) throw await toError(r);
      const uri = r.headers.get('location');
      if (!uri) throw new Error('YouTube gave no upload address');
      o.saveSession(session = {uri});
      return session;
    };
    for (;;) {
      if (!session) {
        if (o.resume === false) return;
        session = await start();
        from = 0;
      }
      let r: Response | undefined;
      try {
        if (from === null) {
          r = await send(session.uri, {method: 'PUT', headers: {'content-range': `bytes */${size}`}}, {signal: o.signal});
        } else {
          const end = Math.min(from + chunk, size);
          if (end === size && !session.lastSent) o.saveSession(session = {...session, lastSent: true});
          r = await send(session.uri, {method: 'PUT', body: blob.slice(from, end), headers: {'content-type': 'application/octet-stream', 'content-range': `bytes ${from}-${end - 1}/${size}`}}, {ms: 3600e3, signal: o.signal});
        }
        if (r.ok) {
          const {id} = await r.json() as {id?: string};
          if (!id) throw new Error('YouTube finished the upload without giving a video id');
          o.progress(size);
          return id;
        }
      } catch (err) {
        o.signal?.throwIfAborted();
        // sign-in problems and errors of our own are not connection problems
        if (!(err instanceof TypeError || (err as Error).name === 'TimeoutError') || ++fails > 6) throw err;
        r = undefined;
      }
      if (r?.status === 308) {
        const m = /bytes=0-(\d+)/.exec(r.headers.get('range') ?? '');
        from = m ? Number(m[1]) + 1 : 0;
        await r.body?.cancel();
        if (o.resume === false) { o.saveSession(undefined); return; }
        if (from > best) { best = from; fails = 0; o.progress(from); } else if (++fails > 6) throw new Error('The upload is not moving forward');
        continue;
      }
      if (r && [404, 410].includes(r.status)) {
        const sent = session.lastSent;
        o.saveSession(session = undefined);
        if (sent) throw new MaybeUploadedError('YouTube lost the upload after all data was sent. Check YouTube Studio: if the video is not there, retry this job.');
        if (++fails > 6) throw await toError(r);
        continue;
      }
      if (r && r.status < 500 && r.status !== 429) {
        const err = await toError(r);
        if (!err.wait) o.saveSession(undefined);
        throw err;
      }
      if (r && ++fails > 6) throw await toError(r);
      await wait(Math.min(60e3, 2000 * 2 ** fails));
      from = null;
    }
  };

  const video = async (id: string) => {
    const v = (await call('GET', 'videos', {part: 'status,processingDetails', id})).items?.[0];
    return v && {
      upload: v.status.uploadStatus as string,
      why: (v.status.rejectionReason ?? v.status.failureReason) as string | undefined,
      privacy: v.status.privacyStatus as string,
      publishAt: v.status.publishAt as string | undefined,
    };
  };
  const setThumbnail = async (videoId: string, file: string, type: string) => {
    const r = await send(`${base}/upload/youtube/v3/thumbnails/set?${new URLSearchParams({videoId, uploadType: 'media'})}`,
      {method: 'POST', body: await fs.openAsBlob(file), headers: {'content-type': type}}, {retry: true});
    if (!r.ok) throw await toError(r);
  };
  const addCaptions = async (videoId: string, file: string, language: string) => {
    const b = `tubepost-${crypto.randomUUID()}`;
    const r = await send(`${base}/upload/youtube/v3/captions?${new URLSearchParams({part: 'snippet', uploadType: 'multipart'})}`, {
      method: 'POST', headers: {'content-type': `multipart/related; boundary=${b}`},
      body: new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({snippet: {videoId, language, name: ''}})}\r\n--${b}\r\nContent-Type: application/octet-stream\r\n\r\n`, fs.readFileSync(file), `\r\n--${b}--\r\n`]),
    });
    if (!r.ok && r.status !== 409) throw await toError(r); // 409 = these captions are already there
  };

  const created = new Map<string, string>(); // new playlists take a while to show up in the list
  /** the id for a playlist name or id; undefined when it is not on the channel */
  const playlistId = async (title: string, create: boolean): Promise<string | undefined> => {
    if (isPlaylistId(title)) return title;
    if (created.has(title)) return created.get(title);
    let pageToken: string | undefined;
    do {
      const j = await call('GET', 'playlists', {part: 'snippet', mine: 'true', maxResults: '50', ...(pageToken && {pageToken})});
      const p = j.items?.find((i: Item) => i.snippet.title === title);
      if (p) return p.id;
      pageToken = j.nextPageToken;
    } while (pageToken);
    if (!create) return;
    const {id} = await call('POST', 'playlists', {part: 'snippet,status'}, {snippet: {title}, status: {privacyStatus: 'public'}});
    created.set(title, id);
    return id;
  };
  const addToPlaylist = async (videoId: string, id: string) => {
    let there: unknown[] = [];
    try {
      there = (await call('GET', 'playlistItems', {part: 'id', playlistId: id, videoId})).items ?? [];
    } catch (err) {
      if (!(err instanceof YouTubeError && ['videoNotFound', 'playlistNotFound'].includes(err.reason ?? ''))) throw err; // brand new, not visible yet
    }
    if (!there.length) await call('POST', 'playlistItems', {part: 'snippet'}, {snippet: {playlistId: id, resourceId: {kind: 'youtube#video', videoId}}});
  };
  return {channel, upload, video, setThumbnail, addCaptions, playlistId, addToPlaylist};
};
export type YouTube = ReturnType<typeof createYouTube>;
