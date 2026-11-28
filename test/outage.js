'use strict';

/**
 * Scenario test in real time (about 1.5 minutes): `npm run test:outage`.
 *
 * The app (on the fake Homey, with the real mqtt.js client) and a simulated station use a local test
 * broker. Checks, in order:
 *  1. an invalid port set while running: reported, no attempt, no crash; a valid port connects again;
 *  2. a broker outage of 1 minute: attempts after 5, 10, 20, 30 s, three log lines in total, the
 *     device stays available, a publish fails right away, everything works again after the outage;
 *  3. a short second outage: the wait is back to 5 s.
 */

require('./helpers/fake-homey');
const assert = require('node:assert/strict');
const mqtt = require('mqtt');
const { TestBroker } = require('./helpers/broker');
const { createApp, addDevice } = require('./helpers/station');
const caps = require('../lib/capabilities');

const NAAM = 'teststation';
const OUTAGE_MS = 60 * 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const started = Date.now();
const at = () => `${((Date.now() - started) / 1000).toFixed(1).padStart(5)} s`;
const say = (text) => console.log(`${at()}  ${text}`);

async function waitFor(what, check, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await sleep(50);
  }
  throw new Error(`Timed out after ${ms / 1000} s waiting for ${what}`);
}

const problems = [];
process.on('uncaughtException', (err) => problems.push(`uncaughtException: ${err.stack || err}`));
process.on('unhandledRejection', (err) => problems.push(`unhandledRejection: ${(err && err.stack) || err}`));

async function main() {
  const broker = new TestBroker();
  const port = await broker.start(0);
  say(`test broker on 127.0.0.1:${port}`);

  // The station: publishes a round every 10 s, retained like ESPHome.
  const station = mqtt.connect({
    host: '127.0.0.1', port, clientId: 'station', reconnectPeriod: 1000,
  });
  let temperature = 10;
  const publishRound = () => {
    temperature = Math.round((temperature + 0.1) * 10) / 10;
    station.publish(`${NAAM}/sensor/temperatuur/state`, String(temperature), { retain: true });
    station.publish(`${NAAM}/sensor/luchtdruk_zeeniveau/state`, '1012.4', { retain: true });
    station.publish(`${NAAM}/modus`, 'Normaal (5 min)', { retain: true });
  };
  await new Promise((resolve) => station.once('connect', resolve));
  publishRound();
  const stationTimer = setInterval(publishRound, 10 * 1000);

  const ctx = await createApp({
    realClient: true,
    settings: {
      broker: '127.0.0.1', port, username: '', password: '', settingsVersion: 2,
    },
  });
  const { app, homey } = ctx;
  await waitFor('the first connection', () => app.isConnected());
  await waitFor('the retained messages', () => app.getStationNames().includes(NAAM));
  const device = await addDevice(ctx, {
    naam: NAAM,
    capabilities: caps.capabilitiesFor(['measure_temperature', 'measure_pressure', 'meetstation_modus']),
  });
  await waitFor('values on the device', () => device.getCapabilityValue('measure_temperature') !== null);
  say(`connected, device has temperature ${device.getCapabilityValue('measure_temperature')}`);

  // ---- 1. invalid port while running ----
  homey.settings.set('port', 99999);
  await sleep(1500);
  assert.equal(app.isConnected(), false);
  assert.equal(app.getStatus().error, 'errors.invalid_port');
  const attemptsBefore = ctx.attempts.length;
  await sleep(6000);
  assert.equal(ctx.attempts.length, attemptsBefore, 'no attempts with an invalid port');
  say('invalid port 99999: reported, no attempts, no crash');
  homey.settings.set('port', port);
  await waitFor('connecting with the valid port again', () => app.isConnected(), 5000);
  say('valid port again: connected');

  // ---- 2. outage of 1 minute ----
  await sleep(2000);
  const linesBefore = app.lines.length;
  const attemptsBeforeOutage = ctx.attempts.length;
  const downAt = Date.now();
  await broker.stop();
  say('broker down');
  await waitFor('the app to notice', () => !app.isConnected(), 2000);

  const otaStart = Date.now();
  await assert.rejects(device.setUpdateMode(true), /errors\.not_connected/);
  assert.ok(Date.now() - otaStart < 1000, 'OTA switch fails right away during the outage');

  let unavailable = 0;
  while (Date.now() - downAt < OUTAGE_MS) {
    if (!device.getAvailable()) unavailable += 1;
    await sleep(500);
  }
  await broker.start(port);
  const upAt = Date.now();
  say('broker up again');
  await waitFor('reconnecting', () => app.isConnected(), 31 * 1000);
  const reconnectedAfter = (Date.now() - upAt) / 1000;
  say(`reconnected ${reconnectedAfter.toFixed(1)} s after the broker came back`);

  const outageAttempts = ctx.attempts.slice(attemptsBeforeOutage);
  const gaps = outageAttempts.map((t, i) => Math.round(((t - (i === 0 ? downAt : outageAttempts[i - 1])) / 1000) * 10) / 10);
  say(`waits between attempts: ${gaps.join(', ')} s`);
  [5, 10, 20, 30].forEach((expected, i) => assert.ok(Math.abs(gaps[i] - expected) < 1.5, `wait ${i + 1}: ${gaps[i]} s, expected ${expected} s`));
  assert.equal(app.reconnectDelay, 5000, 'wait back to 5 s after connecting');
  assert.ok(reconnectedAfter <= 31);

  const lines = app.lines.slice(linesBefore).filter((l) => /^MQTT /.test(l));
  lines.forEach((l) => say(`log: ${l}`));
  assert.equal(lines.length, 3, 'three log lines for the whole outage');
  assert.match(lines[0], /^MQTT connection to 127\.0\.0\.1:\d+ lost/);
  assert.match(lines[1], /^MQTT not connected to 127\.0\.0\.1:\d+: (connect )?ECONNREFUSED/);
  assert.match(lines[2], /^MQTT connected again after \d+ s \(attempt 4\)/);
  assert.equal(unavailable, 0, 'device stayed available during the outage');

  const before = device.getCapabilityValue('measure_temperature');
  await waitFor('a new value after the outage', () => device.getCapabilityValue('measure_temperature') > before, 15000);
  await device.setUpdateMode(true);
  await waitFor('the OTA echo', () => device.getCapabilityValue('meetstation_updatemodus') === true, 3000);
  assert.equal(String(broker.retained.get(`${NAAM}/ota_mode`)), 'ON');
  say(`after the outage: temperature ${device.getCapabilityValue('measure_temperature')}, OTA switch works`);

  // ---- 3. short outage: the wait starts at 5 s again ----
  const attemptsBeforeShort = ctx.attempts.length;
  const shortDownAt = Date.now();
  await broker.stop();
  await sleep(2000);
  await broker.start(port);
  await waitFor('reconnecting after the short outage', () => app.isConnected(), 8000);
  const firstWait = (ctx.attempts[attemptsBeforeShort] - shortDownAt) / 1000;
  say(`short outage: first attempt after ${firstWait.toFixed(1)} s, connected`);
  assert.ok(Math.abs(firstWait - 5) < 1.5);

  // ---- clean up ----
  clearInterval(stationTimer);
  station.end(true);
  await device.onUninit();
  await app.onUninit();
  homey.timers.clearAll();
  await broker.stop();

  assert.deepEqual(problems, [], 'no uncaught exceptions or unhandled rejections');
  assert.deepEqual(device.errors, []);
  say('OK: all outage checks passed');
}

main().then(() => process.exit(0), (err) => {
  console.error(`${at()}  FAILED: ${err.stack || err}`);
  if (problems.length) console.error(problems.join('\n'));
  process.exit(1);
});
