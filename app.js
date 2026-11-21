'use strict';

const Homey = require('homey');
const mqtt = require('mqtt');
const { parseTopic } = require('./lib/meetstation');

const DEFAULTS = { broker: '10.0.4.99', port: 1883, username: '', password: '' };
const SETTING_KEYS = Object.keys(DEFAULTS);
const SUBSCRIPTIONS = ['+/modus', '+/ota_mode', '+/sensor/+/state', '+/binary_sensor/+/state'];

/**
 * One MQTT connection for the whole app. Keeps the last message per topic per station
 * (retained messages fill it right after connecting) and passes messages to the devices.
 */
class MeetstationApp extends Homey.App {
  async onInit() {
    this.stations = new Map(); // naam -> { topics: Map(topic -> payload string), lastLive: ms | null }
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
    this.log('Meetstation app initialized');
  }

  async onUninit() {
    this.disconnect();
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
      reconnectPeriod: 10000,
      reconnectOnConnackError: true,
      connectTimeout: 15000,
    });
    this.client = client;

    client.on('connect', () => {
      this.log('MQTT connected');
      this.setStatus(true, null);
      client.subscribe(SUBSCRIPTIONS, { qos: 0 }, (err) => {
        if (err) this.error('Subscribe failed:', err.message);
      });
    });
    client.on('message', (topic, payload, packet) => {
      try {
        this.onMessage(topic, payload.toString('utf8'), Boolean(packet && packet.retain));
      } catch (err) {
        this.error('Error handling message on', topic, err);
      }
    });
    client.on('error', (err) => {
      this.error('MQTT error:', err.message);
      this.setStatus(false, err.message);
    });
    client.on('close', () => {
      if (this.status.connected) this.log('MQTT connection closed');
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
    if (!parsed) return;

    // An empty retained message clears a topic on the broker (e.g. a sensor that was removed).
    if (payload === '') {
      const known = this.stations.get(parsed.station);
      if (known) known.topics.delete(topic);
      return;
    }

    let station = this.stations.get(parsed.station);
    if (!station) {
      station = { topics: new Map(), lastLive: null };
      this.stations.set(parsed.station, station);
    }
    station.topics.set(topic, payload);
    // Our own ota_mode publish is no sign of life from the station.
    if (!retained && parsed.kind !== 'ota') station.lastLive = Date.now();

    let devices = [];
    try {
      devices = this.homey.drivers.getDriver('meetstation').getDevices();
    } catch (err) {
      return; // driver not ready yet; devices read the cache in onInit
    }
    for (const device of devices) {
      if (device.ready && device.getData().naam === parsed.station) {
        device.onMqttMessage(parsed, payload, retained).catch(this.error);
      }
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
