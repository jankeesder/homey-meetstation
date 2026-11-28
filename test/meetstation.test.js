'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const m = require('../lib/meetstation');

describe('parseTopic', () => {
  it('herkent sensortopics', () => {
    assert.deepEqual(m.parseTopic('meetstation-mini/sensor/temperatuur/state'), {
      station: 'meetstation-mini', kind: 'sensor', sensor: 'temperatuur', capability: 'measure_temperature',
    });
    assert.equal(m.parseTopic('meetstation-mini/sensor/luchtdruk/state').capability, 'measure_pressure.station');
    assert.equal(m.parseTopic('meetstation-mini/sensor/luchtdruk_zeeniveau/state').capability, 'measure_pressure');
    assert.equal(m.parseTopic('x/sensor/wifi-signaal/state').capability, 'measure_signal_strength');
    assert.equal(m.parseTopic('x/sensor/dauwpunt/state').capability, 'measure_temperature.dauwpunt');
  });

  it('herkent de topics van de v1.2', () => {
    assert.equal(m.parseTopic('meetstation-1/sensor/paneelspanning/state').capability, 'measure_voltage.paneel');
    assert.equal(m.parseTopic('meetstation-1/sensor/temperatuur_hygrometer/state').capability,
      'measure_temperature.hygrometer');
    assert.deepEqual(m.parseTopic('meetstation-1/binary_sensor/laden/state'), {
      station: 'meetstation-1', kind: 'binary', sensor: 'laden', capability: 'meetstation_laden',
    });
    assert.equal(m.parseTopic('meetstation-1/binary_sensor/onbekend/state'), null);
  });

  it('geeft het topic bij een capability', () => {
    assert.equal(m.topicForCapability('ms-1', 'measure_luminance'), 'ms-1/sensor/lichtsterkte/state');
    assert.equal(m.topicForCapability('ms-1', 'meetstation_laden'), 'ms-1/binary_sensor/laden/state');
    assert.equal(m.topicForCapability('ms-1', 'alarm_battery'), null);
  });

  it('herkent modus en ota_mode', () => {
    assert.deepEqual(m.parseTopic('meetstation-mini/modus'),
      { station: 'meetstation-mini', kind: 'modus', capability: 'meetstation_modus' });
    assert.deepEqual(m.parseTopic('meetstation-mini/ota_mode'), { station: 'meetstation-mini', kind: 'ota' });
  });

  it('negeert andere topics', () => {
    assert.equal(m.parseTopic('meetstation-mini/debug'), null);
    assert.equal(m.parseTopic('meetstation-mini/switch/ota/state'), null);
    assert.equal(m.parseTopic('meetstation-mini/sensor/onbekend/state'), null);
    assert.equal(m.parseTopic('meetstation-mini/sensor/temperatuur/command'), null);
    assert.equal(m.parseTopic('/modus'), null);
  });
});

describe('parseNumber', () => {
  it('leest getallen met punt en negatieve getallen', () => {
    assert.equal(m.parseNumber('21.4'), 21.4);
    assert.equal(m.parseNumber(Buffer.from('-67')), -67);
    assert.equal(m.parseNumber(' 1013.25 '), 1013.25);
  });

  it('negeert nan en rommel', () => {
    assert.equal(m.parseNumber('nan'), null);
    assert.equal(m.parseNumber('NaN'), null);
    assert.equal(m.parseNumber(''), null);
    assert.equal(m.parseNumber('abc'), null);
  });
});

describe('parseOnOff', () => {
  it('leest ON/OFF', () => {
    assert.equal(m.parseOnOff('ON'), true);
    assert.equal(m.parseOnOff('off'), false);
    assert.equal(m.parseOnOff(''), null);
  });
});

describe('intervalFromModus', () => {
  it('haalt de interval uit de nieuwe modustekst', () => {
    assert.equal(m.intervalFromModus('Normaal (5 min)'), 5);
    assert.equal(m.intervalFromModus('Accu vol (1 min)'), 1);
    assert.equal(m.intervalFromModus('Accu laag (15 min)'), 15);
    assert.equal(m.intervalFromModus('OTA (30 s)'), 15);
    assert.equal(m.isOtaModus('OTA (30 s)'), true);
  });

  it('haalt de interval uit de oude modustekst', () => {
    assert.equal(m.intervalFromModus('normaal: elke 5 min (accu 3.92 V)'), 5);
    assert.equal(m.intervalFromModus('accu vol: elke 1 min (accu 4.15 V)'), 1);
    assert.equal(m.intervalFromModus('accu laag: elke 15 min (accu 3.48 V)'), 15);
  });

  it('onbekend (ook OTA, dat in seconden meet) = 15 min', () => {
    assert.equal(m.intervalFromModus('OTA: wakker, meet elke 30 s (accu 3.95 V)'), 15);
    assert.equal(m.intervalFromModus(''), 15);
    assert.equal(m.intervalFromModus(null), 15);
  });

  it('silenceTimeoutMs is 3 x de interval', () => {
    assert.equal(m.silenceTimeoutMs('normaal: elke 5 min'), 15 * 60 * 1000);
  });
});

describe('isOtaModus', () => {
  it('herkent OTA', () => {
    assert.equal(m.isOtaModus('OTA: wakker, meet elke 30 s (accu 3.95 V)'), true);
    assert.equal(m.isOtaModus('normaal: elke 5 min (accu 3.92 V)'), false);
  });
});


describe('beschikbaarheid (1.3.3)', () => {
  const MIN = 60 * 1000;

  it('grens is 3 x de interval, maar nooit korter dan 15 min', () => {
    assert.equal(m.silenceTimeoutMs('Accu vol (1 min)'), 15 * MIN);
    assert.equal(m.silenceTimeoutMs('Normaal (5 min)'), 15 * MIN);
    assert.equal(m.silenceTimeoutMs('Accu laag (15 min)'), 45 * MIN);
    assert.equal(m.silenceTimeoutMs('OTA (30 s)'), 45 * MIN);
    assert.equal(m.silenceTimeoutMs(null), 45 * MIN);
  });

  it('laatste modus "Accu vol (1 min)", dan een ronde zonder modusbericht en 5 min stilte: blijft beschikbaar', () => {
    const modus = 'Accu vol (1 min)'; // laatst bekende modus; de ronde stuurt geen nieuwe
    const round = 0; // tijd van de laatste ronde (alleen sensorwaarden)
    for (const after of [1, 3, 5, 5.5, 10, 14.9]) {
      assert.equal(m.isSilent(round, round + after * MIN, modus), false, `${after} min na de ronde`);
    }
    assert.equal(m.isSilent(round, round + 15.1 * MIN, modus), true);
  });

  it('de 28-novemberrit: ronde 09:12:20 "Normaal (5 min)", slaap tot 09:17:26, ook met een oude modus', () => {
    const t0 = Date.UTC(2026, 10, 28, 9, 12, 20);
    const next = Date.UTC(2026, 10, 28, 9, 17, 26);
    for (const modus of ['Normaal (5 min)', 'Accu vol (1 min)']) {
      for (let t = t0; t < next; t += 30 * 1000) assert.equal(m.isSilent(t0, t, modus), false);
    }
  });
});
