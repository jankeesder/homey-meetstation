'use strict';

/**
 * Which capabilities a station gets, in which order, and with which options.
 * The station decides: a capability exists because its topic came in (pure helpers, testable).
 */

// Fixed order on the device. Source capabilities come from a topic, the others are derived.
const ORDER = [
  'measure_temperature',
  'measure_temperature.hygrometer',
  'measure_humidity',
  'measure_temperature.dauwpunt',
  'measure_pressure',
  'measure_pressure.station',
  'measure_luminance',
  'measure_voltage',
  'measure_battery',
  'measure_voltage.paneel',
  'meetstation_laden',
  'measure_signal_strength',
  'meetstation_modus',
  'meetstation_updatemodus',
  'meetstation_voorspelling',
  'meetstation_drukverandering',
  'alarm_generic.mist',
  'alarm_generic.gladheid',
  // 1.4.0: appended at the end, so existing devices get them in order (no reordering needed)
  'measure_temperature.max_vandaag',
  'measure_temperature.min_vandaag',
  'measure_temperature.max_gisteren',
  'measure_temperature.min_gisteren',
  'meetstation_dagsoort',
  'alarm_generic.hittegolf',
  'alarm_generic.nachtvorst',
];

// Derived capability -> the source capabilities it needs (all of them). Every station listens to
// <naam>/ota_mode, so the OTA switch needs nothing (meetstation-1 doesn't send a modus).
const DERIVED = {
  'meetstation_updatemodus': [],
  'measure_battery': ['measure_voltage'],
  'meetstation_voorspelling': ['measure_pressure'],
  'meetstation_drukverandering': ['measure_pressure'],
  'alarm_generic.mist': ['measure_temperature', 'measure_humidity', 'measure_temperature.dauwpunt'],
  'alarm_generic.gladheid': ['measure_temperature', 'measure_humidity', 'measure_temperature.dauwpunt'],
  'measure_temperature.max_vandaag': ['measure_temperature'],
  'measure_temperature.min_vandaag': ['measure_temperature'],
  'measure_temperature.max_gisteren': ['measure_temperature'],
  'measure_temperature.min_gisteren': ['measure_temperature'],
  'meetstation_dagsoort': ['measure_temperature'],
  'alarm_generic.hittegolf': ['measure_temperature'],
  'alarm_generic.nachtvorst': ['measure_temperature', 'measure_temperature.dauwpunt'],
};

// The repair function never removes these: without them there is no station.
const NEVER_STALE = ['meetstation_modus'];

// Must match capabilitiesOptions in driver.compose.json (checked by a test). Pairing with an own
// capability list replaces the manifest options, so the driver passes these along.
const OPTIONS = {
  'measure_temperature': { decimals: 1 },
  'measure_temperature.hygrometer': {
    title: { en: 'Temperature hygrometer', nl: 'Temperatuur hygrometer' },
    decimals: 1,
  },
  'measure_temperature.dauwpunt': { title: { en: 'Dew point', nl: 'Dauwpunt' }, decimals: 1 },
  'measure_pressure': { title: { en: 'Pressure (sea level)', nl: 'Luchtdruk (zeeniveau)' }, decimals: 1, units: { en: 'hPa', nl: 'hPa' } },
  'measure_pressure.station': { title: { en: 'Pressure (station)', nl: 'Luchtdruk (station)' }, decimals: 1, units: { en: 'hPa', nl: 'hPa' } },
  'measure_voltage': { title: { en: 'Battery voltage', nl: 'Accuspanning' }, decimals: 2 },
  'measure_voltage.paneel': { title: { en: 'Panel voltage', nl: 'Paneelspanning' }, decimals: 2 },
  'measure_signal_strength': { title: { en: 'WiFi signal', nl: 'WiFi-signaal' }, units: { en: 'dBm' } },
  'alarm_generic.mist': {
    title: { en: 'Fog risk', nl: 'Kans op mist' },
    insightsTitleTrue: { en: 'Fog risk', nl: 'Kans op mist' },
    insightsTitleFalse: { en: 'No fog risk', nl: 'Geen kans op mist' },
  },
  'alarm_generic.gladheid': {
    title: { en: 'Frost / slippery risk', nl: 'Kans op gladheid' },
    insightsTitleTrue: { en: 'Frost risk', nl: 'Kans op gladheid' },
    insightsTitleFalse: { en: 'No frost risk', nl: 'Geen kans op gladheid' },
  },
  // Today's values climb and reset at midnight: no Insights. Yesterday's: one value per day.
  'measure_temperature.max_vandaag': { title: { en: 'Max today', nl: 'Max. vandaag' }, decimals: 1, preventInsights: true },
  'measure_temperature.min_vandaag': { title: { en: 'Min today', nl: 'Min. vandaag' }, decimals: 1, preventInsights: true },
  'measure_temperature.max_gisteren': { title: { en: 'Max yesterday', nl: 'Max. gisteren' }, decimals: 1 },
  'measure_temperature.min_gisteren': { title: { en: 'Min yesterday', nl: 'Min. gisteren' }, decimals: 1 },
  'alarm_generic.hittegolf': {
    title: { en: 'Heat wave', nl: 'Hittegolf' },
    insightsTitleTrue: { en: 'Heat wave', nl: 'Hittegolf' },
    insightsTitleFalse: { en: 'No heat wave', nl: 'Geen hittegolf' },
  },
  'alarm_generic.nachtvorst': {
    title: { en: 'Night frost risk', nl: 'Kans op nachtvorst' },
    insightsTitleTrue: { en: 'Night frost risk', nl: 'Kans op nachtvorst' },
    insightsTitleFalse: { en: 'No night frost risk', nl: 'Geen kans op nachtvorst' },
  },
};

// Titles for the repair screen.
const TITLES = {
  'measure_temperature': { en: 'Temperature', nl: 'Temperatuur' },
  'measure_humidity': { en: 'Humidity', nl: 'Luchtvochtigheid' },
  'measure_luminance': { en: 'Luminance', nl: 'Lichtsterkte' },
  'meetstation_laden': { en: 'Charging', nl: 'Laden' },
  'meetstation_modus': { en: 'Update mode', nl: 'Update modus' },
  'meetstation_updatemodus': { en: 'OTA on/off', nl: 'OTA aan/uit' },
  'measure_battery': { en: 'Battery', nl: 'Accu' },
  'meetstation_voorspelling': { en: 'Forecast', nl: 'Voorspelling' },
  'meetstation_drukverandering': { en: 'Pressure change 3 h', nl: 'Drukverandering 3 uur' },
  'meetstation_dagsoort': { en: 'Day type', nl: 'Soort dag' },
};

function title(capability, language) {
  const t = TITLES[capability] || (OPTIONS[capability] || {}).title;
  if (!t) return capability;
  return t[language] || t.en;
}

function isDerived(capability) {
  return Object.prototype.hasOwnProperty.call(DERIVED, capability);
}

function sortByOrder(capabilities) {
  const rank = (c) => (ORDER.includes(c) ? ORDER.indexOf(c) : ORDER.length);
  return [...new Set(capabilities)].sort((a, b) => rank(a) - rank(b));
}

/** All capabilities (source + derived) for a set of source capabilities, in the fixed order. */
function capabilitiesFor(sources) {
  const have = new Set([...sources].filter((c) => !isDerived(c)));
  const derived = Object.entries(DERIVED)
    .filter(([, needs]) => needs.every((n) => have.has(n)))
    .map(([cap]) => cap);
  return sortByOrder([...have, ...derived]);
}

/** Options for the given capabilities (for pairing). */
function optionsFor(capabilities) {
  const result = {};
  for (const cap of capabilities) if (OPTIONS[cap]) result[cap] = OPTIONS[cap];
  return result;
}

/**
 * Source capabilities that got no message for longer than `maxAgeMs` while the station itself was
 * still sending (measured against `lastLive`, so a station that is off for a day loses nothing).
 */
function staleCapabilities(present, seen, lastLive, maxAgeMs) {
  return present.filter((cap) => !isDerived(cap) && !NEVER_STALE.includes(cap)
    && typeof seen[cap] === 'number' && lastLive - seen[cap] > maxAgeMs);
}

/**
 * Capabilities can only be appended, so reordering = remove and add again everything from the first
 * capability that is out of place. Returns { keep, readd }: `readd` in the wanted order.
 */
function reorderPlan(current) {
  const wanted = sortByOrder(current);
  let i = 0;
  while (i < current.length && current[i] === wanted[i]) i += 1;
  return { keep: current.slice(0, i), readd: wanted.slice(i) };
}

module.exports = {
  ORDER,
  DERIVED,
  OPTIONS,
  title,
  isDerived,
  sortByOrder,
  capabilitiesFor,
  optionsFor,
  staleCapabilities,
  reorderPlan,
};
