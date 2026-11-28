'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  parsePort, parseBroker, brokerConfig, migrateSettings, LEGACY_BROKER,
} = require('../lib/config');

describe('broker settings (1.3.4)', () => {
  it('accepts ports 1-65535 as number or text, empty means 1883', () => {
    assert.equal(parsePort(1883), 1883);
    assert.equal(parsePort('8883'), 8883);
    assert.equal(parsePort(''), 1883);
    assert.equal(parsePort(null), 1883);
    assert.equal(parsePort(65535), 65535);
    for (const bad of [0, 65536, 99999, -1, '18 83', '1883abc', 1883.5, 'abc']) assert.equal(parsePort(bad), null, String(bad));
  });

  it('cleans up the broker address', () => {
    assert.deepEqual(parseBroker('10.0.4.99'), { host: '10.0.4.99', port: null });
    assert.deepEqual(parseBroker(' mqtt://10.0.4.99/ '), { host: '10.0.4.99', port: null });
    assert.deepEqual(parseBroker('tcp://broker.local:1884'), { host: 'broker.local', port: 1884 });
    assert.deepEqual(parseBroker('[fd00::1]:1883'), { host: 'fd00::1', port: 1883 });
    assert.deepEqual(parseBroker('fd00::1'), { host: 'fd00::1', port: null });
    assert.equal(parseBroker(''), null);
    assert.equal(parseBroker('my broker'), null);
    assert.equal(parseBroker('broker.local:99999'), null);
  });

  it('says why there is no connection to make', () => {
    assert.deepEqual(brokerConfig({ broker: '', port: 1883 }), { ok: false, reason: 'not_configured' });
    assert.deepEqual(brokerConfig({ broker: null, port: null }), { ok: false, reason: 'not_configured' });
    assert.deepEqual(brokerConfig({ broker: '10.0.4.99', port: 99999 }), { ok: false, reason: 'invalid_port' });
    assert.deepEqual(brokerConfig({ broker: 'a b', port: 1883 }), { ok: false, reason: 'invalid_broker' });
    assert.deepEqual(brokerConfig({
      broker: 'mqtt://10.0.4.99', port: '1883', username: 'homey', password: '',
    }), {
      ok: true, host: '10.0.4.99', port: 1883, username: 'homey', password: undefined,
    });
    // A port typed with the address wins over the port field.
    assert.equal(brokerConfig({ broker: '10.0.4.99:1884', port: 1883 }).port, 1884);
  });

  it('keeps the address of an installation that ran 1.3.3, also the built-in one', () => {
    // 1.3.3 stored all four settings at its first start.
    assert.deepEqual(migrateSettings({
      broker: '10.0.4.99', port: 1883, username: '', password: '', settingsVersion: null,
    }), { settingsVersion: 2 });
    assert.deepEqual(migrateSettings({
      broker: '192.168.1.5', port: 1883, username: 'u', password: 'p', settingsVersion: null,
    }), { settingsVersion: 2 });
    // Address emptied but the app ran before: 1.3.3 used the built-in address.
    assert.deepEqual(migrateSettings({
      broker: '', port: 1883, username: '', password: '', settingsVersion: null,
    }), { settingsVersion: 2, broker: LEGACY_BROKER });
  });

  it('gives a new installation no address, and runs only once', () => {
    assert.deepEqual(migrateSettings({
      broker: null, port: null, username: null, password: null, settingsVersion: null,
    }), { settingsVersion: 2 });
    // After the migration an emptied address stays empty.
    assert.deepEqual(migrateSettings({
      broker: '', port: 1883, username: '', password: '', settingsVersion: 2,
    }), {});
  });
});
