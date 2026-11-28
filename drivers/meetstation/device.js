'use strict';

const Homey = require('homey');
const {
  parseTopic, topicForCapability, parseNumber, parseOnOff, isOtaModus, silenceTimeoutMs, isSilent,
} = require('../../lib/meetstation');
const caps = require('../../lib/capabilities');
const battery = require('../../lib/battery');
const forecast = require('../../lib/forecast');
const { LatestQueue } = require('../../lib/latestqueue');

// Store at most one pressure reading per this interval (OTA mode measures every 30 s).
const MIN_HISTORY_STEP_MS = 55 * 1000;

const CHECK_INTERVAL_MS = 30 * 1000;

// Report a message whose handling (calls to Homey) takes longer than this; the queue keeps waiting.
const SLOW_MESSAGE_MS = 30 * 1000;

// "Sensoren opnieuw zoeken" removes sensors without a message for this long.
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

// Write the "last seen" times per sensor at most this often (they only matter at the scale of hours).
const SEEN_SAVE_MS = 10 * 60 * 1000;

// Write the station's last sign of life to the store at most this often (availability uses memory).
const LIVE_SAVE_MS = 60 * 1000;

class MeetstationDevice extends Homey.Device {
  async onInit() {
    this.naam = this.getData().naam;
    this.otaKnown = false; // true once we've seen <naam>/ota_mode on MQTT
    // Messages are handled one at a time (they can add capabilities). Waiting messages are kept per
    // topic, newest value only, so a flood can never pile up calls to Homey.
    this.queue = new LatestQueue(
      (key, { parsed, payload, retained }) => this.handleMessage(parsed, payload, retained),
      (key, { payload }, err) => this.error(`Message on ${key} (${JSON.stringify(payload)}) failed:`, err.message || err),
      {
        ms: SLOW_MESSAGE_MS,
        onSlow: (key, { payload }, ms) => this.error(`Handling ${key} (${JSON.stringify(payload)}) takes longer than ${ms / 1000} s;`
          + ` ${this.queue.size} message(s) waiting`),
        setTimeout: (fn, ms) => this.homey.setTimeout(fn, ms),
        clearTimeout: (t) => this.homey.clearTimeout(t),
      },
    );
    this.lastModus = null; // { text, at, live }: the last modus message, for the availability log
    this.lastLiveTopic = null;

    this.history = this.getStoreValue('pressureHistory') || [];
    this.recentVoltages = []; // last valid battery voltages, for the percentage (memory only)

    // Homey: never both measure_battery and alarm_battery. Older versions had the alarm.
    if (this.hasCapability('alarm_battery')) {
      this.log('Removing alarm_battery (replaced by measure_battery)');
      await this.removeCapability('alarm_battery').catch(this.error);
    }

    // Last live message per source capability. Capabilities without a time (older versions, new
    // device) start now, so "Sensoren opnieuw zoeken" doesn't remove them right away.
    this.seen = this.getStoreValue('capSeen') || {};
    const now = Date.now();
    for (const cap of this.getCapabilities()) {
      if (!caps.isDerived(cap) && typeof this.seen[cap] !== 'number') this.seen[cap] = now;
    }
    await this.saveSeen();

    for (const cap of this.getCapabilities()) await this.applyOptions(cap);
    // Derived capabilities that a newer version gives (e.g. the OTA switch for a station without modus).
    await this.ensureCapabilities([]);
    this.registerUpdateModeListener();

    const appLive = this.homey.app.getStationLastLive(this.naam);
    const storedLive = this.getStoreValue('lastLive');
    this.lastLive = Math.max(appLive || 0, storedLive || 0) || Date.now();
    await this.saveLive();

    // Fill values right away from the retained messages the app already received (through the same
    // queue as live messages, so never two at once). A topic the device has no capability for yet
    // (e.g. a light sensor added later) adds it here.
    for (const { topic, payload } of this.homey.app.getStationMessages(this.naam)) {
      this.enqueue(parseTopic(topic), payload, true);
    }
    this.ready = true;
    await this.queue.run();

    await this.updateForecast(false);
    await this.updateFogAndFrost(false);

    this.checkTimer = this.homey.setInterval(() => this.checkAvailability().catch(this.error), CHECK_INTERVAL_MS);
    await this.checkAvailability();
    this.log(`Meetstation ${this.naam} initialized with ${this.getCapabilities().length} capabilities`);
  }

  async onUninit() {
    this.homey.clearInterval(this.checkTimer);
  }

  async onDeleted() {
    this.homey.clearInterval(this.checkTimer);
  }

  /**
   * Sets a capability only when it exists and the value really changes (Insights and Flow triggers
   * stay quiet, and an incoming value equal to the current one costs nothing). Returns true if set.
   */
  async setValue(capability, value) {
    if (!this.hasCapability(capability) || this.getCapabilityValue(capability) === value) return false;
    await this.setCapabilityValue(capability, value).catch((err) => this.error(`Setting ${capability} failed:`, err.message));
    return true;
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

  /** Adds capabilities for topics that came in, plus the derived capabilities they complete. */
  async ensureCapabilities(sources) {
    const missing = caps.capabilitiesFor([...this.getCapabilities(), ...sources])
      .filter((cap) => !this.hasCapability(cap));
    if (missing.length === 0) return;
    for (const cap of missing) {
      this.log(`Adding capability ${cap}`);
      await this.addCapability(cap);
      await this.applyOptions(cap);
    }
    if (missing.includes('meetstation_updatemodus')) {
      await this.setValue('meetstation_updatemodus', false);
      this.registerUpdateModeListener();
    }
    // Newly added derived capabilities get their value from what's already there.
    await this.updateForecast(false);
    await this.updateFogAndFrost(false);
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
    if (!parsed) return;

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

      if (parsed.capability === 'measure_pressure' && !retained) {
        await this.addPressureReading(value);
        await this.updateForecast(true);
      }
      if (['temperatuur', 'luchtvochtigheid', 'dauwpunt'].includes(parsed.sensor)) {
        await this.updateFogAndFrost(!retained);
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
    await this.setStoreValue('pressureHistory', this.history).catch(this.error);
  }

  currentMonth() {
    const month = new Date().toLocaleString('en-US', { timeZone: this.homey.clock.getTimezone(), month: 'numeric' });
    return Number(month);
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

  /**
   * Unavailable after 3 x the interval of the last known modus, at least 15 minutes. Every change is
   * logged with the last message and the modus the decision was based on.
   */
  async checkAvailability() {
    const modus = this.value('meetstation_modus');
    const now = Date.now();
    if (isSilent(this.lastLive, now, modus)) {
      if (!this.getAvailable()) return;
      this.log(`Unavailable: last message ${this.formatClock(this.lastLive)} (${this.lastLiveTopic || 'before restart'}, `
        + `${this.minutesAgo(this.lastLive, now)} min ago), modus "${modus}" ${this.describeLastModus()}, `
        + `limit ${silenceTimeoutMs(modus) / 60000} min, ${this.queue.size} message(s) waiting`);
      await this.setUnavailable(this.homey.__('device.no_data_since', { time: this.formatTime(this.lastLive) })).catch(this.error);
    } else if (!this.getAvailable()) {
      await this.markAvailable(null);
    }
  }

  async markAvailable(silentSince) {
    const silence = silentSince ? `, silent ${this.minutesAgo(silentSince, Date.now())} min since ${this.formatClock(silentSince)}` : '';
    this.log(`Available again: message on ${this.lastLiveTopic || '?'}${silence}, `
      + `modus "${this.value('meetstation_modus')}" ${this.describeLastModus()}`);
    await this.setAvailable().catch(this.error);
  }

  describeLastModus() {
    if (!this.lastModus) return '(no modus message since app start)';
    return `(last modus message ${this.formatClock(this.lastModus.at)}${this.lastModus.live ? '' : ', retained'}: "${this.lastModus.text}")`;
  }

  minutesAgo(ms, now) {
    return Math.round((now - ms) / 6000) / 10;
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
    if (!this.hasCapability('meetstation_updatemodus')) throw new Error(this.homey.__('errors.no_modus'));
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
    const describe = (list) => list.map((id) => ({ id, title: caps.title(id, language) }));
    return { remove: describe(remove), reorder: describe(readd), staleHours: STALE_AFTER_MS / 3600000 };
  }

  async applyRepair({ reorder }) {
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
