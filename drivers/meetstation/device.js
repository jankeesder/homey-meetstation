'use strict';

const Homey = require('homey');
const {
  parseTopic, topicForCapability, parseNumber, parseOnOff, isOtaModus, silenceTimeoutMs, isSilent,
} = require('../../lib/meetstation');
const caps = require('../../lib/capabilities');
const battery = require('../../lib/battery');
const forecast = require('../../lib/forecast');
const daystats = require('../../lib/daystats');
const nightfrost = require('../../lib/nightfrost');
const { LatestQueue } = require('../../lib/latestqueue');

// Store at most one pressure reading per this interval (OTA mode measures every 30 s).
const MIN_HISTORY_STEP_MS = 55 * 1000;

// Write the pressure history at most this often (it matters at the scale of hours; stopping the app
// writes the newest version).
const HISTORY_SAVE_MS = 5 * 60 * 1000;

const CHECK_INTERVAL_MS = 30 * 1000;

// Report a message whose handling (calls to Homey) takes longer than this; the queue keeps waiting.
const SLOW_MESSAGE_MS = 30 * 1000;

// Write the day statistics at most this often (and right away when a day closes, and when stopping).
const DAY_SAVE_MS = 5 * 60 * 1000;

// Use the pressure change for the night frost rule only when the newest pressure reading is this recent.
const PRESSURE_FRESH_MS = 30 * 60 * 1000;

// "Sensoren opnieuw zoeken" removes sensors without a message for this long.
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

// Write the "last seen" times per sensor at most this often (they only matter at the scale of hours).
const SEEN_SAVE_MS = 10 * 60 * 1000;

// Write the station's last sign of life to the store at most this often (availability uses memory).
const LIVE_SAVE_MS = 60 * 1000;

/** Short description of an error for the log, also for something thrown that isn't an Error. */
const reasonOf = (err) => (err && err.message) || String(err);

/** Queue key and payload for the log. */
const describe = (key, item) => `${String(key)} (${JSON.stringify(item && item.payload)})`;

class MeetstationDevice extends Homey.Device {
  async onInit() {
    try {
      await this.init();
    } catch (err) {
      // Every step catches its own errors, so this should not happen; if it does, say so on the device.
      this.error('Initialisation failed:', err);
      await this.setUnavailable(this.homey.__('device.init_failed', { reason: reasonOf(err) })).catch(this.error);
    }
  }

  async init() {
    this.naam = this.getData().naam;
    this.otaKnown = false; // true once we've seen <naam>/ota_mode on MQTT
    // Messages are handled one at a time (they can add capabilities). Waiting messages are kept per
    // topic, newest value only, so a flood can never pile up calls to Homey.
    this.queue = new LatestQueue(
      (key, { parsed, payload, retained }) => this.handleMessage(parsed, payload, retained),
      (key, item, err) => this.error(`Message on ${describe(key, item)} failed:`, reasonOf(err)),
      {
        ms: SLOW_MESSAGE_MS,
        onSlow: (key, item, ms) => this.error(`Handling ${describe(key, item)} takes longer than ${ms / 1000} s;`
          + ` ${this.queue.size} message(s) waiting`),
        setTimeout: (fn, ms) => this.homey.setTimeout(fn, ms),
        clearTimeout: (t) => this.homey.clearTimeout(t),
      },
    );
    this.lastModus = null; // { text, at, live }: the last modus message, for the availability log
    this.lastLiveTopic = null;
    this.unavailableCause = null; // 'silent' | 'broker' while unavailable

    this.history = this.getStoreValue('pressureHistory') || [];
    this.historySavedAt = 0;
    this.recentVoltages = []; // last valid battery voltages, for the percentage (memory only)
    this.seen = this.getStoreValue('capSeen') || {};
    this.day = { today: null, days: [], heatwave: false, ...(this.getStoreValue('dayStats') || {}) };
    this.daySavedAt = 0;
    this.tickPending = false;

    const appLive = this.homey.app.getStationLastLive(this.naam);
    const storedLive = this.getStoreValue('lastLive');
    this.lastLive = Math.max(appLive || 0, storedLive || 0) || Date.now();

    // A failing step is logged (and retried at the next start); it never keeps the device from
    // receiving messages and checking its availability.
    await this.step('Preparing capabilities', () => this.prepareCapabilities());
    await this.step('Registering the OTA switch', () => this.registerUpdateModeListener());
    await this.saveLive();
    await this.step('Restoring the day statistics', () => this.rolloverDay(Date.now()));

    // Fill values right away from the retained messages the app already received (through the same
    // queue as live messages, so never two at once). A topic the device has no capability for yet
    // (e.g. a light sensor added later) adds it here.
    for (const { topic, payload } of this.homey.app.getStationMessages(this.naam)) {
      this.enqueue(parseTopic(topic), payload, true);
    }
    this.ready = true;
    this.checkTimer = this.homey.setInterval(() => this.tick(), CHECK_INTERVAL_MS);

    // Not awaited: a slow call to Homey must not hold up the start. Forecast and fog/frost follow
    // from what the retained messages filled in.
    this.queue.run()
      .then(() => this.updateDerived(false))
      .catch((err) => this.error('Filling values failed:', reasonOf(err)));

    await this.checkAvailability().catch(this.error);
    this.log(`Meetstation ${this.naam} initialized with ${this.getCapabilities().length} capabilities`);
  }

  async step(label, fn) {
    try {
      await fn();
    } catch (err) {
      this.error(`${label} failed:`, reasonOf(err));
    }
  }

  async prepareCapabilities() {
    // Homey: never both measure_battery and alarm_battery. Older versions had the alarm.
    if (this.hasCapability('alarm_battery')) {
      this.log('Removing alarm_battery (replaced by measure_battery)');
      await this.removeCapability('alarm_battery').catch(this.error);
    }

    // Last live message per source capability. Capabilities without a time (older versions, new
    // device) start now, so "Sensoren opnieuw zoeken" doesn't remove them right away.
    const now = Date.now();
    for (const cap of this.getCapabilities()) {
      if (!caps.isDerived(cap) && typeof this.seen[cap] !== 'number') this.seen[cap] = now;
    }
    await this.saveSeen();

    for (const cap of this.getCapabilities()) await this.applyOptions(cap);
    // Derived capabilities that a newer version gives (e.g. the OTA switch for a station without modus).
    await this.ensureCapabilities([]);
  }

  async onUninit() {
    this.homey.clearInterval(this.checkTimer);
    if (this.deleted || !this.queue) return;
    // Keep what was only in memory (written at most every few minutes while running).
    await this.saveHistory();
    await this.saveSeen();
    await this.saveLive();
    await this.saveDay();
  }

  async onDeleted() {
    this.deleted = true;
    this.homey.clearInterval(this.checkTimer);
  }

  /**
   * Sets a capability only when it exists and the value really changes (Insights and Flow triggers
   * stay quiet, and an incoming value equal to the current one costs nothing). Returns true if set.
   */
  async setValue(capability, value) {
    if (!this.hasCapability(capability) || this.getCapabilityValue(capability) === value) return false;
    try {
      await this.setCapabilityValue(capability, value);
      return true;
    } catch (err) {
      this.error(`Setting ${capability} failed:`, reasonOf(err));
      return false;
    }
  }

  /** Capability value, or null when the device doesn't have the capability. */
  value(capability) {
    return this.hasCapability(capability) ? this.getCapabilityValue(capability) : null;
  }

  registerUpdateModeListener() {
    if (this.updateModeListener || !this.hasCapability('meetstation_updatemodus')) return;
    this.registerCapabilityListener('meetstation_updatemodus', async (value) => {
      await this.homey.app.publishOtaMode(this.naam, value);
    });
    this.updateModeListener = true;
  }

  async applyOptions(capability) {
    const wanted = caps.OPTIONS[capability];
    if (!wanted) return;
    let current = {};
    try { current = this.getCapabilityOptions(capability) || {}; } catch (err) { /* no options yet */ }
    const differs = Object.keys(wanted).some((k) => JSON.stringify(current[k]) !== JSON.stringify(wanted[k]));
    if (differs) await this.setCapabilityOptions(capability, { ...current, ...wanted }).catch(this.error);
  }

  /**
   * Adds capabilities for topics that came in, plus the derived capabilities they complete. One that
   * can't be added is logged and tried again with the next message of its topic.
   */
  async ensureCapabilities(sources) {
    const missing = caps.capabilitiesFor([...this.getCapabilities(), ...sources])
      .filter((cap) => !this.hasCapability(cap));
    if (missing.length === 0) return;
    for (const cap of missing) {
      this.log(`Adding capability ${cap}`);
      try {
        await this.addCapability(cap);
      } catch (err) {
        this.error(`Adding capability ${cap} failed:`, reasonOf(err));
        continue;
      }
      await this.applyOptions(cap);
    }
    if (missing.includes('meetstation_updatemodus') && this.hasCapability('meetstation_updatemodus')) {
      await this.setValue('meetstation_updatemodus', false);
      this.registerUpdateModeListener();
    }
    // Newly added derived capabilities get their value from what's already there.
    await this.updateDerived(false);
  }

  markSeen(capability) {
    const isNew = typeof this.seen[capability] !== 'number';
    this.seen[capability] = Date.now();
    if (isNew || Date.now() - this.seenSavedAt > SEEN_SAVE_MS) this.saveSeen().catch(this.error);
  }

  async saveSeen() {
    this.seenSavedAt = Date.now();
    await this.setStoreValue('capSeen', this.seen).catch(this.error);
  }

  async saveLive() {
    this.liveSavedAt = Date.now();
    await this.setStoreValue('lastLive', this.lastLive).catch(this.error);
  }

  async saveDay() {
    this.daySavedAt = Date.now();
    await this.setStoreValue('dayStats', this.day).catch(this.error);
  }

  async saveHistory() {
    this.historySavedAt = Date.now();
    await this.setStoreValue('pressureHistory', this.history).catch(this.error);
  }

  /** For the app's status line. */
  getQueueStatus() {
    return { waiting: this.queue.size, busy: Boolean(this.queue.working), lastLive: this.lastLive, available: this.getAvailable() };
  }

  /** Called by the app for every MQTT message of this station (after the app's rate limit). */
  onMqttMessage(parsed, payload, retained) {
    this.enqueue(parsed, payload, retained);
    this.queue.run().catch(this.error);
  }

  /** Keeps only the newest waiting message per topic; a live message stays live. */
  enqueue(parsed, payload, retained) {
    if (!parsed) return;
    this.queue.put(parsed.capability || parsed.kind, { parsed, payload, retained },
      (waiting, item) => ({ ...item, retained: item.retained && waiting.retained }));
  }

  async handleMessage(parsed, payload, retained) {
    if (!parsed || this.deleted) return;

    if (!retained && parsed.kind !== 'ota') {
      const silentSince = this.lastLive;
      this.lastLive = Date.now();
      this.lastLiveTopic = parsed.capability || parsed.kind;
      if (this.lastLive - this.liveSavedAt > LIVE_SAVE_MS) await this.saveLive();
      if (!this.getAvailable()) await this.markAvailable(silentSince);
    }

    // A topic that comes in means the sensor is there, even if its first value is nan.
    if (parsed.capability) {
      if (!this.hasCapability(parsed.capability)) await this.ensureCapabilities([parsed.capability]);
      if (!retained) this.markSeen(parsed.capability);
    }

    if (parsed.kind === 'sensor') {
      const value = parseNumber(payload);
      if (value === null) return; // nan: sensor failed, ignore
      await this.setValue(parsed.capability, value);
      if (parsed.capability === 'measure_voltage') await this.updateBatteryPercent(value);
      if (parsed.capability === 'measure_temperature' && !retained) await this.addTemperature(value);

      if (parsed.capability === 'measure_pressure' && !retained) {
        await this.addPressureReading(value);
        await this.updateForecast(true);
      }
      if (['temperatuur', 'luchtvochtigheid', 'dauwpunt'].includes(parsed.sensor)) {
        await this.updateFogAndFrost(!retained);
        await this.updateNightFrost(!retained);
      }
      return;
    }

    if (parsed.kind === 'binary') {
      const on = parseOnOff(payload);
      if (on !== null) await this.setValue(parsed.capability, on);
      return;
    }

    if (parsed.kind === 'modus') {
      const modus = String(payload).trim();
      if (!modus) return;
      this.lastModus = { text: modus, at: Date.now(), live: !retained };
      const previous = this.getCapabilityValue('meetstation_modus');
      if (await this.setValue('meetstation_modus', modus) && previous !== null) {
        await this.driver.modusChangedTrigger.trigger(this, { modus }).catch(this.error);
      }
      // No ota_mode published yet: derive the update mode from the modus text (only shown, never
      // published: the app publishes ota_mode only when the user or a Flow changes it).
      if (!this.otaKnown) await this.setValue('meetstation_updatemodus', isOtaModus(modus));
      await this.checkAvailability();
      return;
    }

    if (parsed.kind === 'ota') {
      const on = parseOnOff(payload);
      if (on === null) return;
      this.otaKnown = true;
      // Only shown; publishing happens in the capability listener (user / Flow), so no echo.
      await this.setValue('meetstation_updatemodus', on);
    }
  }

  async addPressureReading(pressure) {
    const now = Date.now();
    const last = this.history[this.history.length - 1];
    if (last && now - last.t < MIN_HISTORY_STEP_MS) {
      last.p = pressure; // keep the newest value, not an extra point
    } else {
      this.history = forecast.addReading(this.history, pressure, now);
    }
    if (now - this.historySavedAt >= HISTORY_SAVE_MS) await this.saveHistory();
  }

  currentMonth() {
    const month = new Date().toLocaleString('en-US', { timeZone: this.homey.clock.getTimezone(), month: 'numeric' });
    return Number(month);
  }

  /** Forecast, pressure change and fog/frost from the current values. `live`: allowed to fire Flow triggers. */
  async updateDerived(live) {
    await this.updateForecast(live);
    await this.updateFogAndFrost(live);
    await this.updateNightFrost(live);
  }

  /** Pressure change over 3 h and the Zambretti forecast. `live`: allowed to fire Flow triggers. */
  async updateForecast(live) {
    if (!this.hasCapability('meetstation_voorspelling')) return;

    // Measured from the newest reading, so a station that is briefly silent keeps its forecast.
    const latest = this.history[this.history.length - 1];
    const change = latest ? forecast.pressureChange3h(this.history, latest.t) : null;
    const previousText = this.getCapabilityValue('meetstation_voorspelling');

    if (change === null) {
      await this.setValue('meetstation_drukverandering', null);
      await this.setValue('meetstation_voorspelling', this.homey.__('forecast.not_enough_data'));
      if (this.getStoreValue('forecastLetter') !== null) await this.setStoreValue('forecastLetter', null).catch(this.error);
      return;
    }

    const trend = forecast.trendOf(change);
    const letter = forecast.zambrettiLetter(latest.p, trend, this.currentMonth());
    const text = forecast.forecastText(letter, this.homey.i18n.getLanguage());

    await this.setValue('meetstation_drukverandering', change);
    await this.setValue('meetstation_voorspelling', text);
    if (this.getStoreValue('forecastLetter') !== letter) await this.setStoreValue('forecastLetter', letter).catch(this.error);

    if (live && previousText !== null && text !== previousText) {
      await this.driver.voorspellingChangedTrigger.trigger(this, { tekst: text }).catch(this.error);
    }

    const fallingFast = forecast.isFallingFast(change);
    const wasFallingFast = this.getStoreValue('fallingFast') === true;
    if (fallingFast !== wasFallingFast) await this.setStoreValue('fallingFast', fallingFast).catch(this.error);
    if (live && fallingFast && !wasFallingFast) {
      await this.driver.pressureFallingFastTrigger.trigger(this, { drukverandering: change }).catch(this.error);
    }
  }

  /** Fog and frost risk from temperature, humidity and the station's dew point. */
  async updateFogAndFrost(live) {
    if (!this.hasCapability('alarm_generic.mist')) return;
    const temperature = this.getCapabilityValue('measure_temperature');
    const humidity = this.getCapabilityValue('measure_humidity');
    const dew = this.getCapabilityValue('measure_temperature.dauwpunt');

    const fog = forecast.fogRisk(temperature, dew, humidity);
    if (fog !== null) await this.setAlarm('alarm_generic.mist', fog, live && this.driver.mistBegintTrigger);

    const frost = forecast.frostRisk(temperature, dew);
    if (frost !== null) await this.setAlarm('alarm_generic.gladheid', frost, live && this.driver.gladheidBegintTrigger);
  }

  async setAlarm(capability, value, trigger) {
    const previous = this.getCapabilityValue(capability);
    if (!await this.setValue(capability, value)) return;
    if (trigger && value && previous === false) await trigger.trigger(this, {}).catch(this.error);
  }

  getForecastLetter() {
    return this.getStoreValue('forecastLetter');
  }

  /** Battery percentage from the average of the last valid voltages (see lib/battery.js). */
  async updateBatteryPercent(voltage) {
    this.recentVoltages = battery.addVoltage(this.recentVoltages, voltage);
    const percent = battery.voltageToPercent(battery.average(this.recentVoltages));
    if (percent !== null) await this.setValue('measure_battery', percent);
  }

  // ---- Every 30 s: availability, midnight, night frost ----

  tick() {
    this.checkAvailability().catch(this.error);
    // Through the message queue, so a closing day or the night frost alarm never runs at the same time
    // as a message (no double Flow triggers). At most one waiting tick.
    if (this.tickPending || this.deleted) return;
    this.tickPending = true;
    this.queue.runExclusive(async () => {
      try {
        await this.rolloverDay(Date.now());
        await this.updateNightFrost(true);
      } finally {
        this.tickPending = false;
      }
    }).catch((err) => this.error('Periodic update failed:', reasonOf(err)));
  }

  // ---- Day statistics (lib/daystats.js) ----

  timeZone() {
    return this.homey.clock.getTimezone();
  }

  /**
   * Closes the stored day when midnight has passed (also when the app was off) and starts a new one.
   * At the start of the app (first call) it also shows the stored values.
   */
  async rolloverDay(now) {
    if (!this.hasCapability('measure_temperature')) return;
    const key = daystats.dateKey(now, this.timeZone());
    const { today } = this.day;
    if (today && today.date === key && this.dayShown) return;
    if (!today || today.date !== key) {
      if (today) await this.closeDay(today, key);
      this.day.today = daystats.newDay(key);
      await this.saveDay();
    }
    this.dayShown = true;
    await this.showDay();
  }

  async closeDay(today, newKey) {
    const summary = daystats.closeDay(today, this.timeZone());
    this.day.days = daystats.addSummary(this.day.days, summary);
    const isYesterday = summary.date === daystats.addDays(newKey, -1);
    const typeText = this.dayTypeText(summary.min, summary.max);
    const missing = Math.round(summary.missingMs / 60000);
    this.log(`Day ${summary.date} closed: min ${summary.min} at ${this.formatHour(summary.minAt)}, max ${summary.max} at `
      + `${this.formatHour(summary.maxAt)}, ${typeText}, ${summary.complete ? 'complete' : 'incomplete'} (${missing} min without data)`);
    if (isYesterday && summary.min !== null) {
      await this.driver.dagAfgeslotenTrigger.trigger(this, {
        max: summary.max,
        max_tijd: this.formatHour(summary.maxAt),
        min: summary.min,
        min_tijd: this.formatHour(summary.minAt),
        dagsoort: typeText,
        volledig: summary.complete,
      }).catch(this.error);
    }

    const wasOn = this.day.heatwave === true;
    const on = daystats.isHeatwave(this.day.days, wasOn);
    this.day.heatwave = on;
    if (on !== wasOn) {
      this.log(`Heat wave ${on ? 'begins' : 'ends'} (${summary.date})`);
      await this.setValue('alarm_generic.hittegolf', on);
      const trigger = on ? this.driver.hittegolfBegintTrigger : this.driver.hittegolfEindigtTrigger;
      await trigger.trigger(this, {}).catch(this.error);
    }
  }

  /** Shows today's and yesterday's values and the heat wave from the stored day statistics. */
  async showDay() {
    const { today, days } = this.day;
    if (!today) return;
    await this.setValue('measure_temperature.max_vandaag', today.max);
    await this.setValue('measure_temperature.min_vandaag', today.min);
    await this.setValue('meetstation_dagsoort', today.min === null ? null : this.dayTypeText(today.min, today.max));
    const last = days[days.length - 1];
    const yesterday = last && last.date === daystats.addDays(today.date, -1) ? last : null;
    await this.setValue('measure_temperature.max_gisteren', yesterday ? yesterday.max : null);
    await this.setValue('measure_temperature.min_gisteren', yesterday ? yesterday.min : null);
    await this.setValue('alarm_generic.hittegolf', this.day.heatwave === true);
  }

  /** A live temperature: today's minimum, maximum and day type. */
  async addTemperature(value) {
    if (!this.hasCapability('measure_temperature')) return;
    const now = Date.now();
    await this.rolloverDay(now);
    const before = this.day.today;
    const today = daystats.addSample(before, value, now, this.timeZone());
    today.typeKey = daystats.dayTypes(today.min, today.max).join('+') || 'gewoon';
    this.day.today = today;

    await this.setValue('measure_temperature.max_vandaag', today.max);
    await this.setValue('measure_temperature.min_vandaag', today.min);
    const text = this.dayTypeText(today.min, today.max);
    await this.setValue('meetstation_dagsoort', text);
    // Not on the first measurement of the day: that is the start of a day, not a change.
    if (before.min !== null && before.typeKey !== today.typeKey) {
      this.log(`Day type changed to ${text}`);
      await this.driver.dagsoortChangedTrigger.trigger(this, { dagsoort: text }).catch(this.error);
    }
    if (now - this.daySavedAt >= DAY_SAVE_MS) await this.saveDay();
  }

  dayTypeText(min, max) {
    const types = daystats.dayTypes(min, max);
    if (types.length === 0) return this.homey.__('daytype.gewoon');
    return types.map((type) => this.homey.__(`daytype.${type}`)).join(' · ');
  }

  /** For the condition card: today (so far) is a day of this type. */
  isDayType(type) {
    const { today } = this.day;
    return Boolean(today) && daystats.isDayType(today.min, today.max, type);
  }

  // ---- Night frost (lib/nightfrost.js) ----

  /** Homey's location, or null (then night counts from 18:00 to 08:00). */
  location() {
    try {
      const latitude = this.homey.geolocation.getLatitude();
      const longitude = this.homey.geolocation.getLongitude();
      if (Number.isFinite(latitude) && Number.isFinite(longitude) && !(latitude === 0 && longitude === 0)) {
        return { latitude, longitude };
      }
    } catch (err) {
      // no location (or no permission): fixed hours
    }
    return null;
  }

  /** Night frost risk for the coming night. `live`: allowed to fire the Flow trigger. */
  async updateNightFrost(live) {
    if (!this.hasCapability('alarm_generic.nachtvorst')) return;
    const now = Date.now();
    const when = nightfrost.phase(now, this.location(), this.timeZone());
    // A silent station has old values: then only switch off when it is day.
    if (!this.getAvailable() && when !== 'day') return;

    const temperature = this.getCapabilityValue('measure_temperature');
    const dew = this.getCapabilityValue('measure_temperature.dauwpunt');
    const latest = this.history[this.history.length - 1];
    const pressureChange = latest && now - latest.t <= PRESSURE_FRESH_MS
      ? forecast.pressureChange3h(this.history, latest.t) : null;
    const current = this.getCapabilityValue('alarm_generic.nachtvorst');
    const on = nightfrost.nightFrost({
      phase: when, temperature, dew, pressureChange, wasOn: current === true,
    });
    if (on === null || on === current) return;
    if (!await this.setValue('alarm_generic.nachtvorst', on)) return;
    if (current !== null) {
      this.log(`Night frost risk ${on ? 'on' : 'off'}: ${when}, temperature ${temperature}, dew point ${dew}, `
        + `pressure change ${pressureChange === null ? 'unknown' : pressureChange} hPa/3 h`);
    }
    if (on && live && current === false) {
      await this.driver.nachtvorstBegintTrigger.trigger(this, { temperatuur: temperature, dauwpunt: dew }).catch(this.error);
    }
  }

  /**
   * Unavailable after 3 x the interval of the last known modus, at least 15 minutes. The message says
   * whether the station is silent or the app has no connection to the broker. Every change is logged
   * with the last message and the modus the decision was based on.
   */
  async checkAvailability() {
    const modus = this.value('meetstation_modus');
    const now = Date.now();
    if (!isSilent(this.lastLive, now, modus)) {
      if (!this.getAvailable()) await this.markAvailable(null);
      return;
    }
    const cause = this.homey.app.isConnected() ? 'silent' : 'broker';
    if (!this.getAvailable() && this.unavailableCause === cause) return;
    this.unavailableCause = cause;
    this.log(`Unavailable (${cause === 'broker' ? 'no MQTT connection' : 'station silent'}): last message `
      + `${this.formatClock(this.lastLive)} (${this.lastLiveTopic || 'before restart'}, `
      + `${this.minutesAgo(this.lastLive, now)} min ago), modus "${modus}" ${this.describeLastModus()}, `
      + `limit ${silenceTimeoutMs(modus) / 60000} min, ${this.queue.size} message(s) waiting`);
    const time = this.formatTime(this.lastLive);
    const message = cause === 'broker'
      ? this.homey.__('device.no_broker', { time })
      : this.homey.__('device.no_data_since', { time });
    await this.setUnavailable(message).catch(this.error);
  }

  async markAvailable(silentSince) {
    const silence = silentSince ? `, silent ${this.minutesAgo(silentSince, Date.now())} min since ${this.formatClock(silentSince)}` : '';
    this.log(`Available again: message on ${this.lastLiveTopic || '?'}${silence}, `
      + `modus "${this.value('meetstation_modus')}" ${this.describeLastModus()}`);
    this.unavailableCause = null;
    await this.setAvailable().catch(this.error);
  }

  describeLastModus() {
    if (!this.lastModus) return '(no modus message since app start)';
    return `(last modus message ${this.formatClock(this.lastModus.at)}${this.lastModus.live ? '' : ', retained'}: "${this.lastModus.text}")`;
  }

  minutesAgo(ms, now) {
    return Math.round((now - ms) / 6000) / 10;
  }

  /** HH:MM in Homey's time zone (Flow tokens), '' for none. */
  formatHour(ms) {
    if (typeof ms !== 'number') return '';
    return new Date(ms).toLocaleTimeString('nl-NL', { timeZone: this.timeZone(), hour: '2-digit', minute: '2-digit', hour12: false });
  }

  /** HH:MM:SS in Homey's time zone, for the log. */
  formatClock(ms) {
    return new Date(ms).toLocaleTimeString('nl-NL', { timeZone: this.homey.clock.getTimezone(), hour12: false });
  }

  formatTime(ms) {
    const locale = this.homey.i18n.getLanguage() === 'nl' ? 'nl-NL' : 'en-GB';
    const date = new Date(ms);
    const options = { timeZone: this.homey.clock.getTimezone(), hour: '2-digit', minute: '2-digit' };
    if (Date.now() - ms > 20 * 60 * 60 * 1000) Object.assign(options, { day: 'numeric', month: 'short' });
    return date.toLocaleString(locale, options);
  }

  async setUpdateMode(on) {
    await this.homey.app.publishOtaMode(this.naam, on);
    await this.setValue('meetstation_updatemodus', on);
  }

  isUpdateModeOn() {
    return this.value('meetstation_updatemodus') === true;
  }

  // ---- "Sensoren opnieuw zoeken" (repair) ----

  /** What the repair would do: remove stale sensors (and what depends on them), reorder the rest. */
  repairPlan() {
    const current = this.getCapabilities();
    const stale = caps.staleCapabilities(current, this.seen, this.lastLive, STALE_AFTER_MS);
    const sources = current.filter((c) => !caps.isDerived(c) && !stale.includes(c));
    const after = caps.capabilitiesFor(sources);
    const remove = current.filter((c) => !after.includes(c));
    const remaining = current.filter((c) => !remove.includes(c));
    const { readd } = caps.reorderPlan(remaining);
    const language = this.homey.i18n.getLanguage();
    const list = (ids) => ids.map((id) => ({ id, title: caps.title(id, language) }));
    return { remove: list(remove), reorder: list(readd), staleHours: STALE_AFTER_MS / 3600000 };
  }

  /**
   * Runs through the message queue: no message can add a capability back while the repair removes
   * and re-adds them.
   */
  applyRepair({ reorder }) {
    return this.queue.runExclusive(() => this.repair({ reorder }));
  }

  async repair({ reorder }) {
    const plan = this.repairPlan();
    const result = { removed: [], reordered: [], cleared: [], notCleared: [] };

    for (const { id } of plan.remove) {
      const topic = topicForCapability(this.naam, id);
      if (topic) {
        try {
          await this.homey.app.clearRetained(topic);
          result.cleared.push(topic);
        } catch (err) {
          result.notCleared.push(topic);
        }
      }
      this.log(`Removing capability ${id}`);
      await this.removeCapability(id);
      delete this.seen[id];
      result.removed.push(id);
    }
    await this.saveSeen();

    if (reorder && plan.reorder.length > 0) {
      const ids = plan.reorder.map(({ id }) => id);
      const values = Object.fromEntries(ids.map((id) => [id, this.getCapabilityValue(id)]));
      for (const id of ids) await this.removeCapability(id);
      for (const id of ids) {
        await this.addCapability(id);
        await this.applyOptions(id);
        if (values[id] !== null && values[id] !== undefined) {
          await this.setCapabilityValue(id, values[id]).catch(this.error);
        }
      }
      if (ids.includes('meetstation_updatemodus')) {
        this.updateModeListener = false;
        this.registerUpdateModeListener();
      }
      result.reordered = ids;
    }
    return result;
  }
}

module.exports = MeetstationDevice;
