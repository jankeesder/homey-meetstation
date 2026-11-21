'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const f = require('../lib/forecast');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const NOW = Date.UTC(2026, 10, 16, 12, 0, 0);

function series(minutesBack, step, pressureAt) {
  let h = [];
  for (let m = minutesBack; m >= 0; m -= step) h = f.addReading(h, pressureAt(m), NOW - m * MIN);
  return h;
}

describe('addReading', () => {
  it('bewaart ongeveer 7 uur en gooit oudere metingen weg', () => {
    const h = series(8 * 60, 15, () => 1013);
    assert.ok(h.every((r) => NOW - r.t <= 7 * HOUR));
    assert.equal(h[h.length - 1].t, NOW);
  });
});

describe('pressureChange3h', () => {
  it('geeft null zolang er geen meting van minstens 2,5 uur oud is', () => {
    assert.equal(f.pressureChange3h(series(140, 5, () => 1010), NOW), null);
    assert.equal(f.pressureChange3h([], NOW), null);
  });

  it('neemt de meting die het dichtst bij 3 uur ligt', () => {
    // daalt 1 hPa per uur: 3 uur geleden 3 hPa hoger
    const h = series(6 * 60, 5, (m) => 1000 + m / 60);
    assert.equal(f.pressureChange3h(h, NOW), -3);
  });

  it('werkt met 15-minuteninterval en een gat', () => {
    const h = series(4 * 60, 15, (m) => 1020 - m / 60).filter((r) => NOW - r.t !== 3 * HOUR);
    // dichtstbijzijnde is 2:45 of 3:15 oud -> verschil 2,8 of 3,3; 2:45 en 3:15 even ver, eerste wint
    assert.ok([2.8, 3.3].includes(f.pressureChange3h(h, NOW)));
  });
});

describe('trend', () => {
  it('drempels 1,6 en 3,0 hPa / 3 uur', () => {
    assert.equal(f.trendOf(-1.7), 'falling');
    assert.equal(f.trendOf(-1.6), 'steady');
    assert.equal(f.trendOf(1.6), 'steady');
    assert.equal(f.trendOf(1.7), 'rising');
    assert.equal(f.isFallingFast(-3.1), true);
    assert.equal(f.isFallingFast(-3.0), false);
    assert.equal(f.isFallingFast(null), false);
  });
});

describe('zambretti', () => {
  it('gelijk: Z = 144 - 0,13 P', () => {
    assert.equal(f.zambrettiNumber(1030, 'steady', 6), 10); // 10.1
    assert.equal(f.zambrettiLetter(1030, 'steady', 6), 'A');
    assert.equal(f.zambrettiNumber(1000, 'steady', 6), 14); // 14.0
    assert.equal(f.zambrettiLetter(1000, 'steady', 6), 'N');
    assert.equal(f.zambrettiLetter(960, 'steady', 6), 'Z'); // 19.2
  });

  it('dalend: Z = 127 - 0,12 P, in de winter een stap slechter', () => {
    assert.equal(f.zambrettiNumber(1010, 'falling', 6), 6); // 5.8 -> R
    assert.equal(f.zambrettiLetter(1010, 'falling', 6), 'R');
    assert.equal(f.zambrettiNumber(1010, 'falling', 11), 7); // 6.8 -> U
    assert.equal(f.zambrettiLetter(1050, 'falling', 6), 'A');
    assert.equal(f.zambrettiLetter(950, 'falling', 1), 'X'); // begrensd op 9
  });

  it('stijgend: Z = 185 - 0,16 P, in de zomer een stap beter', () => {
    assert.equal(f.zambrettiNumber(1000, 'rising', 11), 25); // 25.0 -> I
    assert.equal(f.zambrettiLetter(1000, 'rising', 11), 'I');
    assert.equal(f.zambrettiNumber(1000, 'rising', 7), 24); // G
    assert.equal(f.zambrettiLetter(1050, 'rising', 7), 'A'); // begrensd op 20
    assert.equal(f.zambrettiLetter(940, 'rising', 1), 'Z'); // druk begrensd op 950 -> 33 -> 32
  });

  it('heeft voor elke letter een Nederlandse en Engelse tekst', () => {
    assert.equal(f.LETTERS.length, 26);
    for (const l of f.LETTERS) {
      assert.ok(f.forecastText(l, 'nl'));
      assert.ok(f.forecastText(l, 'en'));
    }
    assert.equal(f.forecastText('A', 'nl'), 'Mooi, stabiel');
    assert.equal(f.forecastText('Z', 'de'), 'Stormy, much rain');
  });
});

describe('mist en gladheid', () => {
  it('kans op mist: T - Td <= 2 en RV >= 90', () => {
    assert.equal(f.fogRisk(5, 3.5, 92), true);
    assert.equal(f.fogRisk(5, 3.5, 85), false);
    assert.equal(f.fogRisk(5, 2.5, 95), false);
    assert.equal(f.fogRisk(5, null, 95), null);
  });

  it('kans op gladheid: T <= 1 en (T - Td <= 2 of Td <= 0)', () => {
    assert.equal(f.frostRisk(0.5, -0.5), true);
    assert.equal(f.frostRisk(1, -5), true); // Td <= 0
    assert.equal(f.frostRisk(1.5, 0), false);
    assert.equal(f.frostRisk(3, 2), false);
  });
});
