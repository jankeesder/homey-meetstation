'use strict';

/**
 * Broker settings: checking, cleaning up and the one-time migration of 1.3.4 (pure helpers, testable).
 */

const DEFAULT_PORT = 1883;

// Up to 1.3.3 the app had this broker address built in. 1.3.4 has no default address any more; an
// installation that ran an older version keeps it as a stored setting (see migrateSettings).
const LEGACY_BROKER = '10.0.4.99';

const SETTING_KEYS = ['broker', 'port', 'username', 'password'];
const SETTINGS_VERSION = 2;

/** Port as a whole number 1-65535 (a number or numeric text); empty -> DEFAULT_PORT; otherwise null. */
function parsePort(value) {
  if (value === null || value === undefined || String(value).trim() === '') return DEFAULT_PORT;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return null;
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : null;
}

/**
 * Host (and an optional port typed with it) from what the user entered: "10.0.4.99",
 * "mqtt://10.0.4.99", "broker.local:1884", "[fd00::1]:1883". Returns { host, port | null } or null.
 */
function parseBroker(value) {
  let text = String(value ?? '').trim();
  if (!text) return null;
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ''); // mqtt://, tcp://, ...
  text = text.replace(/\/.*$/, ''); // a path or trailing slash

  let host = text;
  let port = null;
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(text);
  const hostPort = /^([^:]+):(\d+)$/.exec(text);
  if (bracketed) {
    [, host] = bracketed;
    port = bracketed[2] !== undefined ? parsePort(bracketed[2]) : null;
    if (bracketed[2] !== undefined && port === null) return null;
  } else if (hostPort) {
    [, host] = hostPort;
    port = parsePort(hostPort[2]);
    if (port === null) return null;
  }
  if (!host || /\s/.test(host)) return null;
  return { host, port };
}

/**
 * The connection to make, or why there is none:
 * { ok: true, host, port, username, password } | { ok: false, reason: 'not_configured' | 'invalid_broker' | 'invalid_port' }
 */
function brokerConfig({ broker, port, username, password } = {}) {
  if (broker === null || broker === undefined || String(broker).trim() === '') {
    return { ok: false, reason: 'not_configured' };
  }
  const parsed = parseBroker(broker);
  if (!parsed) return { ok: false, reason: 'invalid_broker' };
  const portNumber = parsed.port || parsePort(port);
  if (portNumber === null) return { ok: false, reason: 'invalid_port' };
  return {
    ok: true,
    host: parsed.host,
    port: portNumber,
    username: username ? String(username) : undefined,
    password: password ? String(password) : undefined,
  };
}

/**
 * Settings to write once when 1.3.4 starts for the first time. `values`: the stored settings (null
 * when not set). An installation that ran an older version (it stored its settings at every start)
 * keeps the address it connected to, also when that was only the built-in 10.0.4.99. A new
 * installation gets no address: the user sets one.
 */
function migrateSettings(values) {
  if (Number(values.settingsVersion) >= SETTINGS_VERSION) return {};
  const result = { settingsVersion: SETTINGS_VERSION };
  const hasBroker = typeof values.broker === 'string' && values.broker.trim() !== '';
  const ranBefore = SETTING_KEYS.some((key) => values[key] !== null && values[key] !== undefined);
  if (!hasBroker && ranBefore) result.broker = LEGACY_BROKER;
  return result;
}

module.exports = {
  DEFAULT_PORT,
  LEGACY_BROKER,
  SETTING_KEYS,
  SETTINGS_VERSION,
  parsePort,
  parseBroker,
  brokerConfig,
  migrateSettings,
};
