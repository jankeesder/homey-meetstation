'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const c = require('../lib/capabilities');
const manifest = require('../drivers/meetstation/driver.compose.json');

const HOUR = 60 * 60 * 1000;
const BME280 = ['measure_temperature', 'measure_humidity', 'measure_temperature.dauwpunt',
  'measure_pressure', 'measure_pressure.station'];

describe('capabilitiesFor', () => {
  it('v1.2 met alleen een BME280: geen lichtsterkte, wel paneel en laden', () => {
    const sources = [...BME280, 'measure_voltage', 'measure_voltage.paneel', 'meetstation_laden',
      'measure_signal_strength', 'meetstation_modus'];
    assert.deepEqual(c.capabilitiesFor(sources.reverse()), [
      'measure_temperature', 'measure_humidity', 'measure_temperature.dauwpunt',
      'measure_pressure', 'measure_pressure.station', 'measure_voltage', 'measure_battery',
      'measure_voltage.paneel', 'meetstation_laden', 'measure_signal_strength', 'meetstation_modus',
      'meetstation_updatemodus', 'meetstation_voorspelling', 'meetstation_drukverandering',
      'alarm_generic.mist', 'alarm_generic.gladheid',
      'measure_temperature.max_vandaag', 'measure_temperature.min_vandaag', 'measure_temperature.max_gisteren',
      'measure_temperature.min_gisteren', 'meetstation_dagsoort', 'alarm_generic.hittegolf',
      'alarm_generic.nachtvorst',
    ]);
  });

  it('afgeleide capabilities alleen als de invoer er is', () => {
    assert.deepEqual(c.capabilitiesFor(['measure_temperature', 'measure_humidity']),
      ['measure_temperature', 'measure_humidity', 'meetstation_updatemodus',
      'measure_temperature.max_vandaag', 'measure_temperature.min_vandaag', 'measure_temperature.max_gisteren',
      'measure_temperature.min_gisteren', 'meetstation_dagsoort', 'alarm_generic.hittegolf',
      ]);
    assert.deepEqual(c.capabilitiesFor(['measure_pressure.station']),
      ['measure_pressure.station', 'meetstation_updatemodus']);
    assert.ok(c.capabilitiesFor(['measure_pressure']).includes('meetstation_voorspelling'));
    // afgeleide capabilities als invoer tellen niet mee
    assert.deepEqual(c.capabilitiesFor(['measure_battery']), ['meetstation_updatemodus']);
  });

  it('OTA-schakelaar ook zonder modus-topic (meetstation-1)', () => {
    assert.ok(c.capabilitiesFor(BME280).includes('meetstation_updatemodus'));
    assert.ok(!c.capabilitiesFor(BME280).includes('meetstation_modus'));
  });

  it('volgorde bevat alle capabilities uit de manifest en dezelfde opties', () => {
    assert.deepEqual(manifest.capabilities, c.ORDER);
    assert.deepEqual(manifest.capabilitiesOptions, c.OPTIONS);
  });
});

describe('staleCapabilities', () => {
  it('alleen bronnen die 24 uur stil zijn terwijl het station meet; nooit modus', () => {
    const lastLive = 100 * HOUR;
    const seen = {
      measure_temperature: lastLive,
      measure_luminance: lastLive - 25 * HOUR,
      meetstation_modus: lastLive - 48 * HOUR,
      measure_battery: 0,
    };
    const present = ['measure_temperature', 'measure_luminance', 'meetstation_modus', 'measure_battery'];
    assert.deepEqual(c.staleCapabilities(present, seen, lastLive, 24 * HOUR), ['measure_luminance']);
  });
});

describe('reorderPlan', () => {
  it('niets te doen als de volgorde klopt', () => {
    assert.deepEqual(c.reorderPlan(c.capabilitiesFor(BME280)).readd, []);
  });

  it('later toegevoegde lichtsterkte: alles vanaf die plek opnieuw', () => {
    const current = [...c.capabilitiesFor(BME280), 'measure_luminance'];
    const plan = c.reorderPlan(current);
    assert.deepEqual(plan.keep, BME280);
    assert.deepEqual(plan.readd, ['measure_luminance', 'meetstation_updatemodus', 'meetstation_voorspelling',
      'meetstation_drukverandering', 'alarm_generic.mist', 'alarm_generic.gladheid',
      'measure_temperature.max_vandaag', 'measure_temperature.min_vandaag', 'measure_temperature.max_gisteren',
      'measure_temperature.min_gisteren', 'meetstation_dagsoort', 'alarm_generic.hittegolf',
      'alarm_generic.nachtvorst']);
    assert.deepEqual([...plan.keep, ...plan.readd], c.sortByOrder(current));
  });
});

describe('1.4.0: dagstatistiek en nachtvorst', () => {
  it('nieuwe capabilities staan achteraan, dus een bestaand apparaat hoeft niet opnieuw geordend te worden', () => {
    const v134 = c.capabilitiesFor(BME280).filter((cap) => c.ORDER.indexOf(cap) <= c.ORDER.indexOf('alarm_generic.gladheid'));
    const now = c.capabilitiesFor(BME280);
    assert.deepEqual(now.slice(0, v134.length), v134);
    assert.deepEqual(c.reorderPlan(now).readd, []);
  });

  it('nachtvorst alleen met dauwpunt; minimum en maximum ook zonder', () => {
    assert.ok(!c.capabilitiesFor(['measure_temperature']).includes('alarm_generic.nachtvorst'));
    assert.ok(c.capabilitiesFor(['measure_temperature', 'measure_temperature.dauwpunt']).includes('alarm_generic.nachtvorst'));
    assert.ok(!c.capabilitiesFor(['measure_humidity']).includes('meetstation_dagsoort'));
  });

  it('minimum en maximum van vandaag zonder Insights, van gisteren met', () => {
    assert.equal(c.OPTIONS['measure_temperature.max_vandaag'].preventInsights, true);
    assert.equal(c.OPTIONS['measure_temperature.max_gisteren'].preventInsights, undefined);
  });
});

describe('title', () => {
  it('Nederlandse titels', () => {
    assert.equal(c.title('measure_voltage.paneel', 'nl'), 'Paneelspanning');
    assert.equal(c.title('meetstation_laden', 'en'), 'Charging');
  });
});
