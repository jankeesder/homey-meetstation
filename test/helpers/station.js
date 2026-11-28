'use strict';

/**
 * Builds the app, the driver and devices on the fake Homey, wired like Homey does it, with a fake
 * MQTT client per connection attempt that the test drives (accept, refuse, drop, deliver).
 */

const { EventEmitter } = require('node:events');
const fake = require('./fake-homey');
const caps = require('../../lib/capabilities');
const MeetstationApp = require('../../app');
const MeetstationDriver = require('../../drivers/meetstation/driver');
const MeetstationDevice = require('../../drivers/meetstation/device');

class FakeMqttClient extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.connected = false;
    this.ended = false;
    this.subscribed = [];
    this.published = [];
    this.publishBehaviour = 'ack'; // 'ack' | 'hang' (never confirmed) | 'fail-on-end' (fails when the client is closed)
    this.pendingPublishes = [];
  }

  subscribe(topics, opts, cb) {
    this.subscribed.push(...topics);
    if (cb) cb(null);
    return this;
  }

  publishAsync(topic, payload, opts) {
    this.published.push({ topic, payload: String(payload), opts });
    if (this.publishBehaviour === 'hang') return new Promise(() => {});
    if (this.publishBehaviour === 'fail-on-end') return new Promise((resolve, reject) => this.pendingPublishes.push(reject));
    return Promise.resolve();
  }

  end() {
    this.ended = true;
    this.connected = false;
    // Like mqtt.js with reconnectPeriod 0 and a clean session: a forced end fails waiting publishes.
    for (const reject of this.pendingPublishes.splice(0)) reject(new Error('client disconnecting'));
    return this;
  }

  // ---- driven by the test ----

  accept() {
    this.connected = true;
    this.emit('connect', { sessionPresent: false });
  }

  refuse(code = 'ECONNREFUSED') {
    const err = new AggregateError([Object.assign(new Error(''), { code })], '');
    err.code = code;
    this.emit('error', err);
    this.emit('close');
  }

  drop() {
    this.connected = false;
    this.emit('close');
  }

  deliver(topic, payload, { retain = false } = {}) {
    this.emit('message', topic, Buffer.from(String(payload)), { retain });
  }
}

/** Settings as 1.3.4 stores them after the first start. */
const CONFIGURED = {
  broker: '10.0.4.99', port: 1883, username: '', password: '', settingsVersion: 2,
};

async function createApp({
  clock = null, settings = CONFIGURED, realClient = false, location = null,
} = {}) {
  const homey = fake.createHomey({ clock, settings, location });
  const app = new MeetstationApp();
  app.homey = homey;
  homey.app = app;
  const clients = [];
  const attempts = []; // Date.now() of every connection attempt
  const createReal = app.createClient.bind(app);
  app.createClient = (options) => {
    attempts.push(Date.now());
    const client = realClient ? createReal(options) : new FakeMqttClient(options);
    clients.push(client);
    return client;
  };
  await app.onInit();
  const driver = new MeetstationDriver();
  driver.homey = homey;
  await driver.onInit();
  homey.drivers.add('meetstation', driver);
  return {
    homey, app, driver, clients, attempts, get client() { return clients[clients.length - 1]; },
  };
}

/** Capabilities a station gets at pairing for the topics it sends. */
const FULL_STATION = caps.capabilitiesFor([
  'measure_temperature', 'measure_humidity', 'measure_temperature.dauwpunt', 'measure_pressure',
  'measure_pressure.station', 'measure_voltage', 'measure_signal_strength', 'meetstation_modus',
]);

async function addDevice(ctx, {
  naam = 'meetstation-1', capabilities = FULL_STATION, store = {}, before = null,
} = {}) {
  const device = new MeetstationDevice();
  device.homey = ctx.homey;
  device.driver = ctx.driver;
  device._data = { naam };
  device._store = JSON.parse(JSON.stringify(store));
  for (const cap of capabilities) device._capabilities.set(cap, null);
  if (before) before(device);
  ctx.driver.devices.push(device);
  await device.onInit();
  await fake.settle();
  return device;
}

/** One measuring round of a station: every sensor live, plus the modus when given. */
function round(client, naam, { modus = null, values = {}, retain = false } = {}) {
  const sensors = {
    temperatuur: 8.4, luchtvochtigheid: 81, dauwpunt: 5.3, luchtdruk_zeeniveau: 1013.2, luchtdruk: 1011.9,
    accuspanning: 3.95, 'wifi-signaal': -67, ...values,
  };
  for (const [sensor, value] of Object.entries(sensors)) {
    client.deliver(`${naam}/sensor/${sensor}/state`, value, { retain });
  }
  if (modus) client.deliver(`${naam}/modus`, modus, { retain });
}

module.exports = {
  FakeMqttClient, CONFIGURED, FULL_STATION, createApp, addDevice, round,
};
