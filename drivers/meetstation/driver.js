'use strict';

const Homey = require('homey');
const { parseTopic } = require('../../lib/meetstation');
const caps = require('../../lib/capabilities');

const WAIT_FOR_STATIONS_MS = 5000;

class MeetstationDriver extends Homey.Driver {
  async onInit() {
    this.modusChangedTrigger = this.homey.flow.getDeviceTriggerCard('modus_changed');
    this.voorspellingChangedTrigger = this.homey.flow.getDeviceTriggerCard('voorspelling_changed');
    this.pressureFallingFastTrigger = this.homey.flow.getDeviceTriggerCard('pressure_falling_fast');
    this.gladheidBegintTrigger = this.homey.flow.getDeviceTriggerCard('gladheid_begint');
    this.mistBegintTrigger = this.homey.flow.getDeviceTriggerCard('mist_begint');

    this.homey.flow.getConditionCard('voorspelling_is')
      .registerRunListener(async ({ device, letter }) => device.getForecastLetter() === letter);

    this.homey.flow.getActionCard('set_update_mode')
      .registerRunListener(async ({ device, state }) => device.setUpdateMode(state === 'on'));

    this.homey.flow.getConditionCard('update_mode_on')
      .registerRunListener(async ({ device }) => device.isUpdateModeOn());

    this.log('Meetstation driver initialized');
  }

  async onPairListDevices() {
    const { app } = this.homey;
    if (!app.isConnected() && app.getStationNames().length === 0) {
      throw new Error(this.homey.__('errors.not_connected'));
    }

    // Retained messages arrive within a second after connecting; give it a few seconds.
    const deadline = Date.now() + WAIT_FOR_STATIONS_MS;
    while (app.getStationNames().length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => this.homey.setTimeout(resolve, 250));
    }

    // Only the capabilities of the topics this station sends (known from the retained messages).
    return app.getStationNames().map((naam) => {
      const sources = app.getStationMessages(naam)
        .map(({ topic }) => parseTopic(topic))
        .filter((parsed) => parsed && parsed.capability)
        .map((parsed) => parsed.capability);
      const capabilities = caps.capabilitiesFor(sources);
      return {
        name: naam,
        data: { naam },
        capabilities,
        capabilitiesOptions: caps.optionsFor(capabilities),
      };
    });
  }

  /** "Sensoren opnieuw zoeken": see drivers/meetstation/repair/sensoren.html. */
  async onRepair(session, device) {
    session.setHandler('plan', async () => device.repairPlan());
    session.setHandler('apply', async ({ reorder }) => device.applyRepair({ reorder: Boolean(reorder) }));
  }
}

module.exports = MeetstationDriver;
