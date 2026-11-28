'use strict';

const Homey = require('homey');
const mqtt = require('mqtt');
const { parseTopic } = require('./lib/meetstation');
const { LIMIT, createLimiter } = require('./lib/ratelimit');
const { SETTING_KEYS, brokerConfig, migrateSettings } = require('./lib/config');

const SUBSCRIPTIONS = ['+/modus', '+/ota_mode', '+/sensor/+/state', '+/binary_sensor/+/state'];
// Wait between connection attempts: starts at 5 s, doubles up to 30 s, back to 5 s after a connection.
const RECONNECT_MIN_MS = 5 * 1000;
const RECONNECT_MAX_MS = 30 * 1000;
const SETTINGS_DEBOUNCE_MS = 1000; // the settings page saves the fields one by one
const PUBLISH_TIMEOUT_MS = 10 * 1000; // a publish the broker doesn't confirm in time fails
const STATUS_LOG_MS = 15 * 60 * 1000; // one status line per station in the log

/** Short reason of an MQTT error. A refused connection is an AggregateError with an empty message. */
function errorReason(err) {
  if (!err) return 'unknown error';
  return err.message || err.code || (err.errors && err.errors[0] && err.errors[0].code) || String(err);
}

/**
 * One MQTT connection for the whole app. Keeps the last message per topic per station
 * (retained messages fill it right after connecting) and passes messages to the devices.
 */
class MeetstationApp extends Homey.App {
  async onInit() {
    // naam -> { topics: Map(topic -> payload), lastLive: ms | null, limiter, held: Map(topic -> retained), flushTimer }
    this.stations = new Map();
    this.client = null;
    this.status = { connected: false, error: null, since: Date.now() };
    this.reconnectDelay = RECONNECT_MIN_MS;
    this.attempts = 0; // failed attempts since the connection was lost
    this.lostAt = null;

    this.migrateSettings();

    const onSettingChanged = (key) => {
      if (!SETTING_KEYS.includes(key)) return;
      this.homey.clearTimeout(this.settingsTimer);
      this.settingsTimer = this.homey.setTimeout(() => this.safely('Reconnect after settings change', () => this.connect()), SETTINGS_DEBOUNCE_MS);
    };
    this.homey.settings.on('set', onSettingChanged);
    this.homey.settings.on('unset', onSettingChanged);

    this.safely('Connecting', () => this.connect());
    this.statusTimer =this.homey.setInterval(() => this.safely('Status log', () => this.logStatus()), STATUS_LOG_MS);
    this.log('Meetstation app initialized');
  }

  async onUninit() {
    this.homey.clearTimeout(this.settingsTimer);
    this.homey.clearTimeout(this.retryTimer);
    this.homey.clearInterval(this.statusTimer);
    for (const station of this.stations.values()) this.homey.clearTimeout(station.flushTimer);
    this.dispose();
  }

  /** Runs `fn` and logs instead of throwing: for timers and event handlers, where an error would crash the app. */
  safely(label, fn) {
    try {
      const result = fn();
      if (result && typeof result.catch === 'function') result.catch((err) => this.error(`${label} failed:`, err));
    } catch (err) {
      this.error(`${label} failed:`, err);
    }
  }

  /** 1.3.4 has no built-in broker address: an existing installation keeps the one it used. */
  migrateSettings() {
    const values = {};
    for (const key of [...SETTING_KEYS, 'settingsVersion']) values[key] = this.homey.settings.get(key);
    const changes = migrateSettings(values);
    for (const [key, value] of Object.entries(changes)) this.homey.settings.set(key, value);
    if (changes.broker) this.log(`Stored the broker address used so far as a setting: ${changes.broker}`);
  }

  /** (Re)connects with the current settings; called at start and after a settings change. */
  connect() {
    this.homey.clearTimeout(this.retryTimer);
    this.dispose();
    this.reconnectDelay = RECONNECT_MIN_MS;
    this.attempts = 0;
    this.lostAt = null;
    this.status = { connected: false, error: null, since: Date.now() }; // new settings: log the outcome afresh

    const config = brokerConfig(Object.fromEntries(SETTING_KEYS.map((key) => [key, this.homey.settings.get(key)])));
    this.config = config;
    if (!config.ok) {
      this.setStatus(false, this.homey.__(`errors.${config.reason}`));
      return;
    }
    this.log(`Connecting to mqtt://${config.host}:${config.port}`);
    this.openClient();
  }

  /** Separate method so the tests can replace the MQTT client. */
  createClient(options) {
    return mqtt.connect(options);
  }

  /**
   * One connection attempt with a new client. mqtt.js does not reconnect by itself (reconnectPeriod 0):
   * after a close the app waits (5 s, 10 s, 20 s, 30 s, 30 s, ...) and starts a new client. Disposing
   * the old client fails its unconfirmed publishes right away instead of leaving them waiting.
   */
  openClient() {
    this.dispose();
    if (this.lostAt !== null) this.attempts += 1;
    const { host, port, username, password } = this.config;
    let client;
    try {
      client = this.createClient({
        host,
        port,
        protocol: 'mqtt',
        username,
        password,
        clientId: `homey-meetstation-${Math.random().toString(16).slice(2, 10)}`,
        clean: true,
        keepalive: 60,
        reconnectPeriod: 0,
        resubscribe: false, // we subscribe ourselves on every connect
        connectTimeout: 15000,
      });
    } catch (err) {
      // E.g. an invalid port that got past the settings check: never crash, try again later.
      this.connectionFailed(errorReason(err));
      return;
    }
    this.client = client;
    let lastError = null;

    const on = (event, handler) => client.on(event, (...args) => {
      if (this.client !== client) return; // an old client
      this.safely(`MQTT ${event}`, () => handler(...args));
    });

    // Subscribe on every connect (clean session: the broker forgets subscriptions). The broker then
    // sends the retained values again, so devices catch up without an app restart.
    on('connect', () => {
      this.setStatus(true, null);
      this.reconnectDelay = RECONNECT_MIN_MS;
      this.attempts = 0;
      this.lostAt = null;
      client.subscribe(SUBSCRIPTIONS, { qos: 0 }, (err) => {
        if (err) this.error('Subscribe failed:', errorReason(err));
      });
    });
    on('message', (topic, payload, packet) => {
      try {
        this.onMessage(topic, payload.toString('utf8'), Boolean(packet && packet.retain));
      } catch (err) {
        this.error('Error handling message on', topic, err);
      }
    });
    on('error', (err) => {
      lastError = errorReason(err);
    });
    on('close', () => {
      this.connectionFailed(lastError || this.homey.__('errors.connection_lost'));
    });
  }

  /** The current attempt failed or the connection was lost: dispose the client and plan the next attempt. */
  connectionFailed(reason) {
    this.dispose();
    if (this.lostAt === null) this.lostAt = Date.now();
    this.setStatus(false, reason);
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(delay * 2, RECONNECT_MAX_MS);
    this.homey.clearTimeout(this.retryTimer);
    this.retryTimer = this.homey.setTimeout(() => this.safely('MQTT reconnect', () => this.openClient()), delay);
  }

  dispose() {
    if (!this.client) return;
    const client = this.client;
    this.client = null;
    client.removeAllListeners();
    client.on('error', () => {});
    try {
      client.end(true);
    } catch (err) {
      this.error('Closing the MQTT client failed:', errorReason(err));
    }
  }

  /** Keeps the status for the settings page and logs only when it changes (not every attempt). */
  setStatus(connected, error) {
    const previous = this.status;
    if (previous.connected === connected && previous.error === error) return;
    this.status = { connected, error, since: previous.connected === connected ? previous.since : Date.now() };

    const where = this.config && this.config.ok ? `${this.config.host}:${this.config.port}` : '-';
    if (connected) {
      const after = this.lostAt ? ` again after ${Math.round((Date.now() - this.lostAt) / 1000)} s (attempt ${this.attempts})` : '';
      this.log(`MQTT connected${after} to ${where}, subscribing to ${SUBSCRIPTIONS.join(', ')}`);
    } else if (previous.connected) {
      this.error(`MQTT connection to ${where} lost: ${error}; trying again after 5 s, then up to every 30 s`);
    } else {
      this.error(`MQTT not connected to ${where}: ${error}`);
    }
  }

  onMessage(topic, payload, retained) {
    const parsed = parseTopic(topic);
    if (!parsed) return; // also <naam>/debug and <naam>/switch/...: not subscribed, and ignored here

    // An empty retained message clears a topic on the broker (e.g. a sensor that was removed).
    if (payload === '') {
      const known = this.stations.get(parsed.station);
      if (known) known.topics.delete(topic);
      return;
    }

    let station = this.stations.get(parsed.station);
    if (!station) {
      station = {
        topics: new Map(), lastLive: null, limiter: createLimiter(), held: new Map(), flushTimer: null,
        counts: { received: 0, live: 0, held: 0 }, // since the last status line
      };
      this.stations.set(parsed.station, station);
    }
    station.topics.set(topic, payload);
    station.counts.received += 1;
    if (!retained) station.counts.live += 1;
    // Our own ota_mode publish is no sign of life from the station.
    if (!retained && parsed.kind !== 'ota') station.lastLive = Date.now();

    // Safety net: more than LIMIT messages per minute -> one warning, hold the rest of the minute and
    // pass on only the newest value per topic when the minute ends.
    const { allowed, firstBlocked, windowEndsAt } = station.limiter.hit(Date.now());
    if (!allowed) {
      station.counts.held += 1;
      station.held.set(topic, retained && station.held.get(topic) !== false);
      if (firstBlocked) {
        this.error(`${parsed.station} sends more than ${LIMIT} messages per minute (last: ${topic}); `
          + 'ignoring the rest of this minute, then using the newest value per topic');
        this.homey.clearTimeout(station.flushTimer);
        station.flushTimer = this.homey.setTimeout(
          () => this.safely('Passing on held messages', () => this.flushHeld(parsed.station)),
          Math.max(0, windowEndsAt - Date.now()),
        );
      }
      return;
    }
    this.dispatch(parsed, payload, retained);
  }

  /**
   * One line per station: what came in since the last line and how the device is doing. Shows the
   * difference between "the app received nothing" and "the app received messages but did not process them".
   */
  logStatus() {
    const clock = (ms) => (ms ? new Date(ms).toLocaleTimeString('nl-NL', { timeZone: this.homey.clock.getTimezone(), hour12: false }) : '-');
    let devices = [];
    try { devices = this.homey.drivers.getDriver('meetstation').getDevices(); } catch (err) { /* driver not ready */ }
    this.log(`Status: MQTT ${this.isConnected() ? 'connected' : `NOT connected (${this.status.error || '-'})`}`);
    for (const [naam, station] of this.stations) {
      const { received, live, held } = station.counts;
      const device = devices.find((d) => d.getData().naam === naam);
      const dev = device && device.getQueueStatus ? device.getQueueStatus() : null;
      const modus = station.topics.get(`${naam}/modus`);
      this.log(`Status ${naam}: ${received} messages in ${STATUS_LOG_MS / 60000} min (${live} live, ${held} held back), `
        + `last live ${clock(station.lastLive)}, modus "${modus || '-'}"`
        + (dev ? `; device: last live ${clock(dev.lastLive)}, ${dev.waiting} waiting${dev.busy ? ', busy' : ''}, `
          + `${dev.available ? 'available' : 'UNAVAILABLE'}` : '; no device'));
      station.counts = { received: 0, live: 0, held: 0 };
    }
  }

  /** Passes the newest value of every held-back topic of a station on, once. */
  flushHeld(naam) {
    const station = this.stations.get(naam);
    if (!station) return;
    const held = [...station.held.entries()];
    station.held.clear();
    for (const [topic, retained] of held) {
      const payload = station.topics.get(topic);
      if (payload !== undefined) this.dispatch(parseTopic(topic), payload, retained);
    }
  }

  dispatch(parsed, payload, retained) {
    let devices = [];
    try {
      devices = this.homey.drivers.getDriver('meetstation').getDevices();
    } catch (err) {
      return; // driver not ready yet; devices read the cache in onInit
    }
    for (const device of devices) {
      if (device.ready && device.getData().naam === parsed.station) device.onMqttMessage(parsed, payload, retained);
    }
  }

  /** Cached messages of a station, in arrival order, for filling a device at startup. */
  getStationMessages(naam) {
    const station = this.stations.get(naam);
    if (!station) return [];
    return [...station.topics.entries()].map(([topic, payload]) => ({ topic, payload }));
  }

  getStationLastLive(naam) {
    const station = this.stations.get(naam);
    return station ? station.lastLive : null;
  }

  getStationNames() {
    return [...this.stations.entries()]
      .filter(([, s]) => [...s.topics.keys()].some((t) => parseTopic(t).kind !== 'ota'))
      .map(([naam]) => naam)
      .sort();
  }

  isConnected() {
    return Boolean(this.client && this.client.connected);
  }

  /** Why there is no connection, for the user (pairing, Flow cards). */
  connectionProblem() {
    if (this.config && !this.config.ok) return this.homey.__(`errors.${this.config.reason}`);
    return this.homey.__('errors.not_connected');
  }

  /** Publishes a retained message with QoS 1; fails when the broker doesn't confirm it in time. */
  async publishRetained(topic, payload) {
    if (!this.isConnected()) throw new Error(this.connectionProblem());
    let timer;
    const timeout = new Promise((resolve, reject) => {
      timer = this.homey.setTimeout(() => reject(new Error(this.homey.__('errors.publish_timeout'))), PUBLISH_TIMEOUT_MS);
    });
    try {
      await Promise.race([this.client.publishAsync(topic, payload, { qos: 1, retain: true }), timeout]);
    } finally {
      this.homey.clearTimeout(timer);
    }
  }

  async publishOtaMode(naam, on) {
    const topic = `${naam}/ota_mode`;
    await this.publishRetained(topic, on ? 'ON' : 'OFF');
    this.log(`Published ${on ? 'ON' : 'OFF'} to ${topic}`);
  }

  /** Removes a retained message from the broker by publishing an empty retained message. */
  async clearRetained(topic) {
    await this.publishRetained(topic, '');
    const parsed = parseTopic(topic);
    const station = parsed && this.stations.get(parsed.station);
    if (station) station.topics.delete(topic);
    this.log(`Cleared retained message on ${topic}`);
  }

  getStatus() {
    return {
      connected: this.isConnected(),
      error: this.status.error,
      since: this.status.since,
      stations: this.getStationNames(),
    };
  }
}

module.exports = MeetstationApp;
