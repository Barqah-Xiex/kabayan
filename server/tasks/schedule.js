// Schedule parsing for background tasks. Kinds:
//   { kind: 'interval', everyMs }   - repeat every N ms (min 1 minute)
//   { kind: 'cron', expr }          - 5-field cron: min hour dom month dow
//   { kind: 'once', at }            - single run at ISO timestamp
// Cron fields support *, */n, a, a-b, a-b/n and comma lists.

export const MIN_INTERVAL_MS = 60 * 1000;

function parseField(spec, min, max) {
  // Returns Set of allowed values, or null for "*" (unrestricted).
  if (spec === '*') return null;
  const out = new Set();
  for (const part of spec.split(',')) {
    const m = part.match(/^(.+?)(?:\/(\d+))?$/);
    if (!m) return undefined;
    const [, range, stepS] = m;
    const step = stepS ? parseInt(stepS, 10) : 1;
    if (!step || step < 1) return undefined;
    let lo, hi;
    if (range === '*') { lo = min; hi = max; }
    else {
      const rm = range.match(/^(\d+)(?:-(\d+))?$/);
      if (!rm) return undefined;
      lo = parseInt(rm[1], 10);
      hi = rm[2] != null ? parseInt(rm[2], 10) : (stepS ? max : lo);
    }
    if (lo < min || hi > max || lo > hi) return undefined;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

// Parse a 5-field cron expression. Returns { match, minutes, hours } or null.
// match(Date) checks all fields; minutes/hours are sorted arrays of allowed
// values (null = every), used by nextCronTime to jump directly to candidates.
export function parseCron(expr) {
  const fields = String(expr || '').trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const ranges = [
    [0, 59], [0, 23], [1, 31], [1, 12], [0, 7],
  ];
  const [min, hour, dom, mon, dow] = fields.map((f, i) => parseField(f, ranges[i][0], ranges[i][1]));
  if ([min, hour, dom, mon, dow].some(f => f === undefined)) return null;
  // dow allows 7 as Sunday alias -> normalize to 0
  if (dow) { if (dow.has(7)) { dow.add(0); dow.delete(7); } }
  const domStar = fields[2] === '*';
  const dowStar = fields[4] === '*';
  const match = (d) => {
    if (min && !min.has(d.getMinutes())) return false;
    if (hour && !hour.has(d.getHours())) return false;
    if (mon && !mon.has(d.getMonth() + 1)) return false;
    const domOk = !dom || dom.has(d.getDate());
    const dowOk = !dow || dow.has(d.getDay());
    // Vixie cron: if both dom and dow are restricted, either may match.
    if (!domStar && !dowStar) return domOk || dowOk;
    return domOk && dowOk;
  };
  const dayMatch = (d) => {
    if (mon && !mon.has(d.getMonth() + 1)) return false;
    const domOk = !dom || dom.has(d.getDate());
    const dowOk = !dow || dow.has(d.getDay());
    if (!domStar && !dowStar) return domOk || dowOk;
    return domOk && dowOk;
  };
  return {
    match,
    dayMatch,
    minutes: min ? [...min].sort((a, b) => a - b) : null,
    hours: hour ? [...hour].sort((a, b) => a - b) : null,
  };
}

// Next time a cron expr matches strictly after `after` (ms epoch).
// Day-stepped with direct hour/minute jumps; null if none within ~5 years.
export function nextCronTime(expr, after) {
  const c = parseCron(expr);
  if (!c) return null;
  const limit = after + 5 * 366 * 24 * 3600 * 1000;
  const d = new Date(after);
  d.setSeconds(0, 0);
  for (let day = 0; day < 366 * 5; day++) {
    if (d.getTime() > limit) break;
    if (c.dayMatch(d)) {
      const hours = c.hours || Array.from({ length: 24 }, (_, i) => i);
      const minutes = c.minutes || Array.from({ length: 60 }, (_, i) => i);
      for (const h of hours) {
        for (const m of minutes) {
          const t = new Date(d);
          t.setHours(h, m, 0, 0);
          if (t.getTime() > after && t.getTime() <= limit) return t.getTime();
        }
      }
    }
    d.setDate(d.getDate() + 1);
    d.setHours(0, 0, 0, 0);
  }
  return null;
}

// Validate + normalize a schedule spec from API input.
// Returns { ok, schedule?, error?, nextRunAt? }.
export function normalizeSchedule(input, from = Date.now()) {
  const s = input && typeof input === 'object' ? input : {};
  const kind = String(s.kind || '');
  if (kind === 'interval') {
    const everyMs = Math.floor(Number(s.everyMs));
    if (!Number.isFinite(everyMs) || everyMs < MIN_INTERVAL_MS || everyMs > 365 * 24 * 3600 * 1000) {
      return { ok: false, error: `everyMs must be between ${MIN_INTERVAL_MS} and 1 year` };
    }
    return { ok: true, schedule: { kind, everyMs }, nextRunAt: from + everyMs };
  }
  if (kind === 'cron') {
    const expr = String(s.expr || '').trim().slice(0, 120);
    if (!parseCron(expr)) return { ok: false, error: 'Invalid cron expression (need 5 fields: min hour dom month dow)' };
    const next = nextCronTime(expr, from);
    if (next == null) return { ok: false, error: 'Cron expression never matches' };
    return { ok: true, schedule: { kind, expr }, nextRunAt: next };
  }
  if (kind === 'once') {
    const at = Date.parse(String(s.at || ''));
    if (!Number.isFinite(at)) return { ok: false, error: 'Invalid "at" timestamp' };
    return { ok: true, schedule: { kind, at: new Date(at).toISOString() }, nextRunAt: at > from ? at : null };
  }
  return { ok: false, error: 'schedule.kind must be interval, cron, or once' };
}

// Next run time after a run just completed (ms epoch `now`).
// For 'once', returns null (task is done). Interval counts from `now`;
// cron counts from `now`; both may return null if exhausted.
export function nextRunAfter(schedule, now = Date.now()) {
  if (!schedule) return null;
  if (schedule.kind === 'interval') return now + schedule.everyMs;
  if (schedule.kind === 'cron') return nextCronTime(schedule.expr, now);
  return null; // once
}

export function describeSchedule(schedule) {
  if (!schedule) return '-';
  if (schedule.kind === 'interval') {
    const m = Math.round(schedule.everyMs / 60000);
    return m >= 60 ? `every ${Math.round(m / 60)}h` : `every ${m}m`;
  }
  if (schedule.kind === 'cron') return `cron: ${schedule.expr}`;
  if (schedule.kind === 'once') return `once: ${schedule.at}`;
  return schedule.kind;
}
