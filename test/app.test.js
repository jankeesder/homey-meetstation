'use strict';

const fake = require('./helpers/fake-homey');

const {
  describe, it, beforeEach, afterEach,
} = require('node:test');
const assert = require('node:assert/strict');
const { createApp, CONFIGURED } = require('./helpers/station');

const mqttLines = (app) => app.lines.filter((l) => /^MQTT (connected|connection|not connected)/.test(l));

describe('app: connection (1.3.4)', () => {
  let clock;
  beforeEach(() => {
    clock = fake.createClock();
    clock.install();
  });
  afterEach(() => clock.uninstall());

  it('an invalid port is reported, not tried, and never crashes the app', async () => {
    const { app, clients, homey } = await createApp({ clock, settings: { ...CONFIGURED, port: 99999 } });
    assert.equal(clients.length, 0);
    assert.equal(app.getStatus().connected, false);
    assert.equal(app.getStatus().error, 'errors.invalid_port');
    assert.equal(app.connectionProblem(), 'errors.invalid_port');
    await assert.rejects(app.publishOtaMode('meetstation-1', true), /errors\.invalid_port/);

    // Changed while running: still no attempt and no crash; a valid port connects.
    homey.settings.set('port', 70000);
    await clock.advance(1500);
    assert.equal(clients.length, 0);
    homey.settings.set('port', 1883);
    await clock.advance(1500);
    assert.equal(clients.length, 1);
    assert.equal(clients[0].options.port, 1883);
  });

  it('a port that mqtt.js refuses synchronously is caught (this crashed 1.3.3)', async () => {
    // The real mqtt.connect() throws ERR_SOCKET_BAD_PORT right away for port 99999.
    // No broker set, so creating the app makes no real connection attempt.
    const { app } = await createApp({ clock, settings: { settingsVersion: 2 }, realClient: true });
    app.config = { ok: true, host: '127.0.0.1', port: 99999 };
    assert.doesNotThrow(() => app.openClient());
    assert.match(app.getStatus().error, /Port should be/);
    assert.deepEqual(clock.pendingTimeouts(), [5000]); // tried again later, not given up
    await app.onUninit();
  });

  it('waits 5, 10, 20, 30, 30 s between attempts and 5 s again after a connection', async () => {
    const { app, clients } = await createApp({ clock });
    clients[0].accept();
    clients[0].drop();
    const waits = [];
    for (let i = 0; i < 5; i += 1) {
      const [wait] = clock.pendingTimeouts();
      waits.push(wait);
      await clock.advance(wait);
      clients[clients.length - 1].refuse();
    }
    assert.deepEqual(waits, [5000, 10000, 20000, 30000, 30000]);

    await clock.advance(clock.pendingTimeouts()[0]);
    clients[clients.length - 1].accept();
    assert.equal(app.isConnected(), true);
    clients[clients.length - 1].drop();
    assert.deepEqual(clock.pendingTimeouts(), [5000]);
  });

  it('logs only when the status changes, not every attempt', async () => {
    const { app, clients } = await createApp({ clock });
    clients[0].accept();
    clients[0].drop();
    for (let i = 0; i < 8; i += 1) {
      await clock.advance(clock.pendingTimeouts()[0]);
      clients[clients.length - 1].refuse('ECONNREFUSED');
    }
    await clock.advance(clock.pendingTimeouts()[0]);
    clients[clients.length - 1].accept();

    const lines = mqttLines(app);
    assert.equal(lines.length, 4, lines.join('\n'));
    assert.match(lines[0], /^MQTT connected to 10\.0\.4\.99:1883/);
    assert.match(lines[1], /^MQTT connection to 10\.0\.4\.99:1883 lost: errors\.connection_lost/);
    assert.match(lines[2], /^MQTT not connected to 10\.0\.4\.99:1883: ECONNREFUSED/);
    assert.match(lines[3], /^MQTT connected again after \d+ s \(attempt 9\)/);
    // Every new connection subscribes again (clean session).
    assert.ok(clients[clients.length - 1].subscribed.includes('+/sensor/+/state'));
  });

  it('a publish the broker does not confirm fails after 10 s', async () => {
    const { app, clients } = await createApp({ clock });
    clients[0].accept();
    clients[0].publishBehaviour = 'hang';
    const result = assert.rejects(app.publishOtaMode('meetstation-1', true), /errors\.publish_timeout/);
    await clock.advance(10 * 1000);
    await result;
    assert.deepEqual(clients[0].published[0], { topic: 'meetstation-1/ota_mode', payload: 'ON', opts: { qos: 1, retain: true } });
  });

  it('a publish waiting when the connection drops fails right away', async () => {
    const { app, clients } = await createApp({ clock });
    clients[0].accept();
    clients[0].publishBehaviour = 'fail-on-end';
    const result = assert.rejects(app.publishOtaMode('meetstation-1', false), /client disconnecting/);
    clients[0].drop();
    await result;
  });

  it('timers in event handlers and timers never throw', async () => {
    const { app, clients } = await createApp({ clock });
    clients[0].accept();
    app.logStatus = () => { throw new Error('boom'); };
    await clock.advance(15 * 60 * 1000);
    assert.ok(app.errors.some((l) => /Status log failed: boom/.test(l)));
    app.onMessage = () => { throw new Error('bad message'); };
    assert.doesNotThrow(() => clients[0].deliver('meetstation-1/modus', 'Normaal (5 min)'));
  });

  it('stopping the app clears its timers and closes the connection', async () => {
    const { app, clients } = await createApp({ clock });
    clients[0].accept();
    clients[0].drop();
    await app.onUninit();
    assert.equal(clock.timers.size, 0);
    assert.equal(clients[0].ended, true);
  });
});

describe('app: settings migration (1.3.4)', () => {
  let clock;
  beforeEach(() => {
    clock = fake.createClock();
    clock.install();
  });
  afterEach(() => clock.uninstall());

  it('an installation of 1.3.3 keeps connecting to the address it used', async () => {
    const settings = {
      broker: '10.0.4.99', port: 1883, username: '', password: '',
    }; // as 1.3.3 stored them
    const { homey, clients } = await createApp({ clock, settings });
    assert.equal(homey.settings.get('broker'), '10.0.4.99');
    assert.equal(homey.settings.get('settingsVersion'), 2);
    assert.equal(clients.length, 1);
    assert.equal(clients[0].options.host, '10.0.4.99');
  });

  it('an empty address of 1.3.3 becomes the built-in address it connected to', async () => {
    const { homey, clients } = await createApp({
      clock,
      settings: {
        broker: '', port: 1883, username: '', password: '',
      },
    });
    assert.equal(homey.settings.get('broker'), '10.0.4.99');
    assert.equal(clients[0].options.host, '10.0.4.99');
  });

  it('a new installation has no address and says what to do', async () => {
    const { app, homey, clients } = await createApp({ clock, settings: {} });
    assert.equal(homey.settings.get('broker'), null);
    assert.equal(clients.length, 0);
    assert.equal(app.getStatus().error, 'errors.not_configured');
    await assert.rejects(homey.drivers.getDriver('meetstation').onPairListDevices(), /errors\.not_configured/);
  });

  it('a settings change reconnects once with the new address', async () => {
    const { homey, clients } = await createApp({ clock });
    clients[0].accept();
    homey.settings.set('broker', 'mqtt://192.168.1.20');
    homey.settings.set('port', 1884);
    homey.settings.set('username', 'homey');
    await clock.advance(1500);
    assert.equal(clients.length, 2);
    assert.equal(clients[0].ended, true);
    assert.deepEqual([clients[1].options.host, clients[1].options.port, clients[1].options.username], ['192.168.1.20', 1884, 'homey']);
  });
});
