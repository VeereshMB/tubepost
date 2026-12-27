/** Publish times: "18:00 in this timezone" to a real moment, and the next free slot. */
const DAY = 86400e3;

const partsIn = (date: Date, timeZone: string) => Object.fromEntries(
  new Intl.DateTimeFormat('en-CA', {timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'})
    .formatToParts(date).filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]),
);
const wall = (date: Date, tz: string) => { const p = partsIn(date, tz); return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second); };
const dayOf = (date: Date, tz: string) => Math.floor(wall(date, tz) / DAY);

/** local clock time, written as if it were UTC, to the real moment (done twice, for clock changes) */
const fromWall = (want: number, tz: string) => {
  let t = want;
  for (let i = 0; i < 2; i++) t += want - wall(new Date(t), tz);
  return new Date(t);
};

/** "2027-01-05T18:00" in the timezone, or a time with its own offset or Z. Undefined when it isn't a real time. */
export const parseTime = (s: string, tz: string): Date | undefined => {
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2})?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(s);
  if (!m) return;
  const local = `${m[1]}T${m[2]}${m[3] ?? ':00'}`;
  const asUtc = new Date(`${local}Z`);
  // Date turns 31 February into 3 March; compare to catch that
  if (Number.isNaN(asUtc.getTime()) || asUtc.toISOString().slice(0, 19) !== local) return;
  if (!m[4]) return fromWall(asUtc.getTime(), tz);
  const offset = m[4].toUpperCase() === 'Z' ? 'Z' : m[4].replace(/^(...)(\d\d)$/, '$1:$2');
  const t = new Date(local + offset);
  return Number.isNaN(t.getTime()) ? undefined : t;
};

export interface SlotRules { times: string[]; timezone: string; everyDays: number; minHoursAhead: number }

/** The first slot that is far enough ahead, not taken, and at least everyDays from days already in use */
export const nextSlot = (rules: SlotRules, taken: Date[], now: Date): Date => {
  const tz = rules.timezone;
  const earliest = now.getTime() + rules.minHoursAhead * 3600e3;
  const used = new Set(taken.map((t) => t.getTime()));
  const days = taken.map((t) => dayOf(t, tz));
  for (let day = dayOf(new Date(earliest), tz); ; day++) {
    if (days.some((d) => d !== day && Math.abs(d - day) < rules.everyDays)) continue;
    for (const time of rules.times) {
      const [h, m] = time.split(':').map(Number);
      const t = fromWall(day * DAY + h * 3600e3 + m * 60e3, tz);
      if (t.getTime() >= earliest && t > now && !used.has(t.getTime())) return t;
    }
  }
};

/** YouTube resets its daily quota at midnight Pacific Time */
export const quotaReset = (now: Date) => new Date(fromWall((dayOf(now, 'America/Los_Angeles') + 1) * DAY, 'America/Los_Angeles').getTime() + 5 * 60e3);
