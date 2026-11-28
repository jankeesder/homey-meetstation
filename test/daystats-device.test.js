'use strict';

const fake = require('./helpers/fake-homey');

const {
  describe, it, afterEach,
} = require('node:test');
const assert = require('node:assert/strict');
const { createApp, addDevice } = require('./helpers/station');

const NAAM = 'meetstation-1';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const AMSTERDAM = { latitude: 52.37, longitude: 4.9 };

/** ms of a local (Europe/Amsterdam, winter time = UTC+1) time on 28 or 29 November 2026. */
const winter = (day, h, m = 0) => Date.UTC(2026, 10, day, h - 1, m);
/** Same in summer time (UTC+2) in July 2026. */
const summer = (day, h, m = 0) => Date.UTC(2026, 6, day, h - 2, m);

describe('device: dagstatistiek (1.4.0)', () => {
  let clock;
  afterEach(() => clock.uninstall());

  function start(at) {
    clock = fake.createClock(at);
    clock.install();
  }

  /** Every 5 minutes a live temperature (and dew point) until `until`; values from `temp(ms)`. */
  async function measure(ctx, until, temp, dew = () => 5) {
    while (clock.now < until) {
      ctx.client.deliver(`${NAAM}/sensor/temperatuur/state`, String(temp(clock.now)));
      ctx.client.deliver(`${NAAM}/sensor/dauwpunt/state`, String(dew(clock.now)));
      await clock.advance(5 * MIN);
    }
  }

  async function station(store = {}, location = null) {
    const ctx = await createApp({ clock, location });
    ctx.client.accept();
    const device = await addDevice(ctx, { store });
    return { ctx, device };
  }

  it('twee etmalen: min/max vandaag, om middernacht één keer "Dag afgesloten" en gisteren gevuld', async () => {
    start(winter(28, 0));
    const { ctx, device } = await station();
    // Coldest at 06:00 (-1.2), warmest at 14:00 (12.4) on the 28th.
    const temp = (ms) => {
      const h = (ms - winter(28, 0)) / HOUR % 24;
      if (h >= 6 && h < 6 + 5 / 60) return -1.2;
      if (h >= 14 && h < 14 + 5 / 60) return 12.4;
      return 5;
    };
    await measure(ctx, winter(28, 15), temp);
    assert.equal(device.getCapabilityValue('measure_temperature.min_vandaag'), -1.2);
    assert.equal(device.getCapabilityValue('measure_temperature.max_vandaag'), 12.4);
    assert.equal(device.getCapabilityValue('meetstation_dagsoort'), 'daytype.vorstdag');
    assert.equal(device.getCapabilityValue('measure_temperature.max_gisteren'), null);

    await measure(ctx, winter(29, 0, 30), temp);
    const closed = ctx.homey.cards.dag_afgesloten.triggered;
    assert.equal(closed.length, 1);
    assert.deepEqual(closed[0].tokens, {
      max: 12.4, max_tijd: '14:00', min: -1.2, min_tijd: '06:00', dagsoort: 'daytype.vorstdag', volledig: true,
    });
    assert.equal(device.getCapabilityValue('measure_temperature.max_gisteren'), 12.4);
    assert.equal(device.getCapabilityValue('measure_temperature.min_gisteren'), -1.2);
    // The new day only has 00:00-00:30 so far.
    assert.equal(device.getCapabilityValue('measure_temperature.min_vandaag'), 5);
    assert.equal(device.getCapabilityValue('meetstation_dagsoort'), 'daytype.gewoon');

    await measure(ctx, winter(30, 0, 30), () => 7);
    assert.equal(ctx.homey.cards.dag_afgesloten.triggered.length, 2);
    assert.equal(device.getCapabilityValue('measure_temperature.max_gisteren'), 7);
    assert.ok(device.logs.some((l) => /Day 2026-11-28 closed: min -1.2 at 06:00, max 12.4 at 14:00/.test(l)));
  });

  it('station stil rond middernacht: de dag sluit toch om 00:00 (onvolledig als er > 3 uur ontbreekt)', async () => {
    start(winter(28, 0, 1));
    const { ctx, device } = await station();
    await measure(ctx, winter(28, 20), () => 3);
    await clock.advance(winter(29, 0, 1) - clock.now);
    const closed = ctx.homey.cards.dag_afgesloten.triggered;
    assert.equal(closed.length, 1);
    assert.equal(closed[0].tokens.volledig, false);
    assert.equal(device.getCapabilityValue('measure_temperature.max_vandaag'), null);
    assert.equal(device.getCapabilityValue('meetstation_dagsoort'), null);
  });

  it('herstart midden op de dag: minimum en maximum lopen door, de dag sluit één keer', async () => {
    start(winter(28, 0, 1));
    const first = await station();
    await measure(first.ctx, winter(28, 12), (ms) => (ms < winter(28, 7) ? -2 : 8));
    await first.device.onUninit();
    await first.ctx.app.onUninit();
    const store = first.device._store;

    const second = await station(store);
    assert.equal(second.device.getCapabilityValue('measure_temperature.min_vandaag'), -2);
    assert.equal(second.device.getCapabilityValue('measure_temperature.max_vandaag'), 8);
    await measure(second.ctx, winter(29, 0, 10), () => 6);
    const closed = second.ctx.homey.cards.dag_afgesloten.triggered;
    assert.equal(closed.length, 1);
    assert.equal(closed[0].tokens.min, -2);
    assert.equal(closed[0].tokens.volledig, true);
  });

  it('app was een dag uit: de oude dag sluit bij de start, "gisteren" blijft leeg', async () => {
    start(winter(28, 0, 1));
    const first = await station();
    await measure(first.ctx, winter(28, 10), () => 4);
    await first.device.onUninit();
    await first.ctx.app.onUninit();
    await clock.advance(winter(30, 9) - clock.now);

    const second = await station(first.device._store);
    assert.equal(second.ctx.homey.cards.dag_afgesloten.triggered.length, 0); // not yesterday
    assert.equal(second.device.getCapabilityValue('measure_temperature.max_gisteren'), null);
    assert.equal(second.device.getStoreValue('dayStats').days[0].date, '2026-11-28');
  });

  it('"Soort dag is veranderd" tijdens de dag, niet bij de eerste meting van de dag', async () => {
    start(summer(2, 0, 1));
    const { ctx, device } = await station();
    // 15 °C at night, 21 at 11:00, 26 from 15:00.
    await measure(ctx, summer(3, 0, 10), (ms) => (ms >= summer(3, 0) ? 15 : ms >= summer(2, 15) ? 26 : ms >= summer(2, 11) ? 21 : 15));
    const changes = ctx.homey.cards.dagsoort_changed.triggered.map((t) => t.tokens.dagsoort);
    assert.deepEqual(changes, ['daytype.warm', 'daytype.zomers']);
    assert.equal(ctx.homey.cards.dag_afgesloten.triggered[0].tokens.dagsoort, 'daytype.zomers');
    // condition card
    const condition = ctx.homey.cards.dagsoort_is.runListener;
    assert.equal(await condition({ device, soort: 'zomers' }), false); // the new day: 15 °C so far
    assert.equal(await condition({ device, soort: 'warm' }), false);
  });

  it('hittegolf: begint om middernacht na de 5e warme dag, eindigt na de eerste koelere dag', async () => {
    start(summer(5, 0, 1));
    const days = [26, 31, 30.5, 27].map((max, i) => ({
      date: `2026-07-0${i + 1}`, min: 17, max, minAt: 0, maxAt: 0, missingMs: 0, complete: true,
    }));
    const { ctx, device } = await station({ dayStats: { today: null, days, heatwave: false } });
    assert.equal(device.getCapabilityValue('alarm_generic.hittegolf'), false);

    await measure(ctx, summer(6, 0, 10), (ms) => (ms >= summer(5, 13) && ms < summer(5, 16) ? 30 : 20));
    assert.equal(device.getCapabilityValue('alarm_generic.hittegolf'), true);
    assert.equal(ctx.homey.cards.hittegolf_begint.triggered.length, 1);
    assert.equal(await ctx.homey.cards.hittegolf_actief.runListener({ device }), true);

    await measure(ctx, summer(7, 0, 10), () => 22);
    assert.equal(device.getCapabilityValue('alarm_generic.hittegolf'), false);
    assert.equal(ctx.homey.cards.hittegolf_eindigt.triggered.length, 1);
    assert.equal(ctx.homey.cards.hittegolf_begint.triggered.length, 1);
  });

  it('beschadigde opslag (1.4.1): de dag van gisteren sluit, vandaag telt, geen fouten', async () => {
    start(winter(28, 9));
    const yesterday = {
      date: '2026-11-27', min: 1, minAt: winter(27, 6), max: 5, maxAt: winter(27, 14), last: winter(27, 23, 55), missingMs: 0, typeKey: 'gewoon',
    };
    // 1.4.0 failed on this at every temperature and every 30 s, for good.
    const { ctx, device } = await station({ dayStats: { today: yesterday, days: null, heatwave: 'ja' } });
    await measure(ctx, winter(28, 10), () => 3);
    assert.deepEqual(device.errors, []);
    assert.equal(ctx.homey.cards.dag_afgesloten.triggered.length, 1);
    assert.equal(device.getCapabilityValue('measure_temperature.max_gisteren'), 5);
    assert.equal(device.getCapabilityValue('measure_temperature.min_vandaag'), 3);
    assert.equal(device.getCapabilityValue('alarm_generic.hittegolf'), false);
  });

  it('een fout in de dagstatistiek slaat mist en gladheid niet over (1.4.1)', async () => {
    start(winter(28, 12));
    const { ctx, device } = await station();
    device.day.add = () => { throw new Error('kapot'); };
    ctx.client.deliver(`${NAAM}/sensor/dauwpunt/state`, '0.4');
    ctx.client.deliver(`${NAAM}/sensor/luchtvochtigheid/state`, '95');
    ctx.client.deliver(`${NAAM}/sensor/temperatuur/state`, '5');
    await clock.advance(1000);
    assert.equal(device.getCapabilityValue('alarm_generic.gladheid'), false);
    ctx.client.deliver(`${NAAM}/sensor/temperatuur/state`, '0.8'); // only the temperature changes
    await clock.advance(1000);
    assert.equal(device.getCapabilityValue('alarm_generic.gladheid'), true);
    assert.ok(device.errors.some((line) => /Day statistics failed: kapot/.test(line)));
  });

  describe('nachtvorst', () => {
    it('gaat na zonsondergang aan (Flow één keer), blijft aan tot 2 uur na zonsopkomst', async () => {
      start(winter(28, 14));
      const { ctx, device } = await station({}, AMSTERDAM);
      // Clear and cold: 4 °C, dew point 0.3 °C the whole time.
      await measure(ctx, winter(28, 16, 25), () => 4, () => 0.3);
      assert.equal(device.getCapabilityValue('alarm_generic.nachtvorst'), false); // still day (sunset 16:33)
      await measure(ctx, winter(28, 17), () => 4, () => 0.3);
      assert.equal(device.getCapabilityValue('alarm_generic.nachtvorst'), true);
      const fired = ctx.homey.cards.nachtvorst_begint.triggered;
      assert.equal(fired.length, 1);
      assert.deepEqual(fired[0].tokens, { temperatuur: 4, dauwpunt: 0.3 });

      await measure(ctx, winter(29, 10, 0), () => 4, () => 0.3);
      assert.equal(device.getCapabilityValue('alarm_generic.nachtvorst'), true); // sunrise 08:25 + 2 h
      await measure(ctx, winter(29, 10, 40), () => 4, () => 0.3);
      assert.equal(device.getCapabilityValue('alarm_generic.nachtvorst'), false);
      assert.equal(ctx.homey.cards.nachtvorst_begint.triggered.length, 1);
      assert.ok(device.logs.some((l) => /Night frost risk on: night, temperature 4, dew point 0.3/.test(l)));
    });

    it('vochtige lucht komt binnen (dauwpunt > 2 °C): weer uit', async () => {
      start(winter(28, 20));
      const { ctx, device } = await station({}, AMSTERDAM);
      await measure(ctx, winter(28, 21), () => 3, () => 0.5);
      assert.equal(device.getCapabilityValue('alarm_generic.nachtvorst'), true);
      await measure(ctx, winter(28, 22), () => 3, () => 1.8);
      assert.equal(device.getCapabilityValue('alarm_generic.nachtvorst'), true);
      await measure(ctx, winter(28, 23), () => 4, () => 2.4);
      assert.equal(device.getCapabilityValue('alarm_generic.nachtvorst'), false);
    });

    it('zonder locatie: vaste uren (18:00-08:00)', async () => {
      start(winter(28, 17));
      const { ctx, device } = await station();
      await measure(ctx, winter(28, 17, 55), () => 4, () => 0.3);
      assert.equal(device.getCapabilityValue('alarm_generic.nachtvorst'), false);
      await measure(ctx, winter(28, 18, 10), () => 4, () => 0.3);
      assert.equal(device.getCapabilityValue('alarm_generic.nachtvorst'), true);
    });

    it('stil station: gaat niet aan op oude waarden', async () => {
      start(winter(28, 15));
      const { ctx, device } = await station({}, AMSTERDAM);
      await measure(ctx, winter(28, 15, 30), () => 4, () => 0.3);
      await clock.advance(winter(28, 18) - clock.now); // silent past sunset
      assert.equal(device.getAvailable(), false);
      assert.equal(device.getCapabilityValue('alarm_generic.nachtvorst'), false);
      assert.equal(ctx.homey.cards.nachtvorst_begint.triggered.length, 0);
    });
  });
});

