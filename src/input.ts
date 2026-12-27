/** Checks the form fields of an upload request and fills in the defaults. */
import {categoryId} from './categories.js';
import {isLanguage, isTimezone} from './checks.js';
import type {Config} from './config.js';
import type {VideoDetails, Visibility} from './jobs.js';
import {parseTime} from './schedule.js';

export const VISIBILITIES: Visibility[] = ['schedule', 'private', 'unlisted', 'public'];
const REPEATABLE = ['tags', 'playlists'];
export const FIELDS = ['title', 'description', 'tags', 'madeForKids', 'visibility', 'publishAt', 'timezone', 'category', 'language', 'playlists', 'createPlaylists', 'notifySubscribers', 'containsSyntheticMedia'];

const count = (s: string) => [...s].length;

/** Either details, or every problem at once so the caller can fix them together */
export const readFields = (fields: Map<string, string[]>, c: Config, now: Date): {details: VideoDetails; problems: string[]} => {
  const problems: string[] = [];
  for (const [name, values] of fields) {
    if (!FIELDS.includes(name)) problems.push(`unknown field "${name}"`);
    else if (values.length > 1 && !REPEATABLE.includes(name)) problems.push(`${name} was sent more than once`);
  }
  const text = (name: string) => fields.get(name)?.[0]?.trim() || undefined;
  const flag = (name: string) => {
    const v = text(name)?.toLowerCase();
    if (v && v !== 'true' && v !== 'false') problems.push(`${name} must be true or false`);
    return v === undefined ? undefined : v === 'true';
  };
  const list = (values: string[]) => [...new Set(values.map((v) => v.trim()).filter(Boolean))];

  const title = text('title') ?? '';
  if (!title) problems.push('title is required');
  if (count(title) > 100) problems.push(`title has ${count(title)} characters; YouTube allows 100`);
  const description = (text('description') ?? '').replace(/\r\n/g, '\n');
  if (count(description) > 5000) problems.push(`description has ${count(description)} characters; YouTube allows 5000`);
  for (const [name, v] of [['title', title], ['description', description]]) if (/[<>]/.test(v)) problems.push(`${name} can't contain < or >`);

  const tags = list((fields.get('tags') ?? []).flatMap((t) => t.split(',')));
  // YouTube counts the commas between tags, and quotes around tags with a space
  const tagLength = tags.reduce((n, t) => n + count(t) + (/\s/.test(t) ? 2 : 0), Math.max(0, tags.length - 1));
  if (tagLength > 500) problems.push(`tags count as ${tagLength} characters; YouTube allows 500`);

  const madeForKids = flag('madeForKids');
  if (madeForKids === undefined) problems.push('madeForKids is required (true or false); YouTube asks for this by law');
  const visibility = (text('visibility')?.toLowerCase() ?? 'schedule') as Visibility;
  if (!VISIBILITIES.includes(visibility)) problems.push(`visibility must be one of ${VISIBILITIES.join(', ')}`);
  const timezone = text('timezone') ?? c.timezone;
  const zoneOk = isTimezone(timezone);
  if (!zoneOk) problems.push('timezone must be a name such as Asia/Kolkata');
  let publishAt: string | undefined;
  const wanted = text('publishAt');
  if (wanted && visibility !== 'schedule') problems.push('publishAt only works with visibility "schedule"');
  else if (wanted && zoneOk) {
    const t = readPublishAt(wanted, timezone, now);
    if (typeof t === 'string') problems.push(t); else publishAt = t.toISOString();
  }
  const category = categoryId(text('category') ?? c.category);
  if (!category) problems.push('category is not a YouTube category; see GET /v1/categories');
  const language = text('language') ?? c.language;
  if (language && !isLanguage(language)) problems.push('language must be a code such as en or hi');
  return {
    problems,
    details: {
      title, description, tags, madeForKids: madeForKids!, visibility, publishAt, timezone, category: category!, language,
      playlists: list(fields.get('playlists') ?? []),
      createPlaylists: flag('createPlaylists') ?? false,
      notifySubscribers: flag('notifySubscribers') ?? true,
      containsSyntheticMedia: flag('containsSyntheticMedia'),
    },
  };
};

/** the moment, or what is wrong with it */
export const readPublishAt = (s: string, timezone: string, now: Date): Date | string => {
  const t = parseTime(s, timezone);
  if (!t) return 'publishAt must be a real time such as 2027-01-05T18:00 or 2027-01-05T18:00:00+05:30';
  return t > now ? t : 'publishAt is in the past; YouTube would publish the video immediately';
};
