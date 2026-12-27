import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {apiKey} from '../src/auth.js';
import {loadConfig} from '../src/config.js';
import {nextSlot, parseTime, quotaReset} from '../src/schedule.js';
import {tempHome} from './helpers.js';

const NOW = new Date('2027-01-01T00:00:00Z');

test('slots: several a day, every N days, clock changes', () => {
  const r = {times: ['06:00', '18:00'], timezone: 'Asia/Kolkata', everyDays: 1, minHoursAhead: 24};
  const a = nextSlot(r, [], NOW);
  assert.equal(a.toISOString(), '2027-01-02T00:30:00.000Z');
  assert.equal(nextSlot(r, [a], NOW).toISOString(), '2027-01-02T12:30:00.000Z');
  assert.equal(nextSlot({...r, times: ['06:00'], everyDays: 3}, [a], NOW).toISOString(), '2027-01-05T00:30:00.000Z');
  const ny = {times: ['09:00'], timezone: 'America/New_York', everyDays: 1, minHoursAhead: 24};
  assert.equal(nextSlot(ny, [], new Date('2027-03-12T12:00:00Z')).toISOString(), '2027-03-13T14:00:00.000Z');
  assert.equal(nextSlot(ny, [], new Date('2027-03-13T12:00:00Z')).toISOString(), '2027-03-14T13:00:00.000Z');
});
test('publish times with and without an offset', () => {
  const t = (s: string, tz = 'Asia/Kolkata') => parseTime(s, tz)?.toISOString();
  assert.equal(t('2027-01-05T18:00'), '2027-01-05T12:30:00.000Z');
  assert.equal(t('2027-01-05 18:00:30'), '2027-01-05T12:30:30.000Z');
  assert.equal(t('2027-01-05T18:00Z'), '2027-01-05T18:00:00.000Z');
  assert.equal(t('2027-01-05T18:00:00.000-0500'), '2027-01-05T23:00:00.000Z');
  for (const bad of ['tomorrow', '2027-02-30T10:00', '2027-01-05', '2027-01-05T25:00', '1767600000']) assert.equal(t(bad), undefined, bad);
  assert.equal(quotaReset(new Date('2027-07-01T12:00:00Z')).toISOString(), '2027-07-02T07:05:00.000Z');
});
test('settings are checked', () => {
  assert.equal(loadConfig({}).host, '127.0.0.1');
  assert.deepEqual(loadConfig({TUBEPOST_PUBLISH_TIMES: '18:00, 09:00'}).publishTimes, ['09:00', '18:00']);
  for (const env of [{TUBEPOST_TIMEZONE: 'India'}, {TUBEPOST_PUBLISH_TIMES: '6pm'}, {TUBEPOST_CATEGORY: 'x'}, {TUBEPOST_PORT: 'x'}, {TUBEPOST_API_KEY: 'short'}, {TUBEPOST_EVERY_DAYS: '0'}, {TUBEPOST_LANGUAGE: '?'}]) assert.throws(() => loadConfig(env), new RegExp(Object.keys(env)[0]));
});
test('the API key is made once and is private', () => {
  const home = path.join(tempHome(), 'new');
  const k = apiKey(home);
  assert.ok(k.length > 40); assert.equal(apiKey(home), k); assert.equal(apiKey(home, 'mine'), 'mine');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(home, 'api-key')).mode & 0o777, 0o600);
});
