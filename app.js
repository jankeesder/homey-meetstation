'use strict';

const Homey = require('homey');
const mqtt = require('mqtt');
const { parseTopic } = require('./lib/meetstation');
const { LIMIT, createLimiter } = require('./lib/ratelimit');

const DEFAULTS = { broker: '10.0.4.99', port: 1883, username: '', password: '' };
const SETTING_KEYS = Object.keys(DEFAULTS);
const SUBSCRIPTIONS = ['+/modus', '+/ota_mode', '+/sensor/+/state', '+/binary_sensor/+/state'];
const RECONNECT_MS = 5000; // fixed wait between connection attempts (also when the first one fails)
const STATUS_LOG_MS = 15 * 60 * 1000; // one status line per station in the log

/**
 * One MQTT connection for the whole app. Keeps the last message per topic per station
 * (retained messages fill it right after connecting) and passes messages to the devices.
 */
class MeetstationApp extends Homey.App {
  async onInit() {
    // naam -> { topics: Map(topic -> payload), lastLive: ms | null, limiter, held: Map(topic -> retained), flushTimer }
    this.stations = new Map();
    this.status = { connected: false, error: null, since: null };

    for (const key of SETTING_KEYS) {
      if (this.homey.settings.get(key) === null) this.homey.settings.set(key, DEFAULTS[key]);
    }

    this.homey.settings.on('set', (key) => {
      if (!SETTING_KEYS.includes(key)) return;
      this.homey.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = this.homey.setTimeout(() => this.connect(), 1000);
    });

    this.connect();
    this.statusTimer = this.homey.setInterval(() => this.logStatus(), STATUS_LOG_MS);
    this.log('Meetstation app initialized');
  }

  async onUninit() {
    this.disconnect();
    this.homey.clearInterval(this.statusTimer);
    for (const station of this.stations.values()) this.homey.clearTimeout(station.flushTimer);
  }

  connect() {
    this.disconnect();

    const broker = String(this.homey.settings.get('broker') || DEFAULTS.broker).trim();
    const port = Number(this.homey.settings.get('port')) || DEFAULTS.port;
    const username = this.homey.settings.get('username') || undefined;
    const password = this.homey.settings.get('password') || undefined;

    this.log(`Connecting to mqtt://${broker}:${port}`);
    const client = mqtt.connect({
      host: broker,
      port,
      protocol: 'mqtt',
      username,
      password,
      clientId: `homey-meetstation-${Math.random().toString(16).slice(2, 10)}`,
      clean: true,
      keepalive: 60,
      reconnectPeriod: RECONNECT_MS,
      reconnectOnConnackError: true,
      resubscribe: false, // we subscribe ourselves on every connect
      connectTimeout: 15000,
    });
    this.client = client;

    // Subscribe on every connect (clean session: the broker forgets subscriptions on a reconnect).
    // The broker then sends the retained values again, so devices catch up without an app restart.
    client.on('connect', (connack) => {
      this.log(`MQTT connected${connack && connack.sessionPresent ? ' (session present)' : ''}, subscribing`);
      this.setStatus(true, null);
      client.subscribe(SUBSCRIPTIONS, { qos: 0 }, (err) => {
        if (err) this.error('Subscribe failed:', err.message);
        else this.log(`Subscribed to ${SUBSCRIPTIONS.join(', ')}`);
      });
    });
    client.on('reconnect', () => this.log(`MQTT reconnecting to ${broker}:${port}`));
    client.on('offline', () => this.log('MQTT offline'));
    client.on('end', () => this.log('MQTT connection ended'));
    client.on('message', (topic, payload, packet) => {
      try {
        this.onMessage(topic, payload.toString('utf8'), Boolean(packet && packet.retain));
      } catch (err) {
        this.error('Error handling message on', topic, err);
      }
    });
    client.on('error', (err) => {
      // A refused connection is an AggregateError with an empty message; the code says what happened.
      const reason = err.message || err.code || (err.errors && err.errors[0] && err.errors[0].code) || String(err);
      this.error('MQTT error:', reason);
      this.setStatus(false, reason);
    });
    client.on('close', () => {
      this.log(`MQTT connection closed (next attempt in ${RECONNECT_MS / 1000} s)`);
      this.setStatus(false, this.status.error);
    });
  }

  disconnect() {
    if (!this.client) return;
    const client = this.client;
    this.client = null;
    client.removeAllListeners();
    client.on('error', () => {});
    client.end(true);
    this.setStatus(false, null);
  }

  setStatus(connected, error) {
    if (this.status.connected !== connected) this.status.since = Date.now();
    this.status.connected = connected;
    this.status.error = error;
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
          () => this.flushHeld(parsed.station),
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
    this.log(`Status: MQTT ${this.isConnected() ? 'connected' : 'NOT connected'}`);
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

  async publishOtaMode(naam, on) {
    if (!this.isConnected()) throw new Error(this.homey.__('errors.not_connected'));
    const topic = `${naam}/ota_mode`;
    await this.client.publishAsync(topic, on ? 'ON' : 'OFF', { qos: 1, retain: true });
    this.log(`Published ${on ? 'ON' : 'OFF'} to ${topic}`);
  }

  /** Removes a retained message from the broker by publishing an empty retained message. */
  async clearRetained(topic) {
    if (!this.isConnected()) throw new Error(this.homey.__('errors.not_connected'));
    await this.client.publishAsync(topic, '', { qos: 1, retain: true });
    for (const station of this.stations.values()) station.topics.delete(topic);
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
