import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {Jobs} from '../src/jobs.js';
import {BASIC, JPG, setup, tempHome, VIDEO} from './helpers.js';

test('a dropped connection continues from where it stopped', async () => {
  const s = await setup();
  s.y.cutOnce = 2;
  const {body} = await s.post(BASIC);
  await s.run();
  assert.equal((await s.job(body.id)).status, 'done');
  assert.equal(s.y.videos.vid1.data, VIDEO.data);
  assert.equal(Object.keys(s.y.sessions).length, 1);
});
test('a lost reply after a full upload does not upload twice', async () => {
  const s = await setup();
  s.y.loseReplyOnce = true;
  await s.post(BASIC);
  await s.run();
  assert.equal(Object.keys(s.y.videos).length, 1);
});
test('a restart in the middle of an upload continues it', async () => {
  const home = tempHome();
  const a = await setup({home});
  const {body} = await a.post(BASIC);
  let puts = 0;
  a.y.fail = (c) => c.startsWith('PUT') && ++puts > 2 ? 'drop' : undefined;
  await a.run();
  const stopped = a.jobs.get(body.id)!;
  assert.equal(stopped.status, 'waiting');
  assert.ok(stopped.uploaded > 0 && stopped.uploaded < stopped.size);
  await a.close();
  a.y.fail = undefined;
  const b = await setup({home, y: a.y, start: '2027-01-01T01:00:00Z'});
  await b.run();
  assert.equal((await b.job(body.id)).status, 'done');
  assert.equal(Object.keys(a.y.sessions).length, 1);
  assert.equal(a.y.videos.vid1.data, VIDEO.data);
});
test('a crash after the upload, before saving, does not upload twice', async () => {
  const home = tempHome();
  const a = await setup({home});
  const {body} = await a.post(BASIC);
  const j = a.jobs.get(body.id)!;
  a.y.sessions.old = {video: 'vid1'};
  a.y.videos.vid1 = {status: {privacyStatus: 'private', publishAt: body.publishAt}};
  Object.assign(j, {status: 'uploading', session: {uri: `${a.y.base}/session/old`, publishAt: body.publishAt, lastSent: true}});
  a.jobs.save(j);
  a.pass(60 * 24 * 5); // even after the publish time
  await a.run();
  assert.equal((await a.job(body.id)).videoId, 'vid1');
  assert.equal(Object.keys(a.y.videos).length, 1);
});
test('an upload address that vanishes after all data was sent is not guessed about', async () => {
  const s = await setup();
  const {body} = await s.post(BASIC);
  const j = s.jobs.get(body.id)!;
  j.session = {uri: `${s.y.base}/session/gone`, publishAt: body.publishAt, lastSent: true};
  s.jobs.save(j);
  await s.run();
  const f = await s.job(body.id);
  assert.equal(f.status, 'failed'); assert.match(f.error, /Check YouTube Studio/);
  assert.equal((await s.request('POST', `/v1/jobs/${body.id}/retry`)).code, 202);
  await s.run();
  assert.equal((await s.job(body.id)).status, 'done');
});
test('used-up quota waits for the reset and then finishes without a second upload', async () => {
  const s = await setup();
  const {body} = await s.post({...BASIC, thumbnail: {data: JPG, name: 'a.jpg'}});
  s.y.fail = (c) => c === 'POST thumbnails/set' ? [403, 'quotaExceeded'] : undefined;
  await s.run();
  const j = await s.job(body.id);
  assert.equal(j.status, 'waiting'); assert.equal(j.videoId, 'vid1');
  assert.equal(j.nextTryAt, '2027-01-01T08:05:00.000Z'); // midnight Pacific + 5 min
  s.y.fail = undefined;
  await s.run();
  assert.equal((await s.job(body.id)).status, 'waiting');
  s.pass(60 * 9);
  await s.run();
  assert.equal((await s.job(body.id)).status, 'done');
  assert.equal(Object.keys(s.y.videos).length, 1); assert.deepEqual(s.y.thumbs.vid1, JPG);
});
test('without a sign-in jobs wait and continue after signing in', async () => {
  const s = await setup();
  s.clock.signedIn = false;
  const {body} = await s.post(BASIC);
  await s.run();
  assert.equal((await s.job(body.id)).status, 'waiting');
  assert.equal((await s.request('GET', '/v1/channel')).code, 503);
  s.clock.signedIn = true; s.pass(2);
  await s.run();
  assert.equal((await s.job(body.id)).status, 'done');
});
test('a refused thumbnail or missing playlist is a warning, not a failure', async () => {
  const s = await setup();
  s.y.fail = (c) => c === 'POST thumbnails/set' ? [403, 'forbidden'] : undefined;
  const {body} = await s.post({...BASIC, thumbnail: {data: JPG, name: 'a.jpg'}, playlists: 'Nope'});
  await s.run();
  const j = await s.job(body.id);
  assert.equal(j.status, 'done'); assert.equal(j.warnings.length, 2);
  assert.match(j.warnings[0], /Thumbnail not set/); assert.match(j.warnings[1], /createPlaylists/);
  assert.deepEqual(s.y.playlists, {});
});
test('details YouTube refuses fail at once; server trouble is tried again, but not forever', async () => {
  const s = await setup();
  s.y.fail = (c) => c === 'POST videos' ? [400, 'invalidTitle'] : undefined;
  const a = (await s.post(BASIC)).body;
  await s.run();
  assert.equal((await s.job(a.id)).status, 'failed'); assert.match((await s.job(a.id)).error, /invalidTitle/);
  s.y.fail = (c) => c === 'POST videos' ? [503, 'backendError'] : undefined;
  const b = (await s.post(BASIC)).body;
  await s.run();
  assert.equal((await s.job(b.id)).status, 'waiting');
  for (let i = 0; i < 6; i++) { s.pass(60); await s.run(); }
  assert.equal((await s.job(b.id)).status, 'failed');
  assert.ok(fs.existsSync(s.jobs.folder(b.id))); // kept for a retry
});
test('processing is followed, and a rejected video is reported', async () => {
  const s = await setup();
  s.y.uploadStatus = 'uploaded';
  const {body} = await s.post(BASIC);
  await s.run();
  assert.equal((await s.job(body.id)).status, 'processing');
  s.y.uploadStatus = 'rejected'; s.y.rejectionReason = 'duplicate';
  s.pass(1); await s.run();
  const j = await s.job(body.id);
  assert.equal(j.status, 'failed'); assert.match(j.error, /rejected the video: duplicate/);
});
test('a missed default slot moves; a missed chosen time asks for a new one', async () => {
  const s = await setup();
  const auto = (await s.post(BASIC)).body;
  const chosen = (await s.post({...BASIC, publishAt: '2027-01-02T10:00'})).body;
  s.pass(60 * 24 * 3);
  await s.run();
  assert.equal((await s.job(auto.id)).publishAt, '2027-01-05T18:00:00.000Z');
  const f = await s.job(chosen.id);
  assert.equal(f.status, 'failed'); assert.match(f.error, /publish time passed/);
  assert.equal((await s.request('POST', `/v1/jobs/${chosen.id}/retry`, {publishAt: '2026-01-01T10:00'})).code, 400);
  assert.equal((await s.request('POST', `/v1/jobs/${chosen.id}/retry`, {publishAt: '2027-02-01T10:00'})).code, 202);
  await s.run();
  assert.equal(s.y.videos.vid2.status.publishAt, '2027-02-01T10:00:00.000Z');
  assert.ok(Object.values(s.y.videos).every((v) => v.status.publishAt > '2027-01-04'));
});
test('a new publish time replaces a half-finished upload', async () => {
  const s = await setup();
  const {body} = await s.post({...BASIC, publishAt: '2027-01-10T10:00'});
  let puts = 0;
  s.y.fail = (c) => c.startsWith('PUT') && ++puts > 2 ? 'drop' : undefined;
  await s.run();
  s.y.fail = undefined;
  await s.request('POST', `/v1/jobs/${body.id}/retry`, {publishAt: '2027-01-20T10:00'});
  await s.run();
  assert.equal(Object.keys(s.y.videos).length, 1);
  assert.equal(s.y.videos.vid1.status.publishAt, '2027-01-20T10:00:00.000Z');
  assert.equal(s.y.videos.vid1.data, VIDEO.data);
});
test('files of unfinished requests are removed at the start, and only one server uses a folder', () => {
  const home = tempHome();
  const a = new Jobs(home);
  fs.mkdirSync(a.folder('orphan'));
  assert.throws(() => new Jobs(home), /Another tubepost server/);
  a.close();
  const b = new Jobs(home);
  assert.deepEqual(fs.readdirSync(b.uploads), []);
  b.close();
});
