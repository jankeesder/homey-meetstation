'use strict';

/**
 * Daily minimum and maximum temperature, the KNMI day types and the heat wave. A day runs from
 * midnight to midnight in Homey's time zone (also on the 23 and 25 hour days of daylight saving
 * time). Pure functions without Homey dependencies, testable.
 */

// A gap between two measurements longer than this counts as missing (the slowest modus measures
// every 15 minutes).
const GAP_MS = 20 * 60 * 1000;

// A day with more missing time than this is incomplete.
const MAX_MISSING_MS = 3 * 60 * 60 * 1000;

// Number of closed days kept (enough for the heat wave check).
const KEEP_DAYS = 14;

// KNMI day types, in the order of the dropdown. `test(min, max)` is inclusive: a tropical day is also
// a summer day and a warm day, an ice day is also a frost day.
const DAY_TYPES = {
  vorstdag: (min) => min !== null && min < 0,
  ijsdag: (min, max) => max !== null && max < 0,
  warm: (min, max) => max !== null && max >= 20,
  zomers: (min, max) => max !== null && max >= 25,
  tropisch: (min, max) => max !== null && max >= 30,
};

const formatters = new Map();
function formatter(timeZone) {
  if (!formatters.has(timeZone)) {
    formatters.set(timeZone, new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }));
  }
  return formatters.get(timeZone);
}

function localParts(ms, timeZone) {
  const p = Object.fromEntries(formatter(timeZone).formatToParts(new Date(ms)).map(({ type, value }) => [type, value]));
  return {
    year: Number(p.year), month: Number(p.month), day: Number(p.day),
    hour: Number(p.hour), minute: Number(p.minute), second: Number(p.second),
  };
}

/** 'YYYY-MM-DD' of `ms` in the time zone. */
function dateKey(ms, timeZone) {
  const { year, month, day } = localParts(ms, timeZone);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Hour (0-23) of `ms` in the time zone. */
function localHour(ms, timeZone) {
  return localParts(ms, timeZone).hour;
}

/** Offset of the time zone from UTC at `ms`, in milliseconds. */
function offsetMs(ms, timeZone) {
  const p = localParts(ms, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

function addDays(key, days) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Start of the local day `key` (midnight in the time zone), in ms. */
function startOfDay(key, timeZone) {
  const [y, m, d] = key.split('-').map(Number);
  const utcMidnight = Date.UTC(y, m - 1, d);
  let t = utcMidnight - offsetMs(utcMidnight, timeZone);
  t = utcMidnight - offsetMs(t, timeZone); // second pass: the offset at the result itself
  return t;
}

function dayBounds(key, timeZone) {
  return { start: startOfDay(key, timeZone), end: startOfDay(addDays(key, 1), timeZone) };
}

function newDay(key) {
  return {
    date: key, min: null, minAt: null, max: null, maxAt: null, last: null, missingMs: 0, typeKey: null,
  };
}

/** The day with one more temperature measurement (at `at`, which must fall on that day). */
function addSample(day, value, at, timeZone) {
  const next = { ...day };
  const from = day.last === null ? dayBounds(day.date, timeZone).start : day.last;
  const gap = at - from;
  if (gap > GAP_MS) next.missingMs += gap;
  next.last = Math.max(at, day.last ?? at);
  if (next.min === null || value < next.min) {
    next.min = value;
    next.minAt = at;
  }
  if (next.max === null || value > next.max) {
    next.max = value;
    next.maxAt = at;
  }
  return next;
}

/** Summary of a finished day: { date, min, minAt, max, maxAt, missingMs, complete }. */
function closeDay(day, timeZone) {
  const { start, end } = dayBounds(day.date, timeZone);
  const tail = end - (day.last ?? start);
  const missingMs = day.missingMs + (tail > GAP_MS ? tail : 0);
  return {
    date: day.date,
    min: day.min,
    minAt: day.minAt,
    max: day.max,
    maxAt: day.maxAt,
    missingMs,
    complete: day.min !== null && missingMs <= MAX_MISSING_MS,
  };
}

/** Rounded to 0.1 °C like the KNMI does, so 24.96 counts as 25.0. */
function tenth(value) {
  return value === null || value === undefined ? null : Math.round(value * 10) / 10;
}

function isDayType(min, max, type) {
  const test = DAY_TYPES[type];
  return Boolean(test) && test(tenth(min), tenth(max));
}

/**
 * The day types to show, most notable first per side: at most one cold one (ice day, else frost day)
 * and one warm one (tropical, else summer, else warm). [] = an ordinary day.
 */
function dayTypes(min, max) {
  const types = [];
  if (isDayType(min, max, 'ijsdag')) types.push('ijsdag');
  else if (isDayType(min, max, 'vorstdag')) types.push('vorstdag');
  const warm = ['tropisch', 'zomers', 'warm'].find((type) => isDayType(min, max, type));
  if (warm) types.push(warm);
  return types;
}

/** Closed days with a new summary added (replacing one of the same date), oldest first, at most KEEP_DAYS. */
function addSummary(days, summary) {
  const rest = days.filter((d) => d.date !== summary.date);
  return [...rest, summary].sort((a, b) => a.date.localeCompare(b.date)).slice(-KEEP_DAYS);
}

/**
 * KNMI heat wave: at least 5 consecutive days with a maximum of 25 °C or more, of which at least 3
 * with 30 °C or more. Checked over the run of warm days that ends with the newest closed day. Once on,
 * it stays on as long as that run continues (also when it is longer than the kept days).
 */
function isHeatwave(days, wasOn) {
  const run = [];
  for (let i = days.length - 1; i >= 0; i -= 1) {
    const day = days[i];
    if (!isDayType(day.min, day.max, 'zomers')) break;
    if (run.length > 0 && addDays(day.date, 1) !== run[0].date) break;
    run.unshift(day);
  }
  if (run.length === 0) return false;
  if (wasOn) return true;
  return run.length >= 5 && run.filter((d) => isDayType(d.min, d.max, 'tropisch')).length >= 3;
}

module.exports = {
  GAP_MS,
  MAX_MISSING_MS,
  KEEP_DAYS,
  DAY_TYPES,
  dateKey,
  localHour,
  addDays,
  startOfDay,
  dayBounds,
  newDay,
  addSample,
  closeDay,
  isDayType,
  dayTypes,
  addSummary,
  isHeatwave,
};
