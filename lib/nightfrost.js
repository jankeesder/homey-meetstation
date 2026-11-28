'use strict';

/**
 * Night frost warning for the coming night: in a clear night the minimum temperature ends up near the
 * dew point. Plus sunrise and sunset from Homey's location. Pure functions without Homey dependencies.
 */

const { localHour } = require('./daystats');

const DAY_MS = 24 * 60 * 60 * 1000;
const RAD = Math.PI / 180;

// On when (at night) the dew point is at most ON_DEW, the temperature at most ON_TEMPERATURE and the
// pressure is not falling faster than PRESSURE_FALL (hPa per 3 h; falling = clouds and wind coming),
// or when the temperature is already at most FROST_NOW. Off when the dew point rises above OFF_DEW,
// or GRACE_MS after sunrise.
const ON_DEW = 1;
const ON_TEMPERATURE = 6;
const PRESSURE_FALL = -1;
const FROST_NOW = 1;
const OFF_DEW = 2;
const GRACE_MS = 2 * 60 * 60 * 1000;

// Without a location: night from 18:00 to 08:00 local time, sunrise taken as 08:00.
const FALLBACK_NIGHT_FROM = 18;
const FALLBACK_SUNRISE = 8;

/**
 * Sunrise and sunset (ms) around `ms`: of the solar day whose noon is nearest to `ms`, so `ms` before
 * that sunrise or after that sunset is night, also far from Greenwich (the UTC day would put the
 * morning in New Zealand after the previous sunset). Sunrise equation, accurate to a minute or two.
 * null when the sun doesn't rise or set that day.
 */
function sunTimes(ms, latitude, longitude) {
  const n = Math.round(ms / DAY_MS - 10957.5 + longitude / 360); // days since J2000 (1 Jan 2000, noon)
  const jStar = n - longitude / 360;
  const M = (357.5291 + 0.98560028 * jStar) % 360;
  const C = 1.9148 * Math.sin(M * RAD) + 0.02 * Math.sin(2 * M * RAD) + 0.0003 * Math.sin(3 * M * RAD);
  const lambda = (M + C + 180 + 102.9372) % 360;
  const transit = 2451545 + jStar + 0.0053 * Math.sin(M * RAD) - 0.0069 * Math.sin(2 * lambda * RAD);
  const sinDecl = Math.sin(lambda * RAD) * Math.sin(23.4397 * RAD);
  const cosDecl = Math.cos(Math.asin(sinDecl));
  const cosOmega = (Math.sin(-0.833 * RAD) - Math.sin(latitude * RAD) * sinDecl) / (Math.cos(latitude * RAD) * cosDecl);
  if (cosOmega < -1 || cosOmega > 1) return null;
  const omega = Math.acos(cosOmega) / RAD;
  const toMs = (julian) => Math.round((julian - 2440587.5) * DAY_MS);
  return { sunrise: toMs(transit - omega / 360), sunset: toMs(transit + omega / 360) };
}

/**
 * 'night' (sunset until sunrise), 'morning' (the GRACE_MS after sunrise: an alarm that is on stays
 * on, none turns on) or 'day'. `location` = { latitude, longitude } or null (fixed hours).
 */
function phase(now, location, timeZone) {
  const sun = location ? sunTimes(now, location.latitude, location.longitude) : null;
  if (sun) {
    if (now < sun.sunrise || now >= sun.sunset) return 'night';
    return now < sun.sunrise + GRACE_MS ? 'morning' : 'day';
  }
  const hour = localHour(now, timeZone);
  if (hour >= FALLBACK_NIGHT_FROM || hour < FALLBACK_SUNRISE) return 'night';
  return hour < FALLBACK_SUNRISE + GRACE_MS / 3600000 ? 'morning' : 'day';
}

/**
 * Whether the night frost alarm should be on. `pressureChange` (hPa per 3 h) may be null (no
 * pressure sensor, or not enough history). Returns null when temperature or dew point is unknown.
 */
function nightFrost({
  phase: when, temperature, dew, pressureChange = null, wasOn = false,
}) {
  if (typeof temperature !== 'number' || typeof dew !== 'number') return null;
  if (when === 'day') return false;
  if (wasOn) return dew <= OFF_DEW;
  if (when !== 'night') return false;
  if (temperature <= FROST_NOW) return true;
  const pressureOk = typeof pressureChange !== 'number' || pressureChange >= PRESSURE_FALL;
  return dew <= ON_DEW && temperature <= ON_TEMPERATURE && pressureOk;
}

module.exports = {
  ON_DEW,
  ON_TEMPERATURE,
  PRESSURE_FALL,
  FROST_NOW,
  OFF_DEW,
  GRACE_MS,
  sunTimes,
  phase,
  nightFrost,
};
