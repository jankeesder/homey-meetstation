'use strict';

/**
 * The day statistics of one station: today so far, the closed days and the heat wave. It keeps the
 * state and decides (rules in lib/daystats.js); the device shows the values and fires the Flow cards.
 * Stored as { today, days, heatwave }. Pure, without Homey dependencies, testable.
 */

const daystats = require('./daystats');

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const numberOrNull = (value) => value === null || Number.isFinite(value);

/** A stored day (closed or today) that the rules can work with. */
function isValidDay(day) {
  return Boolean(day) && typeof day === 'object' && DATE.test(day.date)
    && ['min', 'max', 'minAt', 'maxAt'].every((key) => numberOrNull(day[key]))
    && Number.isFinite(day.missingMs);
}

const isValidToday = (day) => isValidDay(day) && numberOrNull(day.last);

class DayTracker {
  /** `stored`: what toJSON() gave earlier. Anything damaged is dropped, so the rules never fail on it. */
  constructor(stored) {
    const s = stored && typeof stored === 'object' ? stored : {};
    this.today = isValidToday(s.today) ? s.today : null;
    this.days = Array.isArray(s.days) ? s.days.filter(isValidDay).slice(-daystats.KEEP_DAYS) : [];
    this.heatwave = s.heatwave === true;
  }

  toJSON() {
    return { today: this.today, days: this.days, heatwave: this.heatwave };
  }

  /** The closed day just before today, or null (e.g. when the app was off that day). */
  get yesterday() {
    const last = this.days[this.days.length - 1];
    return this.today && last && last.date === daystats.addDays(this.today.date, -1) ? last : null;
  }

  /**
   * Starts a new day when `now` falls on another date than today (also after the app was off).
   * Returns null on the same day, else { closed, isYesterday, heatwaveChanged }: `closed` is the
   * summary of the old day, null when there was none.
   */
  rollover(now, timeZone) {
    const key = daystats.dateKey(now, timeZone);
    if (this.today && this.today.date === key) return null;
    const result = { closed: null, isYesterday: false, heatwaveChanged: false };
    if (this.today) {
      const closed = daystats.closeDay(this.today, timeZone);
      this.days = daystats.addSummary(this.days, closed);
      const on = daystats.isHeatwave(this.days, this.heatwave);
      Object.assign(result, {
        closed,
        isYesterday: closed.date === daystats.addDays(key, -1),
        heatwaveChanged: on !== this.heatwave,
      });
      this.heatwave = on;
    }
    this.today = daystats.newDay(key);
    return result;
  }

  /**
   * Adds a live temperature to today (call rollover() first). Returns true when the day type changed,
   * never on the first measurement of the day: that is the start of a day, not a change.
   */
  add(value, now, timeZone) {
    const before = this.today;
    const today = daystats.addSample(before, value, now, timeZone);
    today.typeKey = daystats.dayTypes(today.min, today.max).join('+') || 'gewoon';
    this.today = today;
    return before.min !== null && before.typeKey !== today.typeKey;
  }

  /** Today (so far) is a day of this type. */
  isDayType(type) {
    return Boolean(this.today) && daystats.isDayType(this.today.min, this.today.max, type);
  }
}

module.exports = { DayTracker, isValidDay };
