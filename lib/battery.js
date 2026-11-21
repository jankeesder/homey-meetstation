'use strict';

/**
 * Battery percentage from the voltage of one Li-ion cell (18650), measured at rest: the firmware
 * measures before WiFi transmits, so nearly unloaded. Adjust the curve here.
 */

// [voltage, percentage], ascending. Below the first point 0 %, above the last 100 %; linear in between.
// Under ±3.4 V the 3.3 V regulator can't keep up, so that is 0 %.
const BATTERY_CURVE = [
  [3.40, 0],
  [3.60, 4],
  [3.70, 12],
  [3.80, 40],
  [3.90, 63],
  [4.00, 78],
  [4.10, 90],
  [4.20, 100],
];

// The ESP32-C3 ADC varies ±0.02 V per reading (±5 % in the steep part): average the last readings.
const AVERAGE_OVER = 3;

/** Percentage (whole number, 0-100) for a voltage, or null when the voltage isn't a number. */
function voltageToPercent(voltage, curve = BATTERY_CURVE) {
  if (typeof voltage !== 'number' || !Number.isFinite(voltage)) return null;
  const [firstV, firstP] = curve[0];
  const [lastV, lastP] = curve[curve.length - 1];
  if (voltage <= firstV) return firstP;
  if (voltage >= lastV) return lastP;
  for (let i = 1; i < curve.length; i += 1) {
    const [v1, p1] = curve[i];
    if (voltage <= v1) {
      const [v0, p0] = curve[i - 1];
      const percent = p0 + ((voltage - v0) / (v1 - v0)) * (p1 - p0);
      return Math.min(100, Math.max(0, Math.round(percent)));
    }
  }
  return lastP;
}

/** Adds a reading to the list of recent readings (keeps the last AVERAGE_OVER) and returns the new list. */
function addVoltage(recent, voltage) {
  return [...recent, voltage].slice(-AVERAGE_OVER);
}

function average(values) {
  return values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : null;
}

module.exports = {
  BATTERY_CURVE,
  AVERAGE_OVER,
  voltageToPercent,
  addVoltage,
  average,
};
