/** Jobs are kept in one SQLite file, so a restart continues where it stopped. */
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

export type Visibility = 'schedule' | 'private' | 'unlisted' | 'public';
/** waiting = stopped for a reason that passes (quota, sign-in, connection) and tried again by itself */
export type Status = 'queued' | 'uploading' | 'finishing' | 'processing' | 'waiting' | 'done' | 'failed' | 'cancelled';
export const STATUSES: Status[] = ['queued', 'uploading', 'finishing', 'processing', 'waiting', 'done', 'failed', 'cancelled'];

export interface VideoDetails {
  title: string;
  description: string;
  tags: string[];
  madeForKids: boolean;
  visibility: Visibility;
  publishAt?: string;
  timezone: string;
  category: string;
  language?: string;
  playlists: string[];
  createPlaylists: boolean;
  notifySubscribers: boolean;
  containsSyntheticMedia?: boolean;
}
export interface Job {
  id: string;
  status: Status;
  createdAt: string;
  updatedAt: string;
  details: VideoDetails;
  /** the publish time came from the default schedule, so it may move if the time passes */
  autoSlot: boolean;
  files: {video: string; thumbnail?: string; captions?: string};
  size: number;
  uploaded: number;
  videoId?: string;
  error?: string;
  warnings: string[];
  /** steps after the upload that are finished */
  steps: string[];
  attempts: number;
  /** when the worker looks at this job next */
  nextAt?: string;
  processingSince?: string;
  /** address of a started upload, with the publish time it was started with */
  session?: {uri: string; publishAt?: string; lastSent?: boolean};
}

export class Jobs {
  private db: DatabaseSync;
  constructor(readonly home: string, private now = () => new Date()) {
    fs.mkdirSync(this.uploads, {recursive: true, mode: 0o700});
    this.db = new DatabaseSync(path.join(home, 'jobs.sqlite'));
    try {
      // The exclusive lock keeps a second server from uploading the same jobs
      this.db.exec(`PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at TEXT NOT NULL, next_at TEXT, request_key TEXT UNIQUE, job TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS jobs_next ON jobs (next_at); COMMIT;`);
    } catch (err) {
      this.db.close();
      if (/locked/.test(String(err))) throw new Error(`Another tubepost server is already using ${home}`);
      throw err;
    }
    // left over from requests that never finished
    for (const d of fs.readdirSync(this.uploads)) if (!this.get(d)) this.removeFiles(d);
  }
  get uploads() { return path.join(this.home, 'uploads'); }
  folder(id: string) { return path.join(this.uploads, id); }
  removeFiles(id: string) { fs.rmSync(this.folder(id), {recursive: true, force: true}); }

  private read = (row: unknown) => row ? JSON.parse((row as {job: string}).job) as Job : undefined;
  add(job: Job, requestKey?: string) {
    this.db.prepare('INSERT INTO jobs VALUES (?, ?, ?, ?, ?, ?)').run(job.id, job.status, job.createdAt, job.nextAt ?? null, requestKey ?? null, JSON.stringify(job));
  }
  save(job: Job) {
    job.updatedAt = this.now().toISOString();
    this.db.prepare('UPDATE jobs SET status = ?, next_at = ?, job = ? WHERE id = ?').run(job.status, job.nextAt ?? null, JSON.stringify(job), job.id);
  }
  get(id: string) { return this.read(this.db.prepare('SELECT job FROM jobs WHERE id = ?').get(id)); }
  byRequestKey(key: string) { return this.read(this.db.prepare('SELECT job FROM jobs WHERE request_key = ?').get(key)); }
  list(status: Status | undefined, limit: number, offset: number) {
    const rows = status
      ? this.db.prepare('SELECT job FROM jobs WHERE status = ? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?').all(status, limit, offset)
      : this.db.prepare('SELECT job FROM jobs ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?').all(limit, offset);
    return rows.map((r) => this.read(r)!);
  }
  next() { return this.read(this.db.prepare('SELECT job FROM jobs WHERE next_at <= ? ORDER BY next_at, rowid LIMIT 1').get(this.now().toISOString())); }
  /** publish times in use; a failed or cancelled job gives its time back unless the video is already up */
  takenTimes(except?: string) {
    return this.db.prepare(`SELECT json_extract(job, '$.details.publishAt') AS t FROM jobs WHERE t IS NOT NULL AND id IS NOT ?
      AND (status NOT IN ('failed', 'cancelled') OR json_extract(job, '$.videoId') IS NOT NULL)`).all(except ?? null).map((r) => new Date(String((r as {t: string}).t)));
  }
  close() { this.db.close(); }
}
