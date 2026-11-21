'use strict';

/**
 * Local weather forecast from the station's own pressure history (Zambretti),
 * plus fog and frost risk from temperature and dew point. No Homey dependencies.
 *
 * Zambretti: formula variant with Z 1-32 (falling 1-9, steady 10-19, rising 20-32),
 * no wind correction. The Z -> letter mapping and the 26 texts match the
 * Negretti & Zambra table as used in common implementations
 * (e.g. 3KUdelta/Solar_WiFi_Weather_Station, tfilo/weewx-zambretti).
 */

const HOUR = 60 * 60 * 1000;
const HISTORY_KEEP_MS = 7 * HOUR; // keep a bit more than the required 6 h
const TREND_TARGET_MS = 3 * HOUR;
const TREND_MIN_AGE_MS = 2.5 * HOUR;
const TREND_MAX_AGE_MS = 6 * HOUR;

const TREND_THRESHOLD = 1.6; // hPa / 3 h
const FAST_FALL_THRESHOLD = -3.0; // hPa / 3 h

const P_MIN = 950;
const P_MAX = 1050;

// Z number (1-32) -> letter
const Z_LETTERS = [
  null,
  'A', 'B', 'D', 'H', 'O', 'R', 'U', 'V', 'X', // 1-9 falling
  'A', 'B', 'E', 'K', 'N', 'P', 'S', 'W', 'X', 'Z', // 10-19 steady
  'A', 'B', 'C', 'F', 'G', 'I', 'J', 'L', 'M', 'Q', 'T', 'Y', 'Z', // 20-32 rising
];

const TEXTS = {
  A: { en: 'Settled fine', nl: 'Mooi, stabiel' },
  B: { en: 'Fine weather', nl: 'Mooi weer' },
  C: { en: 'Becoming fine', nl: 'Wordt mooi' },
  D: { en: 'Fine, becoming less settled', nl: 'Mooi, later wisselvalliger' },
  E: { en: 'Fine, possible showers', nl: 'Mooi, kans op een bui' },
  F: { en: 'Fairly fine, improving', nl: 'Redelijk mooi, wordt beter' },
  G: { en: 'Fairly fine, possible showers early', nl: 'Redelijk mooi, eerst kans op een bui' },
  H: { en: 'Fairly fine, showery later', nl: 'Redelijk mooi, later buien' },
  I: { en: 'Showery early, improving', nl: 'Eerst buien, daarna beter' },
  J: { en: 'Changeable, mending', nl: 'Wisselvallig, wordt beter' },
  K: { en: 'Fairly fine, showers likely', nl: 'Redelijk mooi, buien waarschijnlijk' },
  L: { en: 'Rather unsettled, clearing later', nl: 'Vrij wisselvallig, later opklaringen' },
  M: { en: 'Unsettled, probably improving', nl: 'Wisselvallig, waarschijnlijk beter' },
  N: { en: 'Showery, bright intervals', nl: 'Buien met opklaringen' },
  O: { en: 'Showery, becoming more unsettled', nl: 'Buien, wordt wisselvalliger' },
  P: { en: 'Changeable, some rain', nl: 'Wisselvallig, af en toe regen' },
  Q: { en: 'Unsettled, short fine intervals', nl: 'Wisselvallig, korte mooie perioden' },
  R: { en: 'Unsettled, rain later', nl: 'Wisselvallig, later regen' },
  S: { en: 'Unsettled, rain at times', nl: 'Wisselvallig, nu en dan regen' },
  T: { en: 'Very unsettled, finer at times', nl: 'Zeer wisselvallig, soms beter' },
  U: { en: 'Rain at times, worse later', nl: 'Nu en dan regen, later slechter' },
  V: { en: 'Rain at times, becoming very unsettled', nl: 'Nu en dan regen, wordt zeer wisselvallig' },
  W: { en: 'Rain at frequent intervals', nl: 'Vaak regen' },
  X: { en: 'Very unsettled, rain', nl: 'Zeer wisselvallig, regen' },
  Y: { en: 'Stormy, possibly improving', nl: 'Onstuimig, mogelijk beter' },
  Z: { en: 'Stormy, much rain', nl: 'Onstuimig, veel regen' },
};

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/** Adds a reading and drops readings older than HISTORY_KEEP_MS. Returns a new array. */
function addReading(history, pressure, time) {
  const list = Array.isArray(history) ? history.filter((r) => time - r.t <= HISTORY_KEEP_MS && r.t <= time) : [];
  list.push({ t: time, p: pressure });
  return list;
}

/**
 * Pressure change over 3 hours: newest reading minus the reading closest to 3 h old
 * (at least 2.5 h old). Returns null when there is no such reading yet.
 */
function pressureChange3h(history, now) {
  if (!Array.isArray(history) || history.length < 2) return null;
  const latest = history[history.length - 1];
  let best = null;
  for (const r of history) {
    const age = now - r.t;
    if (age < TREND_MIN_AGE_MS || age > TREND_MAX_AGE_MS) continue;
    if (!best || Math.abs(age - TREND_TARGET_MS) < Math.abs(now - best.t - TREND_TARGET_MS)) best = r;
  }
  if (!best) return null;
  return Math.round((latest.p - best.p) * 10) / 10;
}

/** 'falling' | 'steady' | 'rising' */
function trendOf(change) {
  if (change < -TREND_THRESHOLD) return 'falling';
  if (change > TREND_THRESHOLD) return 'rising';
  return 'steady';
}

function isFallingFast(change) {
  return typeof change === 'number' && change < FAST_FALL_THRESHOLD;
}

/** Summer = April to September (northern hemisphere). month: 1-12 */
function isSummer(month) {
  return month >= 4 && month <= 9;
}

/**
 * Zambretti number (1-32) from sea-level pressure (hPa), trend and month (1-12).
 * falling: Z = 127 - 0.12 P (winter: one step worse)
 * steady:  Z = 144 - 0.13 P
 * rising:  Z = 185 - 0.16 P (summer: one step better)
 */
function zambrettiNumber(pressure, trend, month) {
  const p = clamp(pressure, P_MIN, P_MAX);
  if (trend === 'falling') {
    let z = 127 - 0.12 * p;
    if (!isSummer(month)) z += 1;
    return clamp(Math.round(z), 1, 9);
  }
  if (trend === 'rising') {
    let z = 185 - 0.16 * p;
    if (isSummer(month)) z -= 1;
    return clamp(Math.round(z), 20, 32);
  }
  return clamp(Math.round(144 - 0.13 * p), 10, 19);
}

function zambrettiLetter(pressure, trend, month) {
  return Z_LETTERS[zambrettiNumber(pressure, trend, month)];
}

function forecastText(letter, language) {
  const entry = TEXTS[letter];
  if (!entry) return null;
  return entry[language] || entry.en;
}


/** Fog / dew risk: T - Td <= 2 °C and humidity >= 90 %. */
function fogRisk(temperature, dew, humidity) {
  if ([temperature, dew, humidity].some((v) => typeof v !== 'number')) return null;
  return temperature - dew <= 2 && humidity >= 90;
}

/** Frost / slippery risk: T <= 1 °C and (T - Td <= 2 °C or Td <= 0 °C). */
function frostRisk(temperature, dew) {
  if ([temperature, dew].some((v) => typeof v !== 'number')) return null;
  return temperature <= 1 && (temperature - dew <= 2 || dew <= 0);
}

module.exports = {
  HISTORY_KEEP_MS,
  LETTERS: Object.keys(TEXTS),
  TEXTS,
  addReading,
  pressureChange3h,
  trendOf,
  isFallingFast,
  zambrettiNumber,
  zambrettiLetter,
  forecastText,
  fogRisk,
  frostRisk,
};
