'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const fake = require('./helpers/fake-homey');
const caps = require('../lib/capabilities');
const manifest = require('../drivers/meetstation/driver.compose.json');
const { createApp, addDevice } = require('./helpers/station');

const HPA = { en: 'hPa', nl: 'hPa' };
const OLD = {
  'measure_pressure': { title: { en: 'Pressure (sea level)', nl: 'Luchtdruk (zeeniveau)' }, decimals: 1 },
  'measure_pressure.station': { title: { en: 'Pressure (station)', nl: 'Luchtdruk (station)' }, decimals: 1 },
};

describe('1.4.2: luchtdruk in hPa', () => {
  it('manifest en OPTIONS: hPa bij beide druk-capabilities, titel en decimalen blijven', () => {
    for (const cap of ['measure_pressure', 'measure_pressure.station']) {
      assert.deepEqual(manifest.capabilitiesOptions[cap].units, HPA, cap);
      assert.deepEqual(caps.OPTIONS[cap], { ...OLD[cap], units: HPA }, cap);
    }
  });

  it('bestaand apparaat (opties van 1.4.1 zonder units): krijgt hPa, houdt titel, decimalen en andere opties', async () => {
    const clock = fake.createClock();
    clock.install();
    try {
      const ctx = await createApp({ clock });
      const calls = [];
      const device = await addDevice(ctx, {
        before: (d) => {
          d._options.set('measure_pressure', { ...OLD.measure_pressure, extra: 'van Homey' });
          d._options.set('measure_pressure.station', OLD['measure_pressure.station']);
          const set = d.setCapabilityOptions.bind(d);
          d.setCapabilityOptions = (id, o) => { calls.push(id); return set(id, o); };
        },
      });
      assert.deepEqual(device.getCapabilityOptions('measure_pressure'), { ...OLD.measure_pressure, extra: 'van Homey', units: HPA });
      assert.deepEqual(device.getCapabilityOptions('measure_pressure.station'), { ...OLD['measure_pressure.station'], units: HPA });
      assert.ok(calls.includes('measure_pressure') && calls.includes('measure_pressure.station'));

      // Next start: already hPa, so no setCapabilityOptions for the pressure capabilities.
      calls.length = 0;
      await device.onUninit();
      await device.onInit();
      await fake.settle();
      assert.ok(!calls.some((id) => id.startsWith('measure_pressure')), calls.join(', '));
      await device.onUninit();
    } finally {
      clock.uninstall();
    }
  });

  it('een station zonder stationsdruk krijgt alleen opties voor wat het heeft', async () => {
    const clock = fake.createClock();
    clock.install();
    try {
      const ctx = await createApp({ clock });
      const device = await addDevice(ctx, {
        capabilities: caps.capabilitiesFor(['measure_temperature', 'measure_pressure', 'meetstation_modus']),
      });
      assert.ok(!device.hasCapability('measure_pressure.station'));
      assert.deepEqual(device.getCapabilityOptions('measure_pressure').units, HPA);
      await device.onUninit();
    } finally {
      clock.uninstall();
    }
  });
});
