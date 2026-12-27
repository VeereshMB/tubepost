/** Server settings. Everything has a default; override with environment variables or a .env file. */
import {existsSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {categoryId} from './categories.js';
import {isLanguage, isTimezone} from './checks.js';

export interface Config {
  host: string;
  port: number;
  /** Google key, sign-in, API key, database and waiting uploads */
  home: string;
  apiKey?: string;
  timezone: string;
  publishTimes: string[];
  everyDays: number;
  minHoursAhead: number;
  category: string;
  language?: string;
  maxFileBytes: number;
}

export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config => {
  const bad = (name: string, need: string): never => { throw new Error(`${name} must be ${need}`); };
  const num = (name: string, fallback: number, min: number, max: number, whole = true) => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n >= min && n <= max && (!whole || Number.isInteger(n)) ? n : bad(name, `a ${whole ? 'whole ' : ''}number from ${min} to ${max}`);
  };
  const timezone = env.TUBEPOST_TIMEZONE?.trim() || 'UTC';
  if (!isTimezone(timezone)) bad('TUBEPOST_TIMEZONE', 'a timezone name such as Asia/Kolkata');
  const publishTimes = [...new Set((env.TUBEPOST_PUBLISH_TIMES?.trim() || '18:00').split(',').map((t) => t.trim()))].sort();
  if (!publishTimes.every((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t))) bad('TUBEPOST_PUBLISH_TIMES', 'times such as 18:00 or 09:00,18:00');
  const category = categoryId(env.TUBEPOST_CATEGORY?.trim() || 'People & Blogs') ?? bad('TUBEPOST_CATEGORY', 'a YouTube category name or number');
  const language = env.TUBEPOST_LANGUAGE?.trim() || undefined;
  if (language && !isLanguage(language)) bad('TUBEPOST_LANGUAGE', 'a language code such as en or hi');
  const apiKey = env.TUBEPOST_API_KEY?.trim() || undefined;
  if (apiKey && apiKey.length < 16) bad('TUBEPOST_API_KEY', 'at least 16 characters long');
  return {
    host: env.TUBEPOST_HOST?.trim() || '127.0.0.1',
    port: num('TUBEPOST_PORT', 8787, 0, 65535),
    home: path.resolve(env.TUBEPOST_HOME?.trim() || path.join(os.homedir(), '.config', 'tubepost')),
    apiKey, timezone, publishTimes, category, language,
    everyDays: num('TUBEPOST_EVERY_DAYS', 1, 1, 365),
    minHoursAhead: num('TUBEPOST_MIN_HOURS_AHEAD', 24, 0, 8760, false),
    maxFileBytes: Math.floor(num('TUBEPOST_MAX_FILE_GB', 20, 0.001, 256, false) * 1024 ** 3),
  };
};

export const loadEnvFile = () => { if (existsSync('.env')) process.loadEnvFile('.env'); };
