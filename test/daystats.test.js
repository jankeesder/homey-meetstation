'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const d = require('../lib/daystats');

const TZ = 'Europe/Amsterdam';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

/** A day filled with a measurement every `stepMin` minutes from `fromH` to `toH` (local hours). */
function fill(key, values, { stepMin = 5, fromH = 0, toH = 24 } = {}) {
  const { start, end } = d.dayBounds(key, TZ);
  const until = toH === 24 ? end : start + toH * HOUR; // the whole day, also when it has 23 or 25 hours
  let day = d.newDay(key);
  for (let t = start + fromH * HOUR; t < until; t += stepMin * MIN) {
    day = d.addSample(day, values(t - start), t, TZ);
  }
  return day;
}

describe('daystats: dag in de tijdzone van Homey', () => {
  it('middernacht lokaal, ook op de zomertijddagen (23 en 25 uur)', () => {
    assert.equal(d.dateKey(Date.UTC(2026, 10, 27, 22, 59), TZ), '2026-11-27');
    assert.equal(d.dateKey(Date.UTC(2026, 10, 27, 23, 0), TZ), '2026-11-28');
    const length = (key) => {
      const { start, end } = d.dayBounds(key, TZ);
      return (end - start) / HOUR;
    };
    assert.equal(length('2026-03-29'), 23);
    assert.equal(length('2026-10-25'), 25);
    assert.equal(length('2026-11-28'), 24);
    assert.equal(d.dayBounds('2026-07-01', TZ).start, Date.UTC(2026, 5, 30, 22, 0));
  });

  it('volledige dag op een zomertijddag telt als volledig', () => {
    for (const key of ['2026-03-29', '2026-10-25']) {
      const summary = d.closeDay(fill(key, () => 10), TZ);
      assert.equal(summary.complete, true, key);
      assert.equal(summary.missingMs, 0, key);
    }
  });
});

describe('daystats: minimum en maximum', () => {
  it('laagste en hoogste waarde met tijdstip; bij gelijke waarde telt de eerste', () => {
    const day = fill('2026-11-28', (ms) => (ms === 6 * HOUR || ms === 7 * HOUR ? -1.2 : ms === 14 * HOUR ? 12.4 : 5));
    const { start } = d.dayBounds('2026-11-28', TZ);
    assert.equal(day.min, -1.2);
    assert.equal(day.minAt, start + 6 * HOUR);
    assert.equal(day.max, 12.4);
    assert.equal(day.maxAt, start + 14 * HOUR);
  });

  it('elke 15 minuten meten (traagste modus) is volledig', () => {
    assert.equal(d.closeDay(fill('2026-11-28', () => 5, { stepMin: 15 }), TZ).complete, true);
  });

  it('een gat van meer dan 3 uur maakt de dag onvolledig, 2,5 uur niet', () => {
    const gap = (hours) => {
      const { start } = d.dayBounds('2026-11-28', TZ);
      let day = d.newDay('2026-11-28');
      for (let t = start; t < start + 24 * HOUR; t += 5 * MIN) {
        if (t < start + 10 * HOUR || t >= start + (10 + hours) * HOUR) day = d.addSample(day, 5, t, TZ);
      }
      return d.closeDay(day, TZ);
    };
    assert.equal(gap(2.5).complete, true);
    assert.equal(gap(3.5).complete, false);
    assert.ok(gap(3.5).missingMs > d.MAX_MISSING_MS);
  });

  it('de app start midden op de dag: de ochtend ontbreekt, dus onvolledig', () => {
    const day = fill('2026-11-28', () => 5, { fromH: 9 });
    const summary = d.closeDay(day, TZ);
    assert.equal(summary.complete, false);
    assert.equal(Math.round(summary.missingMs / HOUR), 9);
  });

  it('stopt het station om 20:00, dan telt de avond als ontbrekend', () => {
    assert.equal(d.closeDay(fill('2026-11-28', () => 5, { toH: 20 }), TZ).complete, false);
    assert.equal(d.closeDay(fill('2026-11-28', () => 5, { toH: 22 }), TZ).complete, true);
  });

  it('een dag zonder metingen is onvolledig en heeft geen waarden', () => {
    const summary = d.closeDay(d.newDay('2026-11-28'), TZ);
    assert.deepEqual([summary.min, summary.max, summary.complete], [null, null, false]);
  });
});

describe('daystats: soort dag (KNMI)', () => {
  it('grenzen: 25,0 is zomers, 24,9 niet; 24,96 wordt 25,0', () => {
    assert.deepEqual(d.dayTypes(12, 25.0), ['zomers']);
    assert.deepEqual(d.dayTypes(12, 24.9), ['warm']);
    assert.deepEqual(d.dayTypes(12, 24.96), ['zomers']);
    assert.deepEqual(d.dayTypes(12, 19.9), []);
    assert.deepEqual(d.dayTypes(18, 30), ['tropisch']);
  });

  it('vorst: min onder 0 is een vorstdag, max onder 0 een ijsdag; 0,0 is geen vorst', () => {
    assert.deepEqual(d.dayTypes(-0.1, 4), ['vorstdag']);
    assert.deepEqual(d.dayTypes(0, 4), []);
    assert.deepEqual(d.dayTypes(-0.04, 4), []); // afgerond 0,0
    assert.deepEqual(d.dayTypes(-6, -0.5), ['ijsdag']);
  });

  it('koud en warm op een dag: allebei', () => {
    assert.deepEqual(d.dayTypes(-1, 21), ['vorstdag', 'warm']);
  });

  it('de conditie is inclusief: een tropische dag is ook zomers en warm, een ijsdag ook vorst', () => {
    for (const type of ['warm', 'zomers', 'tropisch']) assert.ok(d.isDayType(20, 31, type), type);
    assert.ok(d.isDayType(-5, -1, 'vorstdag'));
    assert.ok(d.isDayType(-5, -1, 'ijsdag'));
    assert.ok(!d.isDayType(5, 24, 'zomers'));
    assert.ok(!d.isDayType(null, null, 'vorstdag'));
    assert.ok(!d.isDayType(5, 24, 'onbekend'));
  });
});

describe('daystats: hittegolf', () => {
  const days = (maxima, from = '2026-07-01') => maxima.map((max, i) => ({
    date: d.addDays(from, i), min: 15, max, complete: true,
  }));

  it('5 dagen van 25+ waarvan 3 van 30+: hittegolf; 4 dagen niet', () => {
    assert.equal(d.isHeatwave(days([26, 31, 30.5, 27]), false), false);
    assert.equal(d.isHeatwave(days([26, 31, 30.5, 27, 30]), false), true);
  });

  it('5 dagen van 25+ maar maar 2 van 30+: (nog) geen hittegolf; de 6e met 30+ wel', () => {
    assert.equal(d.isHeatwave(days([26, 31, 27, 27, 30]), false), false);
    assert.equal(d.isHeatwave(days([26, 31, 27, 27, 30, 32]), false), true);
  });

  it('blijft aan zolang het 25+ blijft, ook na de 14 bewaarde dagen; eindigt bij een koelere dag', () => {
    let list = days([26, 31, 30.5, 27, 30]);
    let on = d.isHeatwave(list, false);
    for (let i = 0; i < 20; i += 1) {
      list = d.addSummary(list, { date: d.addDays(list[list.length - 1].date, 1), min: 15, max: 25.5 });
      on = d.isHeatwave(list, on);
      assert.equal(on, true, `dag ${i + 6}`);
    }
    assert.equal(list.length, d.KEEP_DAYS);
    list = d.addSummary(list, { date: d.addDays(list[list.length - 1].date, 1), min: 15, max: 23 });
    assert.equal(d.isHeatwave(list, on), false);
  });

  it('een ontbrekende dag (app uit) breekt de reeks', () => {
    const list = days([26, 31, 30.5, 27, 30]);
    list.splice(2, 1);
    assert.equal(d.isHeatwave(list, false), false);
  });

  it('addSummary vervangt dezelfde datum en houdt hoogstens 14 dagen', () => {
    let list = [];
    for (let i = 0; i < 20; i += 1) list = d.addSummary(list, { date: d.addDays('2026-07-01', i), max: i });
    list = d.addSummary(list, { date: '2026-07-20', max: 99 });
    assert.equal(list.length, d.KEEP_DAYS);
    assert.equal(list[list.length - 1].max, 99);
    assert.equal(list[0].date, '2026-07-07');
  });
});
