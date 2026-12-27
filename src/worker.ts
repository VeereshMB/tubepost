/** Works through the jobs one at a time: upload, then thumbnail, captions and playlists, then YouTube's own check. */
import path from 'node:path';
import {SignInError} from './auth.js';
import type {Config} from './config.js';
import type {Job, Jobs, Status} from './jobs.js';
import {nextSlot, quotaReset} from './schedule.js';
import {MaybeUploadedError, YouTubeError, type YouTube} from './youtube.js';

const MINUTE = 60e3;
const MAX_ATTEMPTS = 6;
type Log = {info: (o: object, m: string) => void; warn: (o: object, m: string) => void};

/** Something only the user can fix */
class JobError extends Error {}

export const freeSlot = (c: Config, jobs: Jobs, timezone: string, now: Date, except?: string) =>
  nextSlot({times: c.publishTimes, everyDays: c.everyDays, minHoursAhead: c.minHoursAhead, timezone}, jobs.takenTimes(except), now).toISOString();

const requestBody = ({details: d}: Job) => ({
  snippet: {
    title: d.title, description: d.description, categoryId: d.category,
    ...(d.tags.length && {tags: d.tags}),
    ...(d.language && {defaultLanguage: d.language, defaultAudioLanguage: d.language}),
  },
  status: {
    privacyStatus: d.visibility === 'schedule' ? 'private' : d.visibility,
    ...(d.publishAt && {publishAt: d.publishAt}),
    selfDeclaredMadeForKids: d.madeForKids,
    ...(d.containsSyntheticMedia !== undefined && {containsSyntheticMedia: d.containsSyntheticMedia}),
  },
});

export const createWorker = ({config, jobs, yt, log, now = () => new Date()}: {config: Config; jobs: Jobs; yt: YouTube; log: Log; now?: () => Date}) => {
  const stop = new AbortController();
  const later = (ms: number) => new Date(now().getTime() + ms).toISOString();

  const upload = async (job: Job) => {
    const d = job.details;
    const file = path.join(jobs.folder(job.id), job.files.video);
    const send = (resume: boolean) => yt.upload({
      file, body: requestBody(job), notifySubscribers: d.notifySubscribers, session: job.session, resume, signal: stop.signal,
      saveSession: (s) => { job.session = s && {...s, publishAt: job.session?.publishAt ?? d.publishAt}; jobs.save(job); },
      progress: (n) => { job.uploaded = n; jobs.save(job); },
    });
    const passed = () => !!d.publishAt && new Date(d.publishAt) <= now();
    // An upload keeps the publish time it was started with. If that no longer fits, use it only if it had already finished.
    if (job.session && (passed() || job.session.publishAt !== d.publishAt)) {
      const startedWith = job.session.publishAt;
      job.videoId = await send(false);
      if (job.videoId && startedWith !== d.publishAt) {
        job.warnings.push(`The upload had already finished with publish time ${startedWith}. Change it in YouTube Studio if needed.`);
        d.publishAt = startedWith;
      }
      if (!job.videoId) job.uploaded = 0;
    }
    if (!job.videoId) {
      if (passed()) {
        if (!job.autoSlot) throw new JobError('The publish time passed before the upload started. Retry with a new publishAt.');
        d.publishAt = freeSlot(config, jobs, d.timezone, now(), job.id);
      }
      job.videoId = await send(true);
    }
    job.session = undefined;
    jobs.save(job);
    log.info({job: job.id, videoId: job.videoId}, 'uploaded');
  };

  /** Extras never undo a good upload: if YouTube refuses one, the job goes on with a warning */
  const extra = async (job: Job, name: string, what: string, run: () => Promise<unknown>) => {
    if (job.steps.includes(name)) return;
    try {
      await run();
    } catch (err) {
      if (!(err instanceof JobError || (err instanceof YouTubeError && !err.wait && err.status < 500))) throw err;
      job.warnings.push(`${what}: ${err.message}`);
    }
    job.steps.push(name);
    jobs.save(job);
  };

  const finish = async (job: Job) => {
    const {files, details: d} = job;
    const id = job.videoId!;
    const at = (f: string) => path.join(jobs.folder(job.id), f);
    if (files.thumbnail) await extra(job, 'thumbnail', 'Thumbnail not set', () => yt.setThumbnail(id, at(files.thumbnail!), files.thumbnail!.endsWith('.png') ? 'image/png' : 'image/jpeg'));
    if (files.captions) await extra(job, 'captions', 'Captions not added', () => yt.addCaptions(id, at(files.captions!), d.language!));
    for (const p of d.playlists) {
      await extra(job, `playlist:${p}`, `Not added to playlist "${p}"`, async () => {
        const playlist = await yt.playlistId(p, d.createPlaylists);
        if (!playlist) throw new JobError('there is no such playlist on the channel (send createPlaylists=true to create it)');
        await yt.addToPlaylist(id, playlist);
      });
    }
  };

  const check = async (job: Job) => {
    const v = await yt.video(job.videoId!);
    if (!v) throw new JobError('The video is no longer on YouTube');
    if (['rejected', 'failed', 'deleted'].includes(v.upload)) throw new JobError(`YouTube ${v.upload} the video${v.why ? `: ${v.why}` : ''}`);
    const waited = now().getTime() - new Date(job.processingSince!).getTime();
    if (v.upload !== 'processed') {
      if (waited < 24 * 60 * MINUTE) { job.nextAt = later(waited < 10 * MINUTE ? MINUTE / 2 : 10 * MINUTE); return; }
      job.warnings.push('YouTube was still processing the video after 24 hours. Check it in YouTube Studio.');
    }
    const at = job.details.publishAt;
    if (at && new Date(at) > now() && v.privacy === 'private' && !v.publishAt) job.warnings.push('YouTube did not keep the publish time, so the video stays private. Set it in YouTube Studio.');
    job.status = 'done';
    job.nextAt = undefined;
  };

  const work = async (job: Job) => {
    try {
      job.error = undefined;
      if (!job.videoId) {
        job.status = 'uploading';
        jobs.save(job);
        await upload(job);
      }
      if (!job.processingSince) {
        job.status = 'finishing';
        jobs.save(job);
        await finish(job);
        job.processingSince = now().toISOString();
      }
      job.status = 'processing';
      await check(job);
      job.attempts = 0;
    } catch (err) {
      if (stop.signal.aborted) return; // saved as it is; the next start continues
      const e = err as Error;
      job.error = e.message;
      const yterr = err instanceof YouTubeError ? err : undefined;
      if (err instanceof SignInError || yterr?.wait) {
        job.status = 'waiting';
        job.nextAt = yterr?.quota ? quotaReset(now()).toISOString() : later(yterr ? 15 * MINUTE : MINUTE);
      } else if (err instanceof JobError || err instanceof MaybeUploadedError || (yterr && yterr.status < 500) || ++job.attempts >= MAX_ATTEMPTS) {
        job.status = 'failed';
        job.nextAt = undefined;
      } else {
        job.status = 'waiting';
        job.nextAt = later(MINUTE * 2 ** (job.attempts - 1));
      }
      log.warn({job: job.id, status: job.status, next: job.nextAt}, job.error);
    }
    jobs.save(job);
    if ((job.status as Status) === 'done') {
      jobs.removeFiles(job.id);
      log.info({job: job.id, videoId: job.videoId}, 'done');
    }
  };

  /** Does one piece of work. False when there is nothing to do right now. */
  const tick = async () => {
    const job = jobs.next();
    if (!job) return false;
    await work(job);
    return true;
  };

  let wake = () => {};
  let running: Promise<void> | undefined;
  const loop = async () => {
    while (!stop.signal.aborted) {
      let busy = false;
      try { busy = await tick(); } catch (err) { log.warn({err}, 'worker problem, trying again'); }
      if (!busy && !stop.signal.aborted) await new Promise<void>((ok) => { const t = setTimeout(ok, 5000); wake = () => { clearTimeout(t); ok(); }; });
    }
  };
  return {
    tick,
    start: () => { running ??= loop(); },
    /** look for work now instead of at the next check */
    wake: () => wake(),
    stop: async () => { stop.abort(); wake(); await running; },
  };
};
export type Worker = ReturnType<typeof createWorker>;
