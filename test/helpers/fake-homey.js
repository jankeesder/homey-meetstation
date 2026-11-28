'use strict';

/**
 * A small stand-in for the `homey` module (which only exists on a Homey), so app.js, driver.js and
 * device.js can be tested. It implements just the parts this app uses. Timers run on a fake clock
 * (`clock.advance(ms)`), or on real timers for test/outage.js.
 */

const Module = require('node:module');
const { EventEmitter } = require('node:events');

const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/** Lets pending promise callbacks and setImmediate work run. */
async function settle(rounds = 20) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

class SimpleClass {
  constructor() {
    this.logs = [];
    this.errors = [];
    this.lines = []; // logs and errors in the order they happened
    this.log = (...args) => {
      const line = args.map(String).join(' ');
      this.logs.push(line);
      this.lines.push(line);
    };
    this.error = (...args) => {
      const line = args.map((a) => (a && a.message) || String(a)).join(' ');
      this.errors.push(line);
      this.lines.push(line);
    };
  }
}

class App extends SimpleClass {}

class Driver extends SimpleClass {
  constructor() {
    super();
    this.devices = [];
  }

  getDevices() { return [...this.devices]; }
}

class Device extends SimpleClass {
  constructor() {
    super();
    this._data = {};
    this._store = {};
    this._capabilities = new Map();
    this._options = new Map();
    this._listeners = new Map();
    this._available = true;
    this.unavailableMessage = null;
  }

  getData() { return this._data; }

  getStoreValue(key) { return this._store[key] === undefined ? null : copy(this._store[key]); }

  async setStoreValue(key, value) { this._store[key] = copy(value); }

  getCapabilities() { return [...this._capabilities.keys()]; }

  hasCapability(id) { return this._capabilities.has(id); }

  async addCapability(id) { if (!this._capabilities.has(id)) this._capabilities.set(id, null); }

  async removeCapability(id) {
    this._capabilities.delete(id);
    this._options.delete(id);
    this._listeners.delete(id);
  }

  getCapabilityValue(id) { return this._capabilities.has(id) ? this._capabilities.get(id) : null; }

  async setCapabilityValue(id, value) {
    if (!this._capabilities.has(id)) throw new Error(`Missing capability ${id}`);
    this._capabilities.set(id, value);
  }

  getCapabilityOptions(id) {
    if (!this._capabilities.has(id)) throw new Error(`Missing capability ${id}`);
    return copy(this._options.get(id) || {});
  }

  async setCapabilityOptions(id, options) { this._options.set(id, copy(options)); }

  registerCapabilityListener(id, fn) { this._listeners.set(id, fn); }

  /** As if the user flips the capability in the Homey app. */
  async userSets(id, value) {
    const listener = this._listeners.get(id);
    if (!listener) throw new Error(`No listener for ${id}`);
    await listener(value, {});
    this._capabilities.set(id, value);
  }

  getAvailable() { return this._available; }

  async setAvailable() {
    this._available = true;
    this.unavailableMessage = null;
  }

  async setUnavailable(message) {
    this._available = false;
    this.unavailableMessage = message;
  }
}

/**
 * Fake time: Date.now() and the Homey timers follow `now`; `advance(ms)` runs every timer that
 * comes due on the way, in order.
 */
function createClock(start = Date.UTC(2026, 10, 28, 8, 0, 0)) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  const realNow = Date.now;
  const add = (fn, ms, interval) => {
    const id = nextId;
    nextId += 1;
    timers.set(id, { fn, at: now + Math.max(0, Number(ms) || 0), ms: Math.max(1, Number(ms) || 0), interval });
    return id;
  };
  return {
    get now() { return now; },
    timers,
    install() { Date.now = () => now; },
    uninstall() { Date.now = realNow; },
    setTimeout: (fn, ms) => add(fn, ms, false),
    setInterval: (fn, ms) => add(fn, ms, true),
    clear: (id) => timers.delete(id),
    /** Timeouts (not intervals) that are waiting, with their delay from now. */
    pendingTimeouts: () => [...timers.values()].filter((t) => !t.interval).map((t) => t.at - now),
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        let due = null;
        for (const [id, t] of timers) if (t.at <= end && (!due || t.at < due[1].at)) due = [id, t];
        if (!due) break;
        const [id, t] = due;
        now = t.at;
        if (t.interval) t.at += t.ms; else timers.delete(id);
        t.fn();
        await settle();
      }
      now = end;
      await settle();
    },
  };
}

function realTimers() {
  const handles = new Set();
  return {
    setTimeout(fn, ms) {
      const h = setTimeout(() => { handles.delete(h); fn(); }, ms);
      handles.add(h);
      return h;
    },
    setInterval(fn, ms) {
      const h = setInterval(fn, ms);
      handles.add(h);
      return h;
    },
    clear(h) {
      clearTimeout(h);
      clearInterval(h);
      handles.delete(h);
    },
    clearAll() { for (const h of handles) this.clear(h); },
  };
}

function createHomey({
  clock = null, settings = {}, language = 'nl', location = null,
} = {}) {
  const timers = clock || realTimers();
  const store = new Map(Object.entries(settings).map(([k, v]) => [k, copy(v)]));
  const settingsEvents = new EventEmitter();
  const cards = {};
  const card = (id) => {
    cards[id] = cards[id] || {
      id,
      runListener: null,
      triggered: [],
      registerRunListener(fn) { this.runListener = fn; return this; },
      async trigger(device, tokens) { this.triggered.push({ device, tokens }); },
    };
    return cards[id];
  };
  const drivers = {};
  return {
    timers,
    cards,
    drivers: {
      getDriver(id) {
        if (!drivers[id]) throw new Error(`Driver ${id} not initialized`);
        return drivers[id];
      },
      add(id, driver) { drivers[id] = driver; },
    },
    flow: {
      getDeviceTriggerCard: card,
      getConditionCard: card,
      getActionCard: card,
    },
    __: (key, tokens) => (tokens ? `${key} ${JSON.stringify(tokens)}` : key),
    settings: Object.assign(settingsEvents, {
      store,
      get: (key) => (store.has(key) ? copy(store.get(key)) : null),
      set(key, value) {
        store.set(key, copy(value));
        settingsEvents.emit('set', key);
      },
      unset(key) {
        store.delete(key);
        settingsEvents.emit('unset', key);
      },
    }),
    i18n: { getLanguage: () => language },
    clock: { getTimezone: () => 'Europe/Amsterdam' },
    // Like Homey without the permission or without a location: throws.
    geolocation: {
      getLatitude() { if (!location) throw new Error('No location'); return location.latitude; },
      getLongitude() { if (!location) throw new Error('No location'); return location.longitude; },
    },
    setTimeout: (fn, ms) => timers.setTimeout(fn, ms),
    setInterval: (fn, ms) => timers.setInterval(fn, ms),
    clearTimeout: (id) => timers.clear(id),
    clearInterval: (id) => timers.clear(id),
  };
}

const fakeHomeyModule = {
  App, Driver, Device, createHomey, createClock, settle,
};

// Make require('homey') resolve to this fake module.
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function resolve(request, ...rest) {
  if (request === 'homey') return __filename;
  return originalResolve.call(this, request, ...rest);
};
require.cache[__filename].exports = fakeHomeyModule;

module.exports = fakeHomeyModule;
