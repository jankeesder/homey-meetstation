'use strict';

/**
 * Pure helpers for the Meetstation MQTT conventions (no Homey dependencies, testable with node --test).
 */

// Sensor topic name -> Homey capability
const SENSOR_CAPABILITIES = {
  temperatuur: 'measure_temperature',
  luchtvochtigheid: 'measure_humidity',
  luchtdruk: 'measure_pressure.station',
  luchtdruk_zeeniveau: 'measure_pressure',
  dauwpunt: 'measure_temperature.dauwpunt',
  temperatuur_hygrometer: 'measure_temperature.hygrometer',
  lichtsterkte: 'measure_luminance',
  accuspanning: 'measure_voltage',
  paneelspanning: 'measure_voltage.paneel',
  'wifi-signaal': 'measure_signal_strength',
};

// Binary sensor topic name -> Homey capability (payload ON/OFF)
const BINARY_CAPABILITIES = {
  laden: 'meetstation_laden',
};

const UNKNOWN_INTERVAL_MIN = 15;

/**
 * Splits a topic into { station, kind, sensor }.
 * kind: 'modus' | 'ota' | 'sensor' | 'binary'; `capability` for the kinds that fill one.
 * Returns null for topics we ignore.
 */
function parseTopic(topic) {
  if (typeof topic !== 'string') return null;
  const parts = topic.split('/');
  if (parts.length === 2 && parts[0]) {
    if (parts[1] === 'modus') return { station: parts[0], kind: 'modus', capability: 'meetstation_modus' };
    if (parts[1] === 'ota_mode') return { station: parts[0], kind: 'ota' };
    return null;
  }
  if (parts.length === 4 && parts[0] && parts[1] === 'sensor' && parts[3] === 'state') {
    const capability = SENSOR_CAPABILITIES[parts[2]];
    if (!capability) return null;
    return { station: parts[0], kind: 'sensor', sensor: parts[2], capability };
  }
  if (parts.length === 4 && parts[0] && parts[1] === 'binary_sensor' && parts[3] === 'state') {
    const capability = BINARY_CAPABILITIES[parts[2]];
    if (!capability) return null;
    return { station: parts[0], kind: 'binary', sensor: parts[2], capability };
  }
  return null;
}

/** The state topic of a sensor capability (for clearing a retained message), or null. */
function topicForCapability(station, capability) {
  for (const [kind, map] of [['sensor', SENSOR_CAPABILITIES], ['binary_sensor', BINARY_CAPABILITIES]]) {
    const name = Object.keys(map).find((key) => map[key] === capability);
    if (name) return `${station}/${kind}/${name}/state`;
  }
  return null;
}

/** Parses a sensor payload. Returns null for nan, empty or garbage. */
function parseNumber(payload) {
  const text = String(payload ?? '').trim();
  if (!/^-?\d+(\.\d+)?$/.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

/** 'ON' / 'OFF' -> true / false; anything else -> null. */
function parseOnOff(payload) {
  const text = String(payload ?? '').trim().toUpperCase();
  if (text === 'ON') return true;
  if (text === 'OFF') return false;
  return null;
}

/**
 * Measuring interval in minutes from the modus text, e.g. "Normaal (5 min)" or the older
 * "normaal: elke 5 min (accu 3.92 V)". Unknown (also OTA, which measures in seconds) = 15.
 */
function intervalFromModus(modus) {
  const match = /(\d+)\s*min\b/i.exec(String(modus ?? '').replace(/\(accu[^)]*\)/gi, ''));
  if (!match) return UNKNOWN_INTERVAL_MIN;
  const minutes = Number(match[1]);
  return minutes > 0 ? minutes : UNKNOWN_INTERVAL_MIN;
}

/** True when the modus text reports OTA mode ("OTA: wakker, ..."). */
function isOtaModus(modus) {
  return /^\s*OTA\b/i.test(String(modus ?? ''));
}


// Never call a station silent sooner than this: in "Accu vol (1 min)" a single round with "Normaal (5 min)"
// is followed by 5 minutes of sleep, and if that modus message comes late or not at all, 3 x 1 min is too short.
const MIN_SILENCE_MIN = 15;

/** Milliseconds after which a station counts as silent: 3 x the current interval, at least 15 minutes. */
function silenceTimeoutMs(modus) {
  return Math.max(3 * intervalFromModus(modus), MIN_SILENCE_MIN) * 60 * 1000;
}

/** True when the station has been quiet longer than the limit for its last known modus. */
function isSilent(lastLive, now, modus) {
  return now - lastLive > silenceTimeoutMs(modus);
}

module.exports = {
  SENSOR_CAPABILITIES,
  BINARY_CAPABILITIES,
  parseTopic,
  topicForCapability,
  parseNumber,
  parseOnOff,
  intervalFromModus,
  isOtaModus,
  silenceTimeoutMs,
  isSilent,
  MIN_SILENCE_MIN,
};
