'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { DayTracker } = require('../lib/daytracker');
const d = require('../lib/daystats');

const TZ = 'Europe/Amsterdam';
/** ms of a local (winter time, UTC+1) time in November 2026. */
const at = (day, h, m = 0) => Date.UTC(2026, 10, day, h - 1, m);

const closed = (date, max = 8, min = 2) => ({
  date, min, minAt: 0, max, maxAt: 0, missingMs: 0, complete: true,
});

describe('daytracker: opgeslagen dagstatistiek (1.4.1)', () => {
  it('niets of iets anders dan een object: lege dagstatistiek', () => {
    for (const stored of [undefined, null, 'kapot', 42, []]) {
      assert.deepEqual(new DayTracker(stored).toJSON(), { today: null, days: [], heatwave: false });
    }
  });

  it('beschadigde delen vallen weg, de rest blijft', () => {
    const tracker = new DayTracker({
      today: { date: '2026-11-28', min: 'koud', max: null },
      days: [closed('2026-11-26'), null, { date: 'gisteren' }, { ...closed('2026-11-27'), max: '9' }, closed('2026-11-27')],
      heatwave: 'ja',
    });
    assert.equal(tracker.today, null);
    assert.deepEqual(tracker.days.map((day) => day.date), ['2026-11-26', '2026-11-27']);
    assert.equal(tracker.heatwave, false);
  });

  it('geen lijst met dagen (de fout uit 1.4.0): de dag sluit gewoon', () => {
    const today = { ...d.newDay('2026-11-27'), min: 1, max: 5, last: at(27, 21) };
    const tracker = new DayTracker({ today, days: null, heatwave: true });
    const rolled = tracker.rollover(at(28, 0, 1), TZ);
    assert.equal(rolled.closed.date, '2026-11-27');
    assert.equal(rolled.isYesterday, true);
    assert.equal(tracker.yesterday.max, 5);
    assert.equal(tracker.today.date, '2026-11-28');
  });

  it('nooit meer dan 14 dagen, ook niet uit de opslag', () => {
    const days = Array.from({ length: 20 }, (_, i) => closed(d.addDays('2026-10-01', i)));
    assert.equal(new DayTracker({ days }).days.length, d.KEEP_DAYS);
  });
});

describe('daytracker: dag wisselen en meten', () => {
  it('zelfde dag: niets; nieuwe dag: de oude sluit, "gisteren" alleen als die van gisteren is', () => {
    const tracker = new DayTracker(null);
    assert.deepEqual(tracker.rollover(at(28, 9), TZ), { closed: null, isYesterday: false, heatwaveChanged: false });
    assert.equal(tracker.rollover(at(28, 23, 59), TZ), null);
    tracker.add(4, at(28, 10), TZ);
    const rolled = tracker.rollover(at(30, 9), TZ); // the app was off on the 29th
    assert.equal(rolled.closed.date, '2026-11-28');
    assert.equal(rolled.isYesterday, false);
    assert.equal(tracker.yesterday, null);
  });

  it('soort dag: geen wijziging bij de eerste meting, wel daarna', () => {
    const tracker = new DayTracker(null);
    tracker.rollover(at(28, 0, 5), TZ);
    assert.equal(tracker.add(-1, at(28, 0, 5), TZ), false); // first measurement: a frost day from the start
    assert.equal(tracker.add(-2, at(28, 0, 10), TZ), false);
    assert.equal(tracker.add(21, at(28, 14), TZ), true); // frost day + warm day
    assert.equal(tracker.isDayType('vorstdag'), true);
    assert.equal(tracker.isDayType('warm'), true);
    assert.equal(tracker.isDayType('zomers'), false);
  });

  it('hittegolf: heatwaveChanged alleen bij begin en einde', () => {
    const days = [26, 31, 30.5, 27].map((max, i) => closed(`2026-07-0${i + 1}`, max, 17));
    const tracker = new DayTracker({ days });
    const summer = (day, h) => Date.UTC(2026, 6, day, h - 2);
    tracker.rollover(summer(5, 0), TZ);
    tracker.add(30, summer(5, 14), TZ);
    assert.equal(tracker.rollover(summer(6, 0), TZ).heatwaveChanged, true);
    assert.equal(tracker.heatwave, true);
    tracker.add(26, summer(6, 14), TZ);
    assert.equal(tracker.rollover(summer(7, 0), TZ).heatwaveChanged, false);
    tracker.add(22, summer(7, 14), TZ);
    assert.equal(tracker.rollover(summer(8, 0), TZ).heatwaveChanged, true);
    assert.equal(tracker.heatwave, false);
  });
});
