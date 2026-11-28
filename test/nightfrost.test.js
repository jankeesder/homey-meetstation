'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const n = require('../lib/nightfrost');

const TZ = 'Europe/Amsterdam';
const AMSTERDAM = { latitude: 52.37, longitude: 4.9 };

/** Local clock time 'HH:MM' of a ms value. */
const clock = (ms) => new Date(ms).toLocaleTimeString('nl-NL', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
const within = (ms, hhmm, minutes = 5) => {
  const [h, m] = hhmm.split(':').map(Number);
  const [ah, am] = clock(ms).split(':').map(Number);
  return Math.abs(ah * 60 + am - (h * 60 + m)) <= minutes;
};

describe('nightfrost: zon op en onder', () => {
  it('Amsterdam binnen 5 minuten van de almanak', () => {
    const cases = [
      [Date.UTC(2026, 10, 28, 12), '08:24', '16:33'],
      [Date.UTC(2026, 5, 21, 12), '05:18', '22:06'],
      [Date.UTC(2026, 11, 21, 12), '08:48', '16:29'],
    ];
    for (const [day, rise, set] of cases) {
      const { sunrise, sunset } = n.sunTimes(day, AMSTERDAM.latitude, AMSTERDAM.longitude);
      assert.ok(within(sunrise, rise), `opkomst ${clock(sunrise)} != ${rise}`);
      assert.ok(within(sunset, set), `ondergang ${clock(sunset)} != ${set}`);
    }
  });

  it('geen opkomst of ondergang (poolnacht): null', () => {
    assert.equal(n.sunTimes(Date.UTC(2026, 11, 21, 12), 80, 15), null);
  });
});

describe('nightfrost: nacht, ochtend, dag', () => {
  it('met locatie: nacht na zonsondergang, ochtend tot 2 uur na opkomst', () => {
    const at = (h, m = 0) => Date.UTC(2026, 10, 28, h - 1, m); // lokale tijd (UTC+1)
    assert.equal(n.phase(at(7, 0), AMSTERDAM, TZ), 'night');
    assert.equal(n.phase(at(9, 0), AMSTERDAM, TZ), 'morning');
    assert.equal(n.phase(at(10, 40), AMSTERDAM, TZ), 'day');
    assert.equal(n.phase(at(16, 0), AMSTERDAM, TZ), 'day');
    assert.equal(n.phase(at(16, 45), AMSTERDAM, TZ), 'night');
    assert.equal(n.phase(at(23, 30), AMSTERDAM, TZ), 'night');
  });

  it('ver van Greenwich (1.4.1): de ochtend in Auckland en de middag in Honolulu zijn geen nacht', () => {
    // 28 November. Auckland (UTC+13): sunrise about 06:00, sunset about 20:20.
    const auckland = { latitude: -36.85, longitude: 174.76 };
    const akl = (h) => Date.UTC(2026, 10, 28, h - 13);
    assert.equal(n.phase(akl(4), auckland, 'Pacific/Auckland'), 'night');
    assert.equal(n.phase(akl(7), auckland, 'Pacific/Auckland'), 'morning');
    assert.equal(n.phase(akl(10), auckland, 'Pacific/Auckland'), 'day'); // 1.4.0: 'night'
    assert.equal(n.phase(akl(21), auckland, 'Pacific/Auckland'), 'night');
    // Honolulu (UTC-10): sunrise about 06:50, sunset about 17:45.
    const honolulu = { latitude: 21.31, longitude: -157.86 };
    const hnl = (h) => Date.UTC(2026, 10, 28, h + 10);
    assert.equal(n.phase(hnl(5), honolulu, 'Pacific/Honolulu'), 'night');
    assert.equal(n.phase(hnl(16), honolulu, 'Pacific/Honolulu'), 'day'); // 1.4.0: 'night'
    assert.equal(n.phase(hnl(19), honolulu, 'Pacific/Honolulu'), 'night');
  });

  it('Amsterdam: elke 10 minuten van een jaar dezelfde fase als met de UTC-dag', () => {
    // The UTC day is right near Greenwich; the solar day must give the same phases there.
    const DAY = 24 * 60 * 60 * 1000;
    const utcDay = (ms) => n.sunTimes(Math.floor(ms / DAY) * DAY + DAY / 2, AMSTERDAM.latitude, AMSTERDAM.longitude);
    for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2027, 0, 1); t += 10 * 60 * 1000) {
      const now = n.sunTimes(t, AMSTERDAM.latitude, AMSTERDAM.longitude);
      const old = utcDay(t);
      const isNight = (sun) => t < sun.sunrise || t >= sun.sunset;
      assert.equal(isNight(now), isNight(old), new Date(t).toISOString());
    }
  });

  it('zonder locatie: nacht van 18:00 tot 08:00, ochtend tot 10:00', () => {
    const at = (h) => Date.UTC(2026, 10, 28, h - 1);
    assert.equal(n.phase(at(17), null, TZ), 'day');
    assert.equal(n.phase(at(18), null, TZ), 'night');
    assert.equal(n.phase(at(7), null, TZ), 'night');
    assert.equal(n.phase(at(9), null, TZ), 'morning');
    assert.equal(n.phase(at(10), null, TZ), 'day');
  });
});

describe('nightfrost: de regel', () => {
  const night = (values) => n.nightFrost({ phase: 'night', ...values });

  it('heldere koude avond: dauwpunt ≤ 1 en temperatuur ≤ 6 → kans op nachtvorst', () => {
    assert.equal(night({ temperature: 4.2, dew: 0.3, pressureChange: 0.4 }), true);
    assert.equal(night({ temperature: 6.0, dew: 1.0, pressureChange: null }), true);
  });

  it('net boven de grenzen: niet', () => {
    assert.equal(night({ temperature: 6.1, dew: 0.3 }), false);
    assert.equal(night({ temperature: 4.2, dew: 1.1 }), false);
  });

  it('snel dalende luchtdruk (wolken, wind): niet; -1,0 hPa/3 uur nog wel', () => {
    assert.equal(night({ temperature: 4.2, dew: 0.3, pressureChange: -1.6 }), false);
    assert.equal(night({ temperature: 4.2, dew: 0.3, pressureChange: -1.0 }), true);
  });

  it('al 1 °C of kouder: altijd, ook bij dalende druk', () => {
    assert.equal(night({ temperature: 0.8, dew: 0.5, pressureChange: -3 }), true);
  });

  it('overdag nooit, in de ochtend gaat hij niet aan', () => {
    assert.equal(n.nightFrost({ phase: 'day', temperature: -2, dew: -3 }), false);
    assert.equal(n.nightFrost({ phase: 'morning', temperature: -2, dew: -3 }), false);
  });

  it('eenmaal aan: blijft aan tot het dauwpunt boven 2 °C komt of het dag is', () => {
    assert.equal(night({ temperature: 7, dew: 1.8, wasOn: true }), true);
    assert.equal(night({ temperature: 7, dew: 2.1, wasOn: true }), false);
    assert.equal(n.nightFrost({ phase: 'morning', temperature: 0, dew: -1, wasOn: true }), true);
    assert.equal(n.nightFrost({ phase: 'day', temperature: 0, dew: -1, wasOn: true }), false);
  });

  it('zonder temperatuur of dauwpunt: geen oordeel', () => {
    assert.equal(night({ temperature: null, dew: 0 }), null);
    assert.equal(night({ temperature: 3, dew: undefined }), null);
  });
});

