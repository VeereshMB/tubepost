import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {BASIC, JPG, setup, VIDEO} from './helpers.js';

test('only the three required fields: uploads private, scheduled for the next free slot', async () => {
  const s = await setup({env: {TUBEPOST_TIMEZONE: 'Asia/Kolkata'}});
  const {code, body} = await s.post(BASIC);
  assert.equal(code, 202);
  assert.equal(body.status, 'queued');
  assert.equal(body.publishAt, '2027-01-02T12:30:00.000Z'); // 18:00 in India, at least 24 h ahead
  await s.run();
  const j = await s.job(body.id);
  assert.equal(j.status, 'done');
  assert.equal(j.url, 'https://youtu.be/vid1');
  assert.equal(j.progress, 100);
  const v = s.y.videos.vid1;
  assert.equal(v.data, VIDEO.data);
  assert.deepEqual(v.snippet, {title: 'Hello', description: '', categoryId: '22'});
  assert.deepEqual(v.status, {privacyStatus: 'private', publishAt: '2027-01-02T12:30:00.000Z', selfDeclaredMadeForKids: false});
  assert.deepEqual(fs.readdirSync(s.jobs.uploads), []); // the server's copy is gone
});
test('every field reaches YouTube', async () => {
  const s = await setup();
  s.y.playlists.PLx = {snippet: {title: 'Mine'}};
  const {body} = await s.post({...BASIC, title: 'नमस्ते', description: 'one\r\ntwo', tags: 'a b, c,c', publishAt: '2027-02-01T09:00', timezone: 'Asia/Kolkata', category: 'education', language: 'hi',
    playlists: ['Mine', 'New, one'], createPlaylists: 'true', notifySubscribers: 'false', containsSyntheticMedia: 'false', madeForKids: 'true',
    thumbnail: {data: JPG, name: 'x.png'}, captions: {data: '1\n00:00 नमः', name: 'c.srt'}});
  await s.run();
  const j = await s.job(body.id);
  assert.equal(j.status, 'done'); assert.deepEqual(j.warnings, []);
  const v = s.y.videos.vid1;
  assert.deepEqual(v.snippet, {title: 'नमस्ते', description: 'one\ntwo', categoryId: '27', tags: ['a b', 'c'], defaultLanguage: 'hi', defaultAudioLanguage: 'hi'});
  assert.deepEqual(v.status, {privacyStatus: 'private', publishAt: '2027-02-01T03:30:00.000Z', selfDeclaredMadeForKids: true, containsSyntheticMedia: false});
  assert.equal(v.notify, 'false');
  assert.deepEqual(s.y.thumbs.vid1, JPG);
  assert.match(s.y.captions.vid1, /"language":"hi"[\s\S]*नमः/);
  assert.deepEqual(s.y.items.map((i) => s.y.playlists[i.playlistId].snippet.title), ['Mine', 'New, one']);
});
test('other visibilities are not scheduled', async () => {
  const s = await setup();
  for (const visibility of ['private', 'unlisted', 'public']) {
    const {body} = await s.post({...BASIC, visibility});
    assert.equal(body.publishAt, null);
    await s.run();
    assert.equal(s.y.videos[(await s.job(body.id)).videoId].status.privacyStatus, visibility);
  }
});
test('default slots do not clash, also with a chosen time, and come back after a cancel', async () => {
  const s = await setup();
  const at = async (f = {}) => (await s.post({...BASIC, ...f})).body;
  await at({publishAt: '2027-01-03T18:00Z'});
  const a = await at();
  assert.equal(a.publishAt, '2027-01-02T18:00:00.000Z');
  assert.equal((await at()).publishAt, '2027-01-04T18:00:00.000Z');
  assert.equal((await s.request('DELETE', `/v1/jobs/${a.id}`)).body.status, 'cancelled');
  assert.equal((await at()).publishAt, '2027-01-02T18:00:00.000Z');
  assert.ok(!fs.existsSync(s.jobs.folder(a.id)));
});
test('all mistakes are reported together and nothing is kept', async () => {
  const s = await setup();
  const {code, body} = await s.post({title: 'x'.repeat(101), description: '<b>', tags: 'y'.repeat(501), publishAt: '2026-01-01T10:00', category: 'Educaton', madeForKids: 'maybe', titel: 'x', thumbnail: {data: 'not an image', name: 'a.jpg'}, captions: {data: 'x', name: 'c.txt'}});
  assert.equal(code, 400);
  for (const p of [/video is required/, /title has 101/, /can't contain </, /tags count/, /in the past/, /category/, /madeForKids must be/, /unknown field "titel"/, /JPEG or PNG/, /captions must be/, /language is required/]) assert.ok(body.problems.some((x: string) => p.test(x)), `${p} in ${body.problems}`);
  assert.deepEqual((await s.request('GET', '/v1/jobs')).body.jobs, []);
  assert.deepEqual(fs.readdirSync(s.jobs.uploads), []);
  for (const [form, p] of [
    [{...BASIC, visibility: 'public', publishAt: '2027-05-01T10:00'}, /only works with/],
    [{...BASIC, publishAt: '2027-02-31T10:00'}, /real time/],
    [{...BASIC, timezone: 'India'}, /timezone/],
    [{video: VIDEO, title: 'x'}, /madeForKids is required/],
    [{...BASIC, title: ['a', 'b']}, /more than once/],
    [{...BASIC, video: {...VIDEO, data: ''}}, /video is empty/],
    [{...BASIC, video: {...VIDEO, type: 'text/plain'}}, /text\/plain/],
  ] as const) {
    const r = await s.post(form as never);
    assert.equal(r.code, 400); assert.match(r.body.error, p);
  }
});
test('a video over the size limit is refused; one over 1 MB is fine', async () => {
  const s = await setup({env: {TUBEPOST_MAX_FILE_GB: '0.003'}, chunk: 256 * 1024});
  const big = await s.post({...BASIC, video: {...VIDEO, data: Buffer.alloc(4 * 1024 ** 2)}});
  assert.equal(big.code, 413);
  assert.deepEqual(fs.readdirSync(s.jobs.uploads), []);
  const ok = await s.post({...BASIC, video: {...VIDEO, data: Buffer.alloc(2 * 1024 ** 2, 'a')}});
  assert.equal(ok.code, 202);
  await s.run();
  assert.equal(s.y.videos.vid1.data.length, 2 * 1024 ** 2);
});
test('the API needs its key; health and docs do not', async () => {
  const s = await setup();
  for (const headers of [{}, {authorization: 'Bearer wrong'}, {'x-api-key': 'wrong'}]) {
    for (const url of ['/v1/jobs', '/v1/channel']) assert.equal((await s.app.inject({url, headers})).statusCode, 401);
    assert.equal((await s.app.inject({method: 'POST', url: '/v1/videos', headers})).statusCode, 401);
  }
  assert.equal((await s.app.inject({url: '/v1/jobs', headers: {'x-api-key': 'test-key-that-is-long-enough'}})).statusCode, 200);
  assert.equal((await s.app.inject('/health')).statusCode, 200);
  const spec = (await s.app.inject('/docs/json')).json();
  assert.deepEqual(spec.paths['/v1/videos'].post.requestBody.content['multipart/form-data'].schema.required, ['video', 'title', 'madeForKids']);
});
test('the same Idempotency-Key gives the same job', async () => {
  const s = await setup();
  const h = {'idempotency-key': 'abc'};
  const [a, b] = await Promise.all([s.post(BASIC, h), s.post(BASIC, h)]);
  const c = await s.post(BASIC, h);
  assert.deepEqual([a.code, b.code].sort(), [200, 202]);
  assert.equal(c.code, 200);
  assert.equal(new Set([a, b, c].map((r) => r.body.id)).size, 1);
  await s.run();
  assert.equal(Object.keys(s.y.videos).length, 1);
});
test('jobs can be listed and filtered; unknown ones are 404', async () => {
  const s = await setup();
  const a = (await s.post({...BASIC, title: 'A'})).body;
  await s.run();
  await s.post({...BASIC, title: 'B'});
  const titles = async (q: string) => (await s.request('GET', `/v1/jobs${q}`)).body.jobs.map((j: {title: string}) => j.title);
  assert.deepEqual(await titles(''), ['B', 'A']);
  assert.deepEqual(await titles('?status=done'), ['A']);
  assert.deepEqual(await titles('?limit=1&offset=1'), ['A']);
  assert.equal((await s.request('GET', '/v1/jobs?status=nope')).code, 400);
  assert.equal((await s.request('GET', '/v1/jobs/nope')).code, 404);
  assert.equal((await s.request('DELETE', `/v1/jobs/${a.id}`)).code, 409);
  assert.equal((await s.request('POST', `/v1/jobs/${a.id}/retry`)).code, 409);
  assert.equal((await s.request('GET', '/v1/channel')).body.title, 'Test');
  assert.equal((await s.request('GET', '/v1/categories')).body.categories.length, 15);
});
