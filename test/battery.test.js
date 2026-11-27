'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const b = require('../lib/battery');

describe('voltageToPercent', () => {
  it('geeft de tabelwaarden', () => {
    for (const [v, p] of b.BATTERY_CURVE) assert.equal(b.voltageToPercent(v), p);
  });

  it('interpoleert lineair (voorbeelden uit de opdracht)', () => {
    assert.equal(b.voltageToPercent(3.94), 69);
    assert.equal(b.voltageToPercent(4.05), 84);
  });

  it('begrenst op 0-100', () => {
    assert.equal(b.voltageToPercent(3.2), 0);
    assert.equal(b.voltageToPercent(4.35), 100);
    assert.equal(b.voltageToPercent(5.9), 100); // breadboard
  });

  it('geen getal = null', () => {
    assert.equal(b.voltageToPercent(null), null);
    assert.equal(b.voltageToPercent(NaN), null);
  });
});

describe('gemiddelde van de laatste 3', () => {
  it('houdt 3 metingen', () => {
    let r = [];
    for (const v of [3.80, 3.82, 3.84, 3.86]) r = b.addVoltage(r, v);
    assert.deepEqual(r, [3.82, 3.84, 3.86]);
    assert.equal(b.voltageToPercent(b.average(r)), 49);
    assert.equal(b.average([]), null);
  });
});

describe('charging (meetstation-1 with solar panel)', () => {
  it('stays at 100 % above 4.20 V, nan gives nothing, keeps 3 values', () => {
    for (const v of [4.2, 4.21, 4.25, 4.35, 5]) assert.equal(b.voltageToPercent(v), 100);
    assert.equal(b.voltageToPercent(b.average(b.addVoltage(b.addVoltage(b.addVoltage([], 4.25), 4.23), 4.22))), 100);
    assert.equal(b.voltageToPercent(NaN), null);
    assert.equal(b.voltageToPercent(3.0), 0);
    let recent = [];
    for (let i = 0; i < 1000; i += 1) recent = b.addVoltage(recent, 4.1);
    assert.equal(recent.length, 3);
  });
});
