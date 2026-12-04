/* How hot is the parked car right now — an estimate, never a measurement.
 *
 * The curve is McLaren, Null & Quinn, "Heat stress from enclosed vehicles", Pediatrics
 * 116(1):e109 (2005): a dark sedan in full sun on 16 clear days, ambient 72–96 °F. Its
 * findings, read from the paper (2026-12-04):
 *   - the rise was "virtually the same for the different ambient temperatures", so the
 *     cabin is ambient + a rise that depends on minutes parked, not on how hot it is;
 *   - an average 41 °F rise at ~60 min (range 28–49 °F), the maximum reached by then;
 *   - 80% of the rise in the first 30 minutes.
 * An exponential approach, scaled so 60 min is exactly the paper's 41 °F, gets 80% of that by
 * 30 min when 1/(1 + e^(-30/tau)) = 0.8, i.e. tau = 30/ln 4 = 21.6 min. (30/ln 5, "80% of
 * the asymptote", gives 83% of the 60-min rise once scaled: not the paper's number.) Held
 * flat after 60 min because the study did not measure past it.
 *
 * The study covers CLEAR SUN only. Under cloud or at night we say so and give no number,
 * rather than invent a scaling the paper never measured.
 */

export const RISE_F = { mid: 41, lo: 28, hi: 49 };   // at 60 min, McLaren 2005
export const TAU_MIN = 30 / Math.log(4);
export const PLATEAU_MIN = 60;
// iPhone and MacBook both list a non-operating (storage) range up to 113 °F / 45 °C.
export const DEVICE_C = 45;
export const CLEAR_CLOUD = 30;   // % cloud cover at or under which we call the sky clear

const fToC = f => f * 5 / 9;   // a temperature DIFFERENCE, so no -32

/** Fraction of the 60-minute rise reached after `minutes` parked (0..1). */
export function riseFraction(minutes) {
  if (!(minutes > 0)) return 0;
  const m = Math.min(minutes, PLATEAU_MIN);
  return (1 - Math.exp(-m / TAU_MIN)) / (1 - Math.exp(-PLATEAU_MIN / TAU_MIN));
}

/** Estimated cabin temperature, °C, from outside air (°C) and minutes since parking.
 *  `wx` is { tempC, cloud (%), isDay (bool) }. Returns { sky, ... }:
 *  sky 'sun' carries mid/lo/hi; 'cloud' and 'night' carry only the outside temperature. */
export function cabinEstimate(wx, minutes) {
  const out = { tempC: wx.tempC, minutes: Math.max(0, Math.round(minutes)) };
  if (!wx.isDay) return { ...out, sky: 'night' };
  if (!(wx.cloud <= CLEAR_CLOUD)) return { ...out, sky: 'cloud', cloud: wx.cloud };
  const f = riseFraction(minutes);
  return { ...out, sky: 'sun',
    mid: wx.tempC + fToC(RISE_F.mid) * f,
    lo:  wx.tempC + fToC(RISE_F.lo) * f,
    hi:  wx.tempC + fToC(RISE_F.hi) * f };
}

const both = c => `${Math.round(c)} °C / ${Math.round(c * 9 / 5 + 32)} °F`;

/** One line for the page. */
export function heatLine(est) {
  const outside = `outside ${both(est.tempC)}`;
  if (est.sky === 'night') return `Cabin ≈ outside air at night (${outside}) — no sun to heat it.`;
  if (est.sky === 'cloud')
    return `Cloudy now (${Math.round(est.cloud)}% cover, ${outside}). The heating study measured clear days only, so no estimate — less than on a sunny day.`;
  const warn = est.hi >= DEVICE_C
    ? (est.mid >= DEVICE_C ? ' Past a phone or laptop’s 45 °C storage limit.'
                           : ' Could pass a phone or laptop’s 45 °C storage limit.')
    : '';
  return `If it’s in the sun, the cabin is ~${both(est.mid)} (${Math.round(est.lo)}–${Math.round(est.hi)} °C), ${outside}.${warn} Never leave a person or pet.`;
}

/** Coordinates as sent: rounded to 0.1° (~11 km), about what an IP address already gives
 *  away, so the parked spot itself never leaves the phone. */
export function coarse(p) {
  const r = x => Math.round(x * 10) / 10;
  return { lat: r(p.lat), lon: r(p.lon) };
}

export function weatherURL(p) {
  const c = coarse(p);
  return `https://api.open-meteo.com/v1/forecast?latitude=${c.lat.toFixed(1)}&longitude=${c.lon.toFixed(1)}`
    + '&current=temperature_2m,cloud_cover,is_day&timezone=auto';
}

/** Open-Meteo's `current` block -> wx, or null when a field is missing. */
export function parseWeather(j) {
  const c = j && j.current;
  if (!c || typeof c.temperature_2m !== 'number' || typeof c.cloud_cover !== 'number'
      || (c.is_day !== 0 && c.is_day !== 1)) return null;
  return { tempC: c.temperature_2m, cloud: c.cloud_cover, isDay: c.is_day === 1 };
}
