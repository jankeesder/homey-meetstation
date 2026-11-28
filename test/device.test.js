'use strict';

const fake = require('./helpers/fake-homey');

const {
  describe, it, beforeEach, afterEach,
} = require('node:test');
const assert = require('node:assert/strict');
const caps = require('../lib/capabilities');
const { createApp, addDevice, round } = require('./helpers/station');

const NAAM = 'meetstation-1';
const MIN = 60 * 1000;

describe('device: availability', () => {
  let clock;
  beforeEach(() => {
    clock = fake.createClock();
    clock.install();
  });
  afterEach(() => clock.uninstall());

  /** Advances in steps of 30 s (the check interval) and returns the moments the device was unavailable. */
  async function watch(device, ms) {
    const unavailable = [];
    for (let t = 0; t < ms; t += 30 * 1000) {
      await clock.advance(30 * 1000);
      if (!device.getAvailable()) unavailable.push(new Date(clock.now).toISOString());
    }
    return unavailable;
  }

  async function startStation(modus) {
    const ctx = await createApp({ clock });
    ctx.client.accept();
    round(ctx.client, NAAM, { modus, retain: true }); // what the broker has retained
    const device = await addDevice(ctx);
    return { ctx, device };
  }

  it('stays available after a round with "Normaal (5 min)" (28 November)', async () => {
    const { ctx, device } = await startStation('Accu vol (1 min)');
    const unavailable = [];
    for (let i = 0; i < 10; i += 1) {
      round(ctx.client, NAAM, { modus: 'Accu vol (1 min)' });
      unavailable.push(...await watch(device, MIN));
    }
    // The round that switches to 5 minutes, then an hour of normal rounds.
    for (let i = 0; i < 12; i += 1) {
      round(ctx.client, NAAM, { modus: 'Normaal (5 min)' });
      unavailable.push(...await watch(device, 5 * MIN));
    }
    assert.deepEqual(unavailable, []);
    assert.equal(device.getCapabilityValue('meetstation_modus'), 'Normaal (5 min)');
  });

  it('stays available when the modus message of that round goes missing', async () => {
    const { ctx, device } = await startStation('Accu vol (1 min)');
    round(ctx.client, NAAM, { modus: 'Accu vol (1 min)' });
    await watch(device, MIN);
    // The station switched to 5 minutes, but the app only got the sensor values: the old modus stays.
    const unavailable = [];
    for (let i = 0; i < 6; i += 1) {
      round(ctx.client, NAAM);
      unavailable.push(...await watch(device, 5 * MIN));
    }
    assert.deepEqual(unavailable, []);
    assert.equal(device.getCapabilityValue('meetstation_modus'), 'Accu vol (1 min)');
  });

  it('goes unavailable only after 3 x 5 min of silence and back with the next round', async () => {
    const { ctx, device } = await startStation('Normaal (5 min)');
    round(ctx.client, NAAM, { modus: 'Normaal (5 min)' });
    await fake.settle();
    assert.deepEqual(await watch(device, 15 * MIN), []); // 15 min is the limit itself
    await watch(device, MIN);
    assert.equal(device.getAvailable(), false);
    assert.match(device.unavailableMessage, /^device\.no_data_since/);

    round(ctx.client, NAAM, { modus: 'Normaal (5 min)' });
    await fake.settle();
    assert.equal(device.getAvailable(), true);
  });

  it('says so when the broker is gone, and switches the message when it is back', async () => {
    const { ctx, device } = await startStation('Normaal (5 min)');
    round(ctx.client, NAAM, { modus: 'Normaal (5 min)' });
    await fake.settle();
    ctx.client.drop(); // the next attempt (a new client) does not get through
    await watch(device, 16 * MIN);
    assert.equal(device.getAvailable(), false);
    assert.match(device.unavailableMessage, /^device\.no_broker/);

    // Connected again: the retained values are no sign of life, so still unavailable, but now "no data".
    ctx.client.accept();
    round(ctx.client, NAAM, { modus: 'Normaal (5 min)', retain: true });
    await watch(device, MIN);
    assert.equal(device.getAvailable(), false);
    assert.match(device.unavailableMessage, /^device\.no_data_since/);

    round(ctx.client, NAAM, { modus: 'Normaal (5 min)' });
    await fake.settle();
    assert.equal(device.getAvailable(), true);
  });
});

describe('device: robustness (1.3.4)', () => {
  let clock;
  beforeEach(() => {
    clock = fake.createClock();
    clock.install();
  });
  afterEach(() => clock.uninstall());

  it('a capability that cannot be added does not stop the device', async () => {
    const ctx = await createApp({ clock });
    ctx.client.accept();
    const device = await addDevice(ctx, {
      capabilities: caps.capabilitiesFor(['measure_temperature', 'measure_voltage', 'meetstation_modus'])
        .filter((c) => c !== 'measure_battery'),
      before: (d) => {
        const add = d.addCapability.bind(d);
        d.addCapability = async (id) => {
          if (id === 'measure_battery') throw new Error('Homey says no');
          return add(id);
        };
      },
    });
    assert.ok(device.errors.some((l) => /Adding capability measure_battery failed: Homey says no/.test(l)));
    assert.equal(device.ready, true);
    round(ctx.client, NAAM, { modus: 'Normaal (5 min)', values: { temperatuur: 12.5 } });
    await fake.settle();
    assert.equal(device.getCapabilityValue('measure_temperature'), 12.5);
    assert.equal(device.getAvailable(), true);
    assert.ok(clock.timers.size > 0, 'availability check runs');
  });

  it('an unexpected error at the start makes the device unavailable with the reason', async () => {
    const ctx = await createApp({ clock });
    const device = await addDevice(ctx, {
      before: (d) => { d.getData = () => { throw new Error('kapot'); }; },
    });
    assert.equal(device.getAvailable(), false);
    assert.equal(device.unavailableMessage, 'device.init_failed {"reason":"kapot"}');
  });

  it('the repair and messages never run at the same time', async () => {
    const ctx = await createApp({ clock });
    ctx.client.accept();
    // Out of order, as after an older version added the forecast later.
    const device = await addDevice(ctx, {
      capabilities: ['measure_temperature', 'meetstation_modus', 'meetstation_updatemodus', 'measure_pressure',
        'meetstation_voorspelling', 'meetstation_drukverandering'],
    });
    const remove = device.removeCapability.bind(device);
    device.removeCapability = async (id) => {
      await new Promise((resolve) => setImmediate(resolve)); // Homey takes its time
      return remove(id);
    };
    let repairing = false;
    let overlap = false;
    const repair = device.repair.bind(device);
    device.repair = async (options) => {
      repairing = true;
      try { return await repair(options); } finally { repairing = false; }
    };
    const handle = device.handleMessage.bind(device);
    device.handleMessage = async (...args) => {
      if (repairing) overlap = true;
      return handle(...args);
    };

    const result = device.applyRepair({ reorder: true });
    ctx.client.deliver(`${NAAM}/sensor/luchtdruk_zeeniveau/state`, '1009.1');
    ctx.client.deliver(`${NAAM}/sensor/temperatuur/state`, '7.5');
    const { reordered } = await result;
    await fake.settle();

    assert.equal(overlap, false);
    assert.deepEqual(reordered, ['measure_pressure', 'meetstation_modus', 'meetstation_updatemodus',
      'meetstation_voorspelling', 'meetstation_drukverandering',
      // 1.4.0: added at the start of the device (derived from the temperature), so after the forecast
      'measure_temperature.max_vandaag', 'measure_temperature.min_vandaag', 'measure_temperature.max_gisteren',
      'measure_temperature.min_gisteren', 'meetstation_dagsoort', 'alarm_generic.hittegolf']);
    assert.deepEqual(device.getCapabilities(), caps.sortByOrder(device.getCapabilities()));
    assert.equal(device.getCapabilityValue('measure_pressure'), 1009.1);
    assert.equal(device.getCapabilityValue('measure_temperature'), 7.5);
  });

  it('a value that cannot be set fires no Flow trigger', async () => {
    const ctx = await createApp({ clock });
    ctx.client.accept();
    ctx.client.deliver(`${NAAM}/modus`, 'Normaal (5 min)', { retain: true });
    const device = await addDevice(ctx);
    const set = device.setCapabilityValue.bind(device);
    device.setCapabilityValue = async (id, value) => {
      if (id === 'meetstation_modus') throw new Error('not now');
      return set(id, value);
    };
    ctx.client.deliver(`${NAAM}/modus`, 'Accu vol (1 min)');
    await fake.settle();
    assert.equal(ctx.homey.cards.modus_changed.triggered.length, 0);
    assert.ok(device.errors.some((l) => /Setting meetstation_modus failed: not now/.test(l)));
  });

  it('writes the pressure history at most every 5 minutes, and the newest one when stopping', async () => {
    const ctx = await createApp({ clock });
    ctx.client.accept();
    const device = await addDevice(ctx);
    let writes = 0;
    const setStore = device.setStoreValue.bind(device);
    device.setStoreValue = async (key, value) => {
      if (key === 'pressureHistory') writes += 1;
      return setStore(key, value);
    };
    // OTA mode: a pressure reading every 30 s for 10 minutes.
    for (let i = 0; i < 20; i += 1) {
      ctx.client.deliver(`${NAAM}/sensor/luchtdruk_zeeniveau/state`, String(1010 + i / 10));
      await clock.advance(30 * 1000);
    }
    assert.ok(writes <= 3, `${writes} writes`);
    assert.equal(device.history.length, 10); // one point per ~minute
    await device.onUninit();
    assert.deepEqual(device.getStoreValue('pressureHistory'), device.history);
  });

  it('the OTA switch and the Flow card publish ota_mode', async () => {
    const ctx = await createApp({ clock });
    ctx.client.accept();
    const device = await addDevice(ctx);
    await device.userSets('meetstation_updatemodus', true);
    await ctx.homey.cards.set_update_mode.runListener({ device, state: 'off' });
    assert.deepEqual(ctx.client.published.map((p) => `${p.topic}=${p.payload}`), [
      `${NAAM}/ota_mode=ON`, `${NAAM}/ota_mode=OFF`,
    ]);
  });
});
