import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {pipeline} from 'node:stream/promises';
import multipart from '@fastify/multipart';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, {type FastifyServerOptions} from 'fastify';
import {SignInError} from './auth.js';
import {CATEGORIES} from './categories.js';
import type {Config} from './config.js';
import {readFields, readPublishAt, VISIBILITIES} from './input.js';
import {STATUSES, type Job, type Jobs, type Status} from './jobs.js';
import {freeSlot, type Worker} from './worker.js';
import {YouTubeError, type YouTube} from './youtube.js';

const MB = 1024 ** 2;
const FILES = ['video', 'thumbnail', 'captions'];

class HttpError extends Error {
  constructor(readonly statusCode: number, message: string, readonly problems?: string[]) { super(message); }
}

/** What the API shows of a job; file locations and the upload address stay inside */
const view = (j: Job) => ({
  id: j.id,
  status: j.status,
  title: j.details.title,
  visibility: j.details.visibility,
  publishAt: j.details.publishAt ?? null,
  progress: j.videoId ? 100 : Math.floor((j.uploaded / j.size) * 100),
  videoId: j.videoId ?? null,
  url: j.videoId ? `https://youtu.be/${j.videoId}` : null,
  error: j.error ?? null,
  warnings: j.warnings,
  nextTryAt: j.status === 'waiting' ? j.nextAt ?? null : null,
  createdAt: j.createdAt,
  updatedAt: j.updatedAt,
});

const text = {type: 'string'} as const;
const maybe = {type: 'string', nullable: true} as const;
const jobSchema = {
  type: 'object',
  properties: {
    id: text, status: {type: 'string', enum: STATUSES}, title: text, visibility: text,
    publishAt: {...maybe, description: 'When the video goes public (UTC)'},
    progress: {type: 'integer', description: 'Upload progress in percent'},
    videoId: maybe, url: maybe, error: maybe, warnings: {type: 'array', items: text},
    nextTryAt: {...maybe, description: 'For waiting jobs: when it is tried again'},
    createdAt: text, updatedAt: text,
  },
};
const errorSchema = {type: 'object', properties: {error: text, problems: {type: 'array', items: text}}};
const errors = (...codes: number[]) => Object.fromEntries(codes.map((c) => [c, errorSchema]));
const idParam = {type: 'object', properties: {id: text}, required: ['id']};

const uploadSchema = {
  type: 'object',
  required: ['video', 'title', 'madeForKids'],
  properties: {
    video: {type: 'string', format: 'binary', description: 'The video file'},
    title: {type: 'string', maxLength: 100},
    madeForKids: {type: 'boolean', description: 'Is the video made for children? YouTube asks for this by law.'},
    description: {type: 'string', maxLength: 5000},
    tags: {type: 'string', description: 'Separated by commas; 500 characters in total'},
    visibility: {type: 'string', enum: VISIBILITIES, default: 'schedule'},
    publishAt: {type: 'string', description: 'Such as 2027-01-05T18:00 (in the timezone) or 2027-01-05T18:00:00+05:30. Default: the next free slot.'},
    timezone: {type: 'string', description: 'Such as Asia/Kolkata. Default: the server setting.'},
    category: {type: 'string', description: 'Name or number. Default: the server setting.'},
    language: {type: 'string', description: 'Language of the video, such as en. Needed with captions.'},
    playlists: {type: 'string', description: 'A playlist name or id. Repeat the field for more than one.'},
    createPlaylists: {type: 'boolean', default: false, description: 'Create playlists that do not exist yet, as public'},
    notifySubscribers: {type: 'boolean', default: true},
    containsSyntheticMedia: {type: 'boolean', description: 'Declare realistic content that is altered or made with AI'},
    thumbnail: {type: 'string', format: 'binary', description: 'JPEG or PNG'},
    captions: {type: 'string', format: 'binary', description: '.srt, .vtt or .sbv'},
  },
};

const start = (file: string) => {
  const fd = fs.openSync(file, 'r');
  try { const b = Buffer.alloc(8); fs.readSync(fd, b, 0, 8, 0); return b.toString('hex'); } finally { fs.closeSync(fd); }
};

export interface ServerOptions {
  config: Config;
  apiKey: string;
  jobs: Jobs;
  yt: YouTube;
  worker: Pick<Worker, 'wake'>;
  version: string;
  now?: () => Date;
  logger?: FastifyServerOptions['logger'];
}

export const createServer = async ({config, apiKey, jobs, yt, worker, version, now = () => new Date(), logger = false}: ServerOptions) => {
  const app = Fastify({logger});
  await app.register(multipart, {limits: {fileSize: config.maxFileBytes, files: FILES.length, fields: 200, fieldSize: 64 * 1024, parts: 210}});
  await app.register(swagger, {
    openapi: {
      info: {title: 'tubepost', version, description: 'Upload and schedule YouTube videos with one request.'},
      components: {securitySchemes: {key: {type: 'http', scheme: 'bearer', description: 'The API key; show it with "tubepost key"'}}},
    },
  });
  await app.register(swaggerUi, {routePrefix: '/docs'});

  app.setErrorHandler((err: Error & {statusCode?: number; code?: string; problems?: string[]}, req, reply) => {
    if (err.code === 'ENOSPC') return reply.code(507).send({error: 'The server has no disk space left'});
    const code = err.statusCode ?? 500;
    if (code >= 500) req.log.error(err);
    return reply.code(code).send({error: code >= 500 && !(err instanceof HttpError) ? 'Something went wrong; see the server log' : err.message, problems: err.problems});
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({error: 'Not found'}));

  app.get('/health', {schema: {summary: 'Is the server running? No key needed.', response: {200: {type: 'object', properties: {ok: {type: 'boolean'}, version: text}}}}}, async () => ({ok: true, version}));

  await app.register(async (api) => {
    const hash = (s: string) => crypto.createHash('sha256').update(s).digest();
    const expected = hash(apiKey);
    api.addHook('onRequest', async (req, reply) => {
      const given = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? req.headers['x-api-key'];
      if (typeof given === 'string' && crypto.timingSafeEqual(hash(given.trim()), expected)) return;
      reply.header('www-authenticate', 'Bearer').header('connection', 'close');
      throw new HttpError(401, 'Missing or wrong API key. Send it as "Authorization: Bearer <key>".');
    });
    api.addHook('onRoute', (r) => { r.schema = {...r.schema, security: [{key: []}]}; });

    api.post('/videos', {
      schema: {
        summary: 'Upload a video',
        description: 'Answers as soon as the file is received. The upload to YouTube runs in the background; follow it with GET /v1/jobs/{id}.',
        consumes: ['multipart/form-data'],
        headers: {type: 'object', properties: {'idempotency-key': {type: 'string', maxLength: 200, description: 'Any text that is unique to this video. Sending the same request again then returns the first job instead of uploading twice.'}}},
        body: uploadSchema,
        response: {202: jobSchema, 200: {...jobSchema, description: 'This Idempotency-Key was used before; this is its job'}, ...errors(400, 401, 413, 415)},
      },
      validatorCompiler: () => () => true, // the form is read as a stream below, so it is checked there
    }, async (req, reply) => {
      if (!req.isMultipart()) throw new HttpError(415, 'Send the request as multipart/form-data');
      const requestKey = (req.headers['idempotency-key'] as string | undefined)?.trim() || undefined;
      if (requestKey && requestKey.length > 200) throw new HttpError(400, 'Idempotency-Key is longer than 200 characters');
      const before = requestKey && jobs.byRequestKey(requestKey);
      if (before) { req.raw.resume(); return reply.code(200).send(view(before)); }

      const id = crypto.randomUUID();
      const dir = jobs.folder(id);
      fs.mkdirSync(dir, {recursive: true, mode: 0o700});
      try {
        const fields = new Map<string, string[]>();
        const files = new Map<string, {name: string; size: number}>();
        const problems: string[] = [];
        for await (const part of req.parts()) {
          if (part.type === 'field') {
            // empty file inputs and unchecked options of web forms arrive as empty fields
            if (part.valueTruncated) problems.push(`${part.fieldname} is too long`);
            else if (!(FILES.includes(part.fieldname) && part.value === '')) fields.set(part.fieldname, [...fields.get(part.fieldname) ?? [], String(part.value)]);
            continue;
          }
          const field = part.fieldname;
          if (!FILES.includes(field) || files.has(field)) {
            problems.push(FILES.includes(field) ? `${field} was sent more than once` : `unknown file "${field}"`);
            part.file.resume();
            continue;
          }
          const ext = path.extname(part.filename ?? '').toLowerCase();
          // our own names, never the sender's
          const name = field === 'captions' ? `captions${['.srt', '.vtt', '.sbv'].includes(ext) ? ext : ''}` : field;
          const file = path.join(dir, name);
          await pipeline(part.file, fs.createWriteStream(file, {mode: 0o600}));
          if (part.file.truncated) throw new HttpError(413, `${field} is larger than this server allows (TUBEPOST_MAX_FILE_GB)`);
          files.set(field, {name, size: fs.statSync(file).size});
          if (field === 'video' && !/^(video\/|application\/octet-stream$)/.test(part.mimetype)) problems.push(`video has the type ${part.mimetype}; send a video file`);
        }

        const read = readFields(fields, config, now());
        problems.push(...read.problems);
        const {details} = read;
        const video = files.get('video'), thumbnail = files.get('thumbnail'), captions = files.get('captions');
        if (!video) problems.unshift('video is required, as a file');
        for (const [field, f] of files) if (!f.size) problems.push(`${field} is empty`);
        if (thumbnail?.size) {
          const head = start(path.join(dir, thumbnail.name));
          const ext = head.startsWith('ffd8ff') ? '.jpg' : head === '89504e470d0a1a0a' ? '.png' : undefined;
          if (!ext) problems.push('thumbnail must be a JPEG or PNG image');
          else if (thumbnail.size > 50 * MB) problems.push('thumbnail is larger than 50 MB');
          else { fs.renameSync(path.join(dir, thumbnail.name), path.join(dir, thumbnail.name + ext)); thumbnail.name += ext; }
        }
        if (captions) {
          if (captions.name === 'captions') problems.push('captions must be a .srt, .vtt or .sbv file');
          if (captions.size > 100 * MB) problems.push('captions is larger than 100 MB');
          if (!details.language) problems.push('language is required with captions');
        }
        if (problems.length) throw new HttpError(400, problems.join('; '), problems);

        // from here to add() nothing waits, so two requests can't get the same slot
        const same = requestKey && jobs.byRequestKey(requestKey);
        if (same) { jobs.removeFiles(id); return reply.code(200).send(view(same)); }
        const autoSlot = details.visibility === 'schedule' && !details.publishAt;
        if (autoSlot) details.publishAt = freeSlot(config, jobs, details.timezone, now());
        const at = now().toISOString();
        const job: Job = {
          id, status: 'queued', createdAt: at, updatedAt: at, nextAt: at, details, autoSlot, size: video!.size, uploaded: 0,
          files: {video: video!.name, thumbnail: thumbnail?.name, captions: captions?.name}, warnings: [], steps: [], attempts: 0,
        };
        jobs.add(job, requestKey);
        worker.wake();
        return reply.code(202).header('location', `/v1/jobs/${id}`).send(view(job));
      } catch (err) {
        jobs.removeFiles(id);
        throw err;
      }
    });

    api.get<{Querystring: {status?: Status; limit: number; offset: number}}>('/jobs', {
      schema: {
        summary: 'List jobs, newest first',
        querystring: {type: 'object', properties: {status: {type: 'string', enum: STATUSES}, limit: {type: 'integer', minimum: 1, maximum: 100, default: 20}, offset: {type: 'integer', minimum: 0, default: 0}}},
        response: {200: {type: 'object', properties: {jobs: {type: 'array', items: jobSchema}}}, ...errors(400, 401)},
      },
    }, async (req) => ({jobs: jobs.list(req.query.status, req.query.limit, req.query.offset).map(view)}));

    const find = (id: string) => jobs.get(id) ?? (() => { throw new HttpError(404, 'There is no job with this id'); })();

    api.get<{Params: {id: string}}>('/jobs/:id', {
      schema: {summary: 'Status, progress and link of one job', params: idParam, response: {200: jobSchema, ...errors(401, 404)}},
    }, async (req) => view(find(req.params.id)));

    api.delete<{Params: {id: string}}>('/jobs/:id', {
      schema: {summary: 'Cancel a job that is not on YouTube yet', params: idParam, response: {200: jobSchema, ...errors(401, 404, 409)}},
    }, async (req) => {
      const job = find(req.params.id);
      if (job.videoId) throw new HttpError(409, 'The video is already on YouTube. Change or delete it in YouTube Studio.');
      if (job.status === 'uploading') throw new HttpError(409, 'The video is being uploaded right now. Delete it in YouTube Studio when it is done.');
      Object.assign(job, {status: 'cancelled', nextAt: undefined, session: undefined});
      jobs.save(job);
      jobs.removeFiles(job.id);
      return view(job);
    });

    api.post<{Params: {id: string}; Body?: {publishAt?: string} | null}>('/jobs/:id/retry', {
      schema: {
        summary: 'Try a failed or waiting job again now',
        params: idParam,
        body: {type: 'object', nullable: true, additionalProperties: false, properties: {publishAt: {type: 'string', description: 'A new publish time, for a scheduled video that is not on YouTube yet'}}},
        response: {202: jobSchema, ...errors(400, 401, 404, 409)},
      },
    }, async (req, reply) => {
      const job = find(req.params.id);
      if (job.status !== 'failed' && job.status !== 'waiting') throw new HttpError(409, `This job is ${job.status}; only failed or waiting jobs can be tried again`);
      const d = job.details;
      const wanted = req.body?.publishAt;
      if (wanted !== undefined) {
        if (job.videoId) throw new HttpError(409, 'The video is already on YouTube. Change its publish time in YouTube Studio.');
        if (d.visibility !== 'schedule') throw new HttpError(400, 'This video is not scheduled');
        const t = readPublishAt(wanted, d.timezone, now());
        if (typeof t === 'string') throw new HttpError(400, t);
        Object.assign(d, {publishAt: t.toISOString()});
        job.autoSlot = false;
      } else if (job.status === 'failed' && job.autoSlot && !job.videoId) {
        // its slot was given back, so another job may have it now
        if (jobs.takenTimes(job.id).some((t) => t.toISOString() === d.publishAt)) d.publishAt = freeSlot(config, jobs, d.timezone, now(), job.id);
      }
      Object.assign(job, {status: 'queued', nextAt: now().toISOString(), attempts: 0, error: undefined});
      jobs.save(job);
      worker.wake();
      return reply.code(202).send(view(job));
    });

    api.get('/categories', {
      schema: {summary: 'Categories you can use', response: {200: {type: 'object', properties: {categories: {type: 'array', items: {type: 'object', properties: {id: text, name: text}}}}}, ...errors(401)}},
    }, async () => ({categories: Object.entries(CATEGORIES).map(([id, name]) => ({id, name}))}));

    api.get('/channel', {
      schema: {summary: 'The YouTube channel you are signed in to', response: {200: {type: 'object', properties: {id: text, title: text}}, ...errors(401, 502, 503)}},
    }, async () => {
      try { return await yt.channel(); } catch (err) {
        if (err instanceof SignInError) throw new HttpError(503, err.message);
        if (err instanceof YouTubeError) throw new HttpError(502, err.message);
        throw err;
      }
    });
  }, {prefix: '/v1'});
  return app;
};
