/* Synthetic-trace tests for the parking detector.
 * Run: node test.mjs
 *
 * Each trace is a scripted walk/drive. The point is the negative cases: a detector
 * that fires on a red light is worse than useless, because you would trust it.
 */
import { ParkingDetector, haversine, bearing, headingFrom, turnTo, walkLink, sampleBestFix, guideWatch, screenKeeper, placeLabel, nearby, fixTime, shareSpot, DEFAULTS } from './detector.js';
import { LANDMARKS } from './landmarks.js';
import { zoneAt, zoneLine, ruleNow, stanfordClock, RULES, SHARED, hoursFree, freeLots, freeNext, holidayNote, HOLIDAYS, moveBy, moveByICS, stayLimit, STAY_H, TOW_H, LOT_RULES, NAMED_AT, lotName } from './zone.js';
import { MARKERS, LOTS } from './zones.js';
import { riseFraction, cabinEstimate, heatLine, coarse, weatherURL, parseWeather, RISE_F, DEVICE_C, CLEAR_CLOUD } from './heat.js';

const ORIGIN = { lat: 37.4275, lon: -122.1697 };   // Stanford-ish
let T0 = 1_700_000_000_000;

/** Move `metres` along `bearingDeg` from a point. */
function offset(p, metres, bearingDeg) {
  const R = 6_371_000, br = (bearingDeg * Math.PI) / 180;
  const lat = (p.lat * Math.PI) / 180, lon = (p.lon * Math.PI) / 180;
  const l2 = Math.asin(Math.sin(lat) * Math.cos(metres / R) +
    Math.cos(lat) * Math.sin(metres / R) * Math.cos(br));
  const o2 = lon + Math.atan2(Math.sin(br) * Math.sin(metres / R) * Math.cos(lat),
    Math.cos(metres / R) - Math.sin(lat) * Math.sin(l2));
  return { lat: (l2 * 180) / Math.PI, lon: (o2 * 180) / Math.PI };
}

/** Build fixes: a sequence of legs {speed (m/s), seconds, bearing?, jitter?}. */
function trace(legs, { hz = 1, accuracy = 10, reportSpeed = true } = {}) {
  let pos = { ...ORIGIN }, t = T0, out = [];
  for (const leg of legs) {
    const steps = Math.round(leg.seconds * hz);
    for (let i = 0; i < steps; i++) {
      const dt = 1 / hz;
      pos = leg.speed > 0 ? offset(pos, leg.speed * dt, leg.bearing ?? 90) : pos;
      t += dt * 1000;
      const p = { lat: pos.lat, lon: pos.lon, t, accuracy };
      if (leg.jitter) {                       // simulate a bad fix
        const j = offset(p, leg.jitter, (i * 73) % 360);
        p.lat = j.lat; p.lon = j.lon; p.accuracy = leg.jitterAccuracy ?? accuracy;
      }
      if (reportSpeed) p.speed = leg.speed;
      out.push(p);
    }
  }
  return out;
}

function run(fixes, opts = {}) {
  const events = [];
  const d = new ParkingDetector(opts, e => events.push(e));
  for (const f of fixes) d.push(f);
  return { d, events, parks: events.filter(e => e.type === 'park') };
}

let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? '  — ' + detail : ''}`); }
}

console.log('\n1. drive 5 min, stop, walk away 100 m  -> should detect a car park');
{
  const f = trace([
    { speed: 13, seconds: 300, bearing: 90 },   // ~47 km/h
    { speed: 0,  seconds: 30 },                 // park, gather things
    { speed: 1.4, seconds: 120, bearing: 0 },   // walk off at ~5 km/h
  ]);
  const { parks, d } = run(f);
  check('exactly one park detected', parks.length === 1, `got ${parks.length}`);
  check('mode is car', parks[0]?.at.mode === 'car', parks[0]?.at.mode);
  const err = parks[0] ? haversine(parks[0].at, f[299]) : Infinity;
  check('park location within 30 m of the real stop', err < 30, `${err.toFixed(1)} m`);
  check('guidance reports a sane distance',
    (d.guidance(f[f.length - 1])?.distanceM ?? 0) > 80);
}

console.log('\n2. red light: drive, stop 45 s, drive on  -> must NOT detect');
{
  const { parks } = run(trace([
    { speed: 13, seconds: 240, bearing: 90 },
    { speed: 0,  seconds: 45 },
    { speed: 13, seconds: 240, bearing: 90 },
  ]));
  check('no park detected', parks.length === 0, `got ${parks.length}`);
}

console.log('\n3. stopped 20 min but never left the vehicle  -> must NOT detect');
{
  const { parks, events } = run(trace([
    { speed: 13, seconds: 300, bearing: 90 },
    { speed: 0,  seconds: 1200 },              // waiting in the car
  ]));
  check('no park detected (no displacement)', parks.length === 0, `got ${parks.length}`);
  check('a candidate stays pending while fixes keep arriving',
    events.some(e => e.type === 'candidate') && !events.some(e => e.type === 'cancel'));
}

console.log('\n3b. sat in the car 20 min, THEN walked away  -> should detect');
{
  const f = trace([
    { speed: 13, seconds: 300, bearing: 90 },
    { speed: 0,  seconds: 1200 },              // long phone call
    { speed: 1.4, seconds: 120, bearing: 0 },  // finally walk off
  ]);
  const { parks } = run(f);
  check('park detected after a long sit', parks.length === 1, `got ${parks.length}`);
  const err = parks[0] ? haversine(parks[0].at, f[299]) : Infinity;
  check('still pinned to the stop point', err < 30, `${err.toFixed(1)} m`);
}

console.log('\n3c. stop, then a 20 min hole in the fixes, then walking far away -> must NOT detect');
{
  const f = trace([
    { speed: 13, seconds: 300, bearing: 90 },
    { speed: 0,  seconds: 30 },
  ]);
  const last = f[f.length - 1];
  // app backgrounded: next fix arrives 20 minutes later, 300 m away on foot
  const far = offset(last, 300, 45);
  f.push({ lat: far.lat, lon: far.lon, t: last.t + 20 * 60_000, accuracy: 10, speed: 1.4 });
  f.push({ lat: far.lat, lon: far.lon, t: last.t + 20 * 60_000 + 60_000, accuracy: 10, speed: 1.4 });
  const { parks, events } = run(f);
  check('no park detected across the data hole', parks.length === 0, `got ${parks.length}`);
  check('cancelled with a gap reason',
    events.some(e => e.type === 'cancel' && /gap of/.test(e.reason)));
}

console.log('\n4. stop-and-go traffic jam  -> must NOT detect');
{
  const legs = [];
  for (let i = 0; i < 12; i++) {
    legs.push({ speed: 8, seconds: 20, bearing: 90 }, { speed: 0, seconds: 40 });
  }
  const { parks } = run(trace(legs));
  check('no park detected', parks.length === 0, `got ${parks.length}`);
}

console.log('\n5. bike ride then lock up  -> detect, mode bike');
{
  const f = trace([
    { speed: 4.5, seconds: 400, bearing: 45 },  // ~16 km/h, cycling band
    { speed: 0,   seconds: 40 },
    { speed: 1.3, seconds: 120, bearing: 200 },
  ]);
  const { parks } = run(f);
  check('one park detected', parks.length === 1, `got ${parks.length}`);
  check('mode is bike', parks[0]?.at.mode === 'bike', parks[0]?.at.mode);
}

console.log('\n6. walking only, never vehicular  -> must NOT detect');
{
  const { parks } = run(trace([{ speed: 1.4, seconds: 900, bearing: 90 }]));
  check('no park detected', parks.length === 0, `got ${parks.length}`);
}

console.log('\n7. GPS noise: low-accuracy spikes during the drive  -> still detects');
{
  const f = trace([
    { speed: 13, seconds: 150, bearing: 90 },
    { speed: 13, seconds: 30, bearing: 90, jitter: 120, jitterAccuracy: 300 }, // junk fixes
    { speed: 13, seconds: 120, bearing: 90 },
    { speed: 0,  seconds: 30 },
    { speed: 1.4, seconds: 120, bearing: 0 },
  ]);
  const { parks, d } = run(f);
  check('one park detected despite noise', parks.length === 1, `got ${parks.length}`);
  check('bad fixes were rejected', d.rejected >= 25, `rejected ${d.rejected}`);
}

console.log('\n8. device reports no speed field  -> derived from positions');
{
  const f = trace([
    { speed: 13, seconds: 300, bearing: 90 },
    { speed: 0,  seconds: 30 },
    { speed: 1.4, seconds: 120, bearing: 0 },
  ], { reportSpeed: false });
  const { parks } = run(f);
  check('one park detected from derived speed', parks.length === 1, `got ${parks.length}`);
}

console.log('\n9. two trips in one session  -> both detected, latest kept');
{
  const f = trace([
    { speed: 13, seconds: 300, bearing: 90 },
    { speed: 0, seconds: 30 }, { speed: 1.4, seconds: 120, bearing: 0 },
    { speed: 1.4, seconds: 60, bearing: 180 },
    { speed: 13, seconds: 300, bearing: 270 },
    { speed: 0, seconds: 30 }, { speed: 1.4, seconds: 120, bearing: 0 },
  ]);
  const { parks } = run(f);
  check('two parks detected', parks.length === 2, `got ${parks.length}`);
  check('the two are in different places',
    parks.length === 2 && haversine(parks[0].at, parks[1].at) > 100);
}

console.log('\n10. walking only, with brief speed spikes minutes apart  -> no park');
{
  // Found on real GPS (projects/park-eval, GeoLife): a bout of vehicular speed too
  // short to count used to leave movingSinceMs set, so a second short bout minutes
  // later measured "moving" from the FIRST one and passed the 25 s test. Two
  // 10-second blips, five minutes apart, on an ordinary walk.
  const walk = s => ({ speed: 1.3, seconds: s, bearing: 0 });
  const blip = { speed: 8, seconds: 10, bearing: 0 };
  const { parks } = run(trace([walk(120), blip, walk(300), blip, walk(200)]));
  check('no park from summed blips', parks.length === 0, `got ${parks.length}`);
}

// Cases found by bin/mutate (projects/mutation-audit): the trace tests above never
// exercise the input guards, the geometry the guidance arrow uses, or bad device speed.
console.log('\n11. input guards, geometry and device speed (bin/mutate survivors)');
{
  const d = new ParkingDetector();
  const ok = { ...ORIGIN, t: T0, accuracy: 10 };
  d.push(ok);
  d.push({ ...ORIGIN, t: T0 });                       // same timestamp
  d.push({ ...ORIGIN, t: T0 - 1000 });                // earlier
  check('out-of-order and duplicate-time fixes ignored', d.fixes.length === 1, String(d.fixes.length));
  d.push({ lat: NaN, lon: ORIGIN.lon, t: T0 + 1000 });
  d.push({ lat: ORIGIN.lat, lon: undefined, t: T0 + 2000 });
  d.push({ lat: ORIGIN.lat, lon: ORIGIN.lon, t: NaN });
  check('fixes with a non-finite lat, lon or t ignored', d.fixes.length === 1, String(d.fixes.length));
  d.push({ ...ORIGIN, t: T0 + 3000, accuracy: DEFAULTS.accuracyLimitM + 1 });
  check('accuracy worse than the limit rejected and counted', d.fixes.length === 1 && d.rejected === 1);
  d.push({ ...ORIGIN, t: T0 + 4000, accuracy: DEFAULTS.accuracyLimitM });
  check('accuracy exactly at the limit kept', d.fixes.length === 2, String(d.fixes.length));

  const s = new ParkingDetector();
  const a = { ...ORIGIN, t: T0 }, b = { ...offset(ORIGIN, 10, 90), t: T0 + 1000 };
  check('negative device speed falls back to derived (~10 m/s)',
    Math.abs(s._speedFor({ ...b, speed: -1 }, a) - 10) < 0.5, String(s._speedFor({ ...b, speed: -1 }, a)));
  check('device speed 0 is trusted, not derived', s._speedFor({ ...b, speed: 0 }, a) === 0);
  const far = { ...offset(ORIGIN, 61, 90), t: T0 + 1000 };
  check('an implied jump over 60 m/s reads as 0, not teleportation', s._speedFor(far, a) === 0);
  check('a jump just under 60 m/s is kept',
    s._speedFor({ ...offset(ORIGIN, 59, 90), t: T0 + 1000 }, a) > 58);

  const many = new ParkingDetector();
  for (let i = 0; i < 700; i++) many.push({ ...ORIGIN, t: T0 + i * 1000 });
  check('fix buffer capped at 600', many.fixes.length === 600 && many.speeds.length === 600);

  const ev = [];
  const st = new ParkingDetector({}, e => ev.push(e));
  for (let i = 0; i < 10; i++) st.push({ ...ORIGIN, t: T0 + i * 1000, speed: 0 });
  check('a state event fires on change only, not every fix',
    ev.filter(e => e.type === 'state').length === 1, String(ev.filter(e => e.type === 'state').length));

  for (const [deg, name] of [[0, 'north'], [90, 'east'], [180, 'south'], [270, 'west']]) {
    const to = offset(ORIGIN, 200, deg);
    const got = bearing(ORIGIN, to);
    check(`bearing due ${name} is ${deg}`, Math.abs(((got - deg + 540) % 360) - 180) < 0.5, got.toFixed(2));
    check(`haversine 200 m ${name}`, Math.abs(haversine(ORIGIN, to) - 200) < 0.5,
      haversine(ORIGIN, to).toFixed(2));
  }
  check('no guidance before a park', new ParkingDetector().guidance(ORIGIN) === null);
  const { d: parked } = run(trace([{ speed: 13, seconds: 300 }, { speed: 0, seconds: 30 },
                                   { speed: 1.4, seconds: 120, bearing: 0 }]));
  check('no guidance without a position', parked.parked && parked.guidance(null) === null);
  const g = parked.guidance(offset(parked.parked, 150, 0));
  check('guidance points back south, ~150 m', g && Math.abs(g.distanceM - 150) <= 1 && Math.abs(g.bearingDeg - 180) <= 1,
    g && `${g.distanceM} m @ ${g.bearingDeg}`);
  // guidance ROUNDS both numbers, and the +-1 tolerance above cannot tell round from floor.
  // 150.7 m on a bearing of 0.6 deg comes back 150.70000 m at 180.60001 deg: both halves move
  // if either Math.round becomes Math.floor, and a 150 m walk shown as 150 is not the point --
  // the arrow being a degree out is.
  const gx = parked.guidance(offset(parked.parked, 150.7, 0.6));
  check('guidance rounds, it does not truncate: 150.70 m at 180.60 deg is 151 m @ 181',
    gx.distanceM === 151 && gx.bearingDeg === 181, `${gx.distanceM} m @ ${gx.bearingDeg}`);
}

// Heading from device orientation. iOS Safari (the platform this is installed on) only ever
// sends webkitCompassHeading on plain deviceorientation; reading absolute/alpha alone left
// the arrow north-up on every iPhone.
{
  check('iOS webkitCompassHeading is used as-is', headingFrom({ webkitCompassHeading: 123.5, alpha: 10, absolute: false }) === 123.5);
  check('iOS heading wins over a relative alpha', headingFrom({ webkitCompassHeading: 0, alpha: 270 }) === 0);
  check('iOS uncalibrated (-1) is no heading', headingFrom({ webkitCompassHeading: -1, alpha: 40 }) === null);
  check('iOS NaN heading is no heading', headingFrom({ webkitCompassHeading: NaN }) === null);
  check('absolute alpha 90 (phone faces west) is heading 270', headingFrom({ absolute: true, alpha: 90 }) === 270);
  check('absolute alpha 0 is north, not 360', headingFrom({ absolute: true, alpha: 0 }) === 0);
  check('relative alpha is not a heading', headingFrom({ absolute: false, alpha: 90 }) === null);
  check('null alpha is not a heading', headingFrom({ absolute: true, alpha: null }) === null);
  check('no event, no heading', headingFrom(undefined) === null);
}

// The needle is set to rotate(b - heading). Crossing north moves that by ~360, and
// the CSS transition spins the long way round unless the angle stays unwrapped.
{
  const close = (x, y) => Math.abs(x - y) < 1e-9;
  check('first paint takes the target as-is', turnTo(null, 37) === 37);
  check('359 -> 1 turns +2, not -358', close(turnTo(359, 1), 361));
  check('1 -> 359 turns -2, not +358', close(turnTo(1, 359), -1));
  check('a small step is unchanged', close(turnTo(90, 100), 100));
  check('target 720 away is no turn', close(turnTo(45, 765), 45));
  check('exactly opposite picks one way, not a spin', Math.abs(turnTo(0, 180) - 0) <= 180);
  // Same visible direction as the naive angle, every step <= 180, over a noisy full turn.
  let prev = null, worst = 0, aligned = true, seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 2000; i++) {
    const h = ((i * 0.9 + (rnd() - 0.5) * 8) % 360 + 360) % 360, raw = 200 - h;
    const a = turnTo(prev, raw);
    if (prev != null) worst = Math.max(worst, Math.abs(a - prev));
    if (!close(((a - raw) % 360 + 360) % 360 % 360, 0) && !close(((a - raw) % 360 + 360) % 360, 360)) aligned = false;
    prev = a;
  }
  check('noisy 5-turn trace never steps more than 180', worst <= 180, `worst ${worst.toFixed(1)}`);
  check('unwrapped angle always points where the naive one does', aligned);
}

// The maps link is for walking back, so it must be a route on foot, not a pin.
{
  const spot = { lat: 37.4275, lon: -122.1697 };
  const g = new URL(walkLink(spot, false)), a = new URL(walkLink(spot, true));
  check('google link is the directions action', g.origin + g.pathname === 'https://www.google.com/maps/dir/' && g.searchParams.get('api') === '1');
  check('google link walks', g.searchParams.get('travelmode') === 'walking');
  check('google destination is the spot', g.searchParams.get('destination') === '37.427500,-122.169700');
  check('apple link is the directions action', a.origin + a.pathname === 'https://maps.apple.com/directions');
  check('apple link walks', a.searchParams.get('mode') === 'walking');
  check('apple destination is the spot', a.searchParams.get('destination') === '37.427500,-122.169700');
  check('no origin is sent, the phone supplies it', !g.searchParams.has('origin') && !a.searchParams.has('source'));
  check('southern/western signs survive', new URL(walkLink({ lat: -33.8, lon: -70.1 }, false)).searchParams.get('destination') === '-33.800000,-70.100000');
}

// Share spot: goes to someone else's phone, so a universal pin, and the note rides along.
{
  const s = shareSpot({ lat: 37.4275, lon: -122.1697, mode: 'car', note: 'Level 3, row C' }, '50 m E of Main Quad');
  const u = new URL(s.url);
  check('share link is the universal search pin', u.origin + u.pathname === 'https://www.google.com/maps/search/' && u.searchParams.get('api') === '1');
  check('share pin is the spot', u.searchParams.get('query') === '37.427500,-122.169700');
  check('share text names the place and the note', s.text === 'My car is parked here: 50 m E of Main Quad · Level 3, row C', s.text);
  check('share plain text carries text then link', s.plain === s.text + '\n' + s.url);
  check('share says bike for a bike', shareSpot({ lat: 1, lon: 2, mode: 'bike' }, 'at Y2E2').text === 'My bike is parked here: at Y2E2');
  check('share off campus without a note still reads', shareSpot({ lat: -33.8, lon: -70.1, mode: 'car' }, null).text === 'My car is parked here.');
  check('share note alone when no landmark', shareSpot({ lat: 1, lon: 2, note: 'P2' }, null).text === 'My car is parked here: P2');
  check('share keeps southern/western signs', new URL(shareSpot({ lat: -33.8, lon: -70.1 }, null).url).searchParams.get('query') === '-33.800000,-70.100000');
}

// Manual mark: keep the best fix over a short window, not the first coarse one.
{
  // A fake clock and a fake navigator.geolocation that the test drives by hand.
  function rig() {
    let now = 0, seq = 0; const timers = new Map();
    const setT = (f, ms) => { const id = ++seq; timers.set(id, { at: now + ms, f }); return id; };
    const clearT = id => timers.delete(id);
    const advance = ms => {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]); now = due[1].at; due[1].f();
      }
      now = end;
    };
    const geo = { watches: 0, cleared: 0, opts: null, ok: null, bad: null,
      watchPosition(ok, bad, opts) { this.watches++; this.ok = ok; this.bad = bad; this.opts = opts; return 7; },
      clearWatch(id) { if (id === 7) this.cleared++; } };
    const fix = accuracy => geo.ok({ coords: { latitude: 37.4, longitude: -122.1, accuracy }, timestamp: now });
    const out = { got: null, err: null };
    const run = o => sampleBestFix(geo, p => { out.got = p; }, e => { out.err = e; }, { setT, clearT, ...o });
    return { geo, fix, advance, out, run, setT, clearT, pending: () => timers.size };
  }

  let r = rig(); r.run();
  r.fix(65); r.advance(1000); r.fix(30); r.advance(1000); r.fix(40);
  check('mark waits out the window instead of taking the first fix', r.out.got === null);
  r.advance(3000);
  check('mark keeps the most accurate fix in the window', r.out.got?.coords.accuracy === 30, `${r.out.got?.coords.accuracy}`);
  check('mark stops watching once done', r.geo.cleared === 1 && r.pending() === 0);
  check('mark asks for high accuracy and no cached fix', r.geo.opts.enableHighAccuracy === true && r.geo.opts.maximumAge === 0);

  r = rig(); r.run(); r.fix(65); r.advance(500); r.fix(9);
  check('a good-enough fix ends the wait early', r.out.got?.coords.accuracy === 9 && r.geo.cleared === 1);
  r.fix(3);
  check('fixes after done are ignored', r.out.got?.coords.accuracy === 9);

  r = rig(); r.run(); r.advance(20000);
  check('no fix at all times out as an error', r.out.err?.code === 3 && r.out.got === null && r.geo.cleared === 1);

  r = rig(); r.run(); r.geo.bad({ code: 1, message: 'denied' });
  check('permission denied is passed through', r.out.err?.code === 1 && r.geo.cleared === 1 && r.pending() === 0);

  r = rig(); r.run(); r.fix(50); r.geo.bad({ code: 2, message: 'lost' });
  check('an error after a fix still saves the best fix', r.out.got?.coords.accuracy === 50 && r.out.err === null);

  r = rig(); r.run(); r.fix(undefined); r.fix(40); r.advance(5000);
  check('a fix with no accuracy loses to one that has it', r.out.got?.coords.accuracy === 40);

  r = rig(); r.run({ windowMs: 5000, timeoutMs: 20000 }); r.advance(18000); r.fix(70); r.advance(2000);
  check('a late first fix is still saved at the cap', r.out.got?.coords.accuracy === 70 && r.pending() === 0);

  r = rig(); const cancel = r.run(); r.fix(60); cancel(); r.advance(10000);
  check('cancel stops without calling back', r.out.got === null && r.out.err === null && r.geo.cleared === 1);

  r = rig(); r.run(); r.fix(15);
  check('a 15 m fix is good enough at once', r.out.got?.coords.accuracy === 15);

  // guideWatch: the walk back to the car. Same fake geo and clock.
  const guide = (r, o) => {
    const g = { fixes: [], ends: [] };
    g.stop = guideWatch(r.geo, p => g.fixes.push(p.coords.accuracy), e => g.ends.push(e), { setT: r.setT, clearT: r.clearT, ...o });
    return g;
  };
  r = rig(); let g = guide(r); r.fix(30); r.advance(60_000); r.fix(12); r.fix(8);
  check('guide passes on every fix while you walk', g.fixes.join() === '30,12,8' && g.ends.length === 0 && r.geo.cleared === 0);
  r.geo.bad({ code: 3, message: 'timeout' });
  check('guide rides out a fix timeout', g.ends.length === 0 && r.geo.cleared === 0);
  g.stop(); r.fix(5); g.stop();
  check('guide stop clears the watch, ends once, ignores later fixes', r.geo.cleared === 1 && g.ends.length === 1 && g.ends[0] === null && g.fixes.length === 3 && r.pending() === 0);
  r = rig(); g = guide(r); r.fix(20); r.advance(20 * 60_000);
  check('guide gives up after 20 min to save the battery', r.geo.cleared === 1 && g.ends.length === 1 && g.ends[0] === null);
  r = rig(); g = guide(r); r.geo.bad({ code: 1, message: 'denied' });
  check('guide ends on permission denied and says why', r.geo.cleared === 1 && g.ends[0]?.code === 1 && r.pending() === 0);
  check('guide asks for GPS precision', r.geo.opts.enableHighAccuracy === true);
  // the staleness bound was never asserted, only the precision flag beside it
  check('guide will take a fix up to 5 s old, and no older', r.geo.opts.maximumAge === 5000, JSON.stringify(r.geo.opts));
  r = rig(); r.run(); r.fix(15.5); r.advance(4999);
  check('a 15.5 m fix waits, and the window is 5 s, not a ms more', r.out.got === null);
  r.advance(1);
  check('... and closes at 5000 ms', r.out.got?.coords.accuracy === 15.5);
}

console.log('\n12. thresholds stood on exactly, and the median (bin/mutate survivors, 2026-10-26)');
{
  // rows: [seconds, metres east of ORIGIN, device speed]. smoothWindow 1 makes the speed
  // the classifier sees the raw one, so every threshold below is met exactly, not about.
  const seq = (rows, opts = {}) => run(rows.map(([s, m, v]) => ({ ...offset(ORIGIN, m, 90), t: T0 + s * 1000, accuracy: 10, speed: v })),
    { smoothWindow: 1, ...opts });
  const drive = n => Array.from({ length: n + 1 }, (_, i) => [i, i * 10, 10]);       // n seconds at 10 m/s
  const stopAt = n => [n + 1, n * 10, 0];
  const cands = r => r.events.filter(e => e.type === 'candidate').length;
  check('a drive of exactly minMovingMs (25 s) can be a park, 24 s cannot',
    cands(seq([...drive(25), stopAt(25)])) === 1 && cands(seq([...drive(24), stopAt(24)])) === 0);
  const walkOff = (n, upTo) => Array.from({ length: upTo - n }, (_, i) => [n + 1 + i, n * 10 + 1.5 * (i + 1), 1.5]);
  const conf = seq([...drive(30), ...walkOff(30, 140)]);
  check('a park confirms at exactly confirmParkMs (75 s) after the stop',
    conf.parks.length === 1 && conf.parks[0].at.confirmedAtMs - conf.parks[0].at.atMs === 75_000,
    String(conf.parks[0] && conf.parks[0].at.confirmedAtMs - conf.parks[0].at.atMs));
  // A grid sweep of random traces found this one: '&&' -> '||' re-announced the same stop on
  // every fix while it waited for the walk-away. 110 fixes of walking, one candidate.
  check('a pending stop is announced once, not once per fix', cands(conf) === 1, String(cands(conf)));
  const standAt = (n, m) => [[n + 1, n * 10, 0], [n + 90, n * 10 + m, 0]];
  check('walkAwayM is 25 m: 25.5 m away confirms, 24.5 m does not',
    seq([...drive(30), ...standAt(30, 25.5)]).parks.length === 1 && seq([...drive(30), ...standAt(30, 24.5)]).parks.length === 0);
  const gapThen = (n, sec) => [[n + 1, n * 10, 0], [n + 1 + sec, n * 10 + 100, 1]];
  check('a hole of exactly 15 min is still trusted; 15.5 min is not',
    seq([...drive(30), ...gapThen(30, 900)]).parks.length === 1 && seq([...drive(30), ...gapThen(30, 930)]).parks.length === 0);
  const ride = v => [...Array.from({ length: 31 }, (_, i) => [i, i * v, v]), ...Array.from({ length: 110 }, (_, k) => [31 + k, 30 * v + 1.5 * (k + 1), 1.5])];
  check('peak speed exactly vehicularSpeed (6 m/s) is a car, 5.9 a bike',
    seq(ride(6)).parks[0]?.at.mode === 'car' && seq(ride(5.9)).parks[0]?.at.mode === 'bike',
    `${seq(ride(6)).parks[0]?.at.mode}/${seq(ride(5.9)).parks[0]?.at.mode}`);
  const c = new ParkingDetector();
  check('classify on the thresholds: 6 drives, 2.8 cycles, 0.6 is stationary',
    c._classify(6) === 'driving' && c._classify(2.8) === 'cycling' && c._classify(0.6) === 'stationary');
  const acc = new ParkingDetector();
  acc.push({ ...ORIGIN, t: T0, accuracy: 60.5 }); acc.push({ ...ORIGIN, t: T0 + 1000, accuracy: 60 });
  check('the accuracy limit is 60 m (literal, not read back from DEFAULTS)', acc.rejected === 1 && acc.fixes.length === 1);
  // The median, four speeds handed over out of order: [4, 1, 12, 8] -> (4 + 8) / 2. Unsorted
  // it would be (1 + 12) / 2 = 6.5 -- and [4, 1, 12, 9] gives 6.5 both ways, so it tested nothing.
  const med = new ParkingDetector();
  [4, 1, 12, 8].forEach((v, i) => med.push({ ...ORIGIN, t: T0 + i * 1000, speed: v }));
  check('median of an even window averages the middle two of the SORTED speeds', med.peakSpeed === 6, String(med.peakSpeed));
  const win = new ParkingDetector();
  [0, 0, 0, 9, 9, 9].forEach((v, i) => win.push({ ...ORIGIN, t: T0 + i * 1000, speed: v }));
  check('the speed window is 5 fixes: three 9s after three 0s already read as driving', win.state === 'driving', win.state);
  const s = new ParkingDetector(), a = { ...ORIGIN, t: T0 };
  check('derived speed is exact: 10 m in 1 s is 10 m/s', Math.abs(s._speedFor({ ...offset(ORIGIN, 10, 90), t: T0 + 1000 }, a) - 10) < 1e-6);
  check('derived speed at 2 Hz: 5 m in 0.5 s is 10 m/s, not 0', Math.abs(s._speedFor({ ...offset(ORIGIN, 5, 90), t: T0 + 500 }, a) - 10) < 1e-6);
  check('derived speed: a first fix, or a repeat time, is 0 (never NaN or 1)',
    s._speedFor({ ...ORIGIN, t: T0 }) === 0 && s._speedFor({ ...ORIGIN, t: T0 }, a) === 0);
  check('bearing (0,0) -> (1,1) is 44.9956364553 deg (Python, independently)', Math.abs(bearing({ lat: 0, lon: 0 }, { lat: 1, lon: 1 }) - 44.99563645534488) < 1e-9);
  // From the equator sin(lat1) is 0, so the whole sin(la1)*cos(la2)*cos(dLon) term of x drops
  // out and the case above cannot see it at all: '*' -> '/' there survived at a full 254/271.
  // Away from the equator it moves the answer by a fifth of a degree. (Python, independently.)
  check('bearing (45,0) -> (46,1) is 34.6713518634 deg (Python, independently)', Math.abs(bearing({ lat: 45, lon: 0 }, { lat: 46, lon: 1 }) - 34.671351863444215) < 1e-9);
  check('iOS heading 360 is north, 0', headingFrom({ webkitCompassHeading: 360 }) === 0);
  check('turnTo from a NaN needle snaps to the target', turnTo(NaN, 90) === 90);
}

// --- screenKeeper: the wake lock must come back after the page was hidden -----------------
{
  const tick = () => new Promise(r => setTimeout(r, 0));
  const rig = ({ refuse = false } = {}) => {
    const doc = { visibilityState: 'visible', fns: [],
      addEventListener(t, f) { if (t === 'visibilitychange') this.fns.push(f); } };
    const nav = { asked: 0, locks: [], wakeLock: { request(kind) {
      nav.asked++;
      if (refuse || kind !== 'screen') return Promise.reject(new Error('NotAllowedError'));
      const l = { released: false, release() { this.released = true; return Promise.resolve(); } };
      nav.locks.push(l); return Promise.resolve(l);
    } } };
    // what the browser does on hide: drop every lock, then tell the page
    const hide = () => { doc.visibilityState = 'hidden'; nav.locks.forEach(l => { l.released = true; }); doc.fns.forEach(f => f()); };
    const show = () => { doc.visibilityState = 'visible'; doc.fns.forEach(f => f()); };
    return { doc, nav, hide, show, k: screenKeeper(nav, doc) };
  };

  let r = rig(); r.k.hold(); await tick();
  check('hold takes a screen lock', r.nav.asked === 1 && r.k.held);

  r = rig(); r.k.hold(); await tick(); r.hide(); await tick(); r.show(); await tick();
  check('the lock is taken again when the page comes back', r.nav.asked === 2 && r.k.held, `asked=${r.nav.asked}`);

  r = rig(); r.k.hold(); await tick(); r.hide(); await tick();
  check('no lock is asked for while hidden', r.nav.asked === 1 && !r.k.held);

  r = rig(); r.k.hold(); await tick(); r.show(); r.show(); await tick();
  check('a visible page that already holds the lock does not ask twice', r.nav.asked === 1);

  r = rig(); r.k.hold(); await tick(); r.k.release(); await tick();
  check('release drops the lock', r.nav.locks[0].released && !r.k.held);

  r = rig(); r.k.hold(); await tick(); r.k.release(); r.hide(); r.show(); await tick();
  check('after release, coming back does not re-take it', r.nav.asked === 1 && !r.k.held);

  r = rig(); r.k.hold(); r.k.release(); await tick();
  check('a lock that lands after release is let go at once', r.nav.locks[0].released && !r.k.held);

  r = rig(); r.doc.visibilityState = 'hidden'; r.k.hold(); await tick(); r.show(); await tick();
  check('hold while hidden takes the lock on return', r.nav.asked === 1 && r.k.held);

  r = rig({ refuse: true }); r.k.hold(); await tick(); r.hide(); r.show(); await tick();
  check('a refused lock is retried on return and never throws', r.nav.asked === 2 && !r.k.held);

  r = rig(); r.show(); await tick();
  check('coming back to the page before any hold() takes no lock', r.nav.asked === 0 && !r.k.held);

  r = rig(); r.k.hold(); r.k.hold(); r.show(); await tick();
  check('a second hold while the first request is in flight does not ask again (no leaked lock)', r.nav.asked === 1 && r.nav.locks.length === 1);

  const doc = { visibilityState: 'visible', n: 0, addEventListener() { this.n++; } };
  const k = screenKeeper({}, doc); k.hold(); k.release();
  check('no wakeLock API: hold/release are no-ops and add no listener', doc.n === 0 && !k.held);
}

// --- nearby: inside GPS noise the page says "it should be in sight" ----------------------
{
  const car = { lat: 37.4300, lon: -122.1700, accuracy: 5 };
  const at = (m, acc) => ({ ...offset(car, m, 90), accuracy: acc });
  check('nearby: 10 m off with good fixes is in sight, radius floored at 15', nearby(at(10, 5), car) === 15);
  check('nearby: 20 m off with good fixes is not (the floor is a floor, not a guess)', nearby(at(20, 5), car) === null);
  check('nearby: a +-30 m fix widens the circle to hypot(30, 5)', nearby(at(28, 30), car) === 30 && nearby(at(32, 30), car) === null);
  check('nearby: a +-200 m Wi-Fi fix cannot claim in sight past 50 m', nearby(at(60, 200), car) === null && nearby(at(45, 200), car) === 50);
  check('nearby: no accuracy anywhere still floors at 15', nearby(offset(car, 12, 0), { lat: car.lat, lon: car.lon }) === 15);
  check('nearby: leaving needs 1.3x the radius once in sight (no flicker on the edge)',
    nearby(at(18, 5), car, { wasNear: true }) === 15 && nearby(at(18, 5), car) === null && nearby(at(20, 5), car, { wasNear: true }) === null);
  check('nearby: no position or no spot -> null', nearby(null, car) === null && nearby(at(1, 5), null) === null);
  // The radius it REPORTS is rounded, and every case above lands on a radius that floors to the
  // same metre (15, 50, or hypot(30,5) = 30.41). hypot(20,5) = 20.6155 is the first that does
  // not, so it is the only one of these that can tell Math.round from Math.floor.
  check('nearby: the radius it reports is rounded, not truncated (hypot(20,5) = 20.6 -> 21)',
    nearby(at(18, 20), car) === 21, String(nearby(at(18, 20), car)));
  // A missing accuracy field reads as 0, not 1: the suite's own "no accuracy anywhere" case
  // floors at 15 either way, so the || 0 default was never pinned. 15.47 is the smallest
  // accuracy where hypot(0, a) and hypot(1, a) round to different metres.
  const same = { lat: car.lat, lon: car.lon };
  check('nearby: a fix with no accuracy counts as 0, not 1',
    nearby(same, { ...same, accuracy: 15.47 }) === 15 && nearby({ ...same, accuracy: 15.47 }, same) === 15);
  // standing exactly ON the radius. Every other case is strictly inside or strictly outside,
  // so "<=" and "<" were never separated; with minM 0 and a perfect fix the radius is 0 and
  // the distance to the spot you are standing on is 0, which is the only exact tie available.
  check('nearby: exactly on the radius is inside it, not outside',
    nearby(same, same, { minM: 0 }) === 0 && nearby(same, same, { minM: 0, wasNear: true }) === 0);
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
  const paintBody = html.match(/function paint\(\)\{([\s\S]*?)\n\}/)?.[1] ?? '';
  check('page: paint() asks nearby() with hysteresis and says "in sight"',
    /nearby\(here, p, \{ wasNear: near != null \}\)/.test(paintBody) && /It should be in sight/.test(paintBody));
  // Tracking, guiding, mark by hand, lots near me and the demo. A coarse lots-near-me fix
  // without its accuracy read as exact and could say "in sight" from 15 m (2026-11-17).
  const heres = html.match(/here = \{lat:[^}]*\}/g) || [];
  check('page: every position source keeps the fix accuracy nearby() needs',
    heres.length === 5 && heres.every(h => /accuracy:/.test(h)), heres.join(' | '));
}

// --- placeLabel: a building name for the saved spot ---------------------------------
{
  const L = [[37.4300, -122.1700, 'North Hall'], [37.4290, -122.1700, 'South Hall']];
  const n = L[0];
  check('placeLabel: on top of a building is "at <name>"',
    placeLabel({ lat: n[0], lon: n[1] }, L) === 'at North Hall');
  const east = offset({ lat: n[0], lon: n[1] }, 40, 90);
  check('placeLabel: 40 m east reads "40 m E of"', placeLabel(east, L) === '40 m E of North Hall');
  const se = offset({ lat: n[0], lon: n[1] }, 30, 135);
  check('placeLabel: direction is FROM the building TO the spot', placeLabel(se, L) === '30 m SE of North Hall');
  const mid = offset({ lat: 37.4290, lon: -122.1700 }, 20, 0);   // 20 m N of South, ~91 m S of North
  check('placeLabel: picks the nearest, not the first', placeLabel(mid, L) === '20 m N of South Hall');
  check('placeLabel: two names on one point, the first listed wins',
    placeLabel({ lat: n[0], lon: n[1] }, [[n[0], n[1], 'First'], [n[0], n[1], 'Second']]) === 'at First');
  check('placeLabel: past maxM says nothing', placeLabel(offset({ lat: n[0], lon: n[1] }, 120, 0), L) === null);
  check('placeLabel: maxM is configurable', placeLabel(offset({ lat: n[0], lon: n[1] }, 120, 0), L, { maxM: 200 }) === '120 m N of North Hall');
  check('placeLabel: no spot / bad coords / no list -> null',
    placeLabel(null, L) === null && placeLabel({ lat: NaN, lon: 1 }, L) === null && placeLabel({ lat: 1, lon: 1 }) === null);
  const o = (m, b) => offset({ lat: n[0], lon: n[1] }, m, b);
  check('placeLabel: "at" means under 15 m', placeLabel(o(14.5, 0), L) === 'at North Hall' && placeLabel(o(15.5, 0), L) === '15 m N of North Hall');
  check('placeLabel: 80 m is the edge', placeLabel(o(79.5, 0), L) === '80 m N of North Hall' && placeLabel(o(80.5, 0), L) === null);
  check('placeLabel: 160 deg reads S and 350 deg reads N (the bins wrap)',
    placeLabel(o(40, 160), L) === '40 m S of North Hall' && placeLabel(o(40, 350), L) === '40 m N of North Hall');
  check('placeLabel: string coords from storage still work', placeLabel({ lat: String(n[0]), lon: String(n[1]) }, L) === 'at North Hall');
  // The real bundled list: a spot outside Green Library resolves to it; Palo Alto airport does not.
  const green = LANDMARKS.find(r => r[2] === 'Cecil H. Green Library');
  check('landmarks.js: bundled list is non-trivial and well-formed',
    LANDMARKS.length > 300 && LANDMARKS.every(r => r.length === 3 && Number.isFinite(r[0]) && Number.isFinite(r[1]) && typeof r[2] === 'string' && /[A-Za-z]/.test(r[2])));
  check('landmarks.js: Green Library is in it', !!green);
  check('placeLabel: on the real list, Green Library labels its own centre', !!green && placeLabel({ lat: green[0], lon: green[1] }, LANDMARKS) === 'at Cecil H. Green Library');
  check('placeLabel: on the real list, Palo Alto airport is unlabelled', placeLabel({ lat: 37.4611, lon: -122.1150 }, LANDMARKS) === null);
}

// --- zone: permit type at the spot, and whether it is enforced now ---------------
{
  // Stanford time, fixed instants. 2026-10-24 is a Saturday; PDT is UTC-7.
  const at = iso => new Date(iso);
  const SAT_NOON = at('2026-10-24T19:00:00Z'), MON_7AM = at('2026-10-26T14:00:00Z'),
    MON_10AM = at('2026-10-26T17:00:00Z'), MON_5PM = at('2026-10-27T00:00:00Z'),
    THU_5PM = at('2026-10-30T00:00:00Z'), MON_5AM = at('2026-10-26T12:00:00Z'),
    TUE_1AM = at('2026-10-27T08:00:00Z'), TUE_3AM = at('2026-10-27T10:00:00Z');
  const c = stanfordClock(SAT_NOON);
  check('stanfordClock: Sat noon Pacific from UTC', c.day === 6 && c.hour === 12);
  check('stanfordClock: ignores the phone zone (DST-aware, Jan is UTC-8)',
    stanfordClock(at('2026-01-05T16:30:00Z')).day === 1 && stanfordClock(at('2026-01-05T16:30:00Z')).hour === 8.5);
  const P = RULES.permit;
  check('ruleNow: permit on a weekday morning', ruleNow(P, stanfordClock(MON_10AM)).text === 'enforced until 4 pm');
  check('ruleNow: permit on Saturday waits for Monday', ruleNow(P, stanfordClock(SAT_NOON)).text === 'not enforced until Mon 6 am');
  check('ruleNow: permit before 6 am says today', ruleNow(P, stanfordClock(MON_5AM)).text === 'not enforced until 6 am');
  check('ruleNow: permit after 4 pm Thu says tomorrow', ruleNow(P, stanfordClock(THU_5PM)).text === 'not enforced until tomorrow 6 am');
  check('ruleNow: the Oval runs to 6 pm (the r/stanford 5 pm ticket)', ruleNow(RULES.oval, stanfordClock(MON_5PM)).on === true
    && ruleNow(RULES.oval, stanfordClock(MON_5PM)).text === 'enforced until 6 pm' && ruleNow(P, stanfordClock(MON_5PM)).on === false);
  check('ruleNow: visitor starts at 8, not 6', ruleNow(RULES.visitor, stanfordClock(MON_7AM)).text === 'not enforced until 8 am');
  check('ruleNow: overnight rule is on at 1 am the next day', ruleNow(RULES.evening, stanfordClock(TUE_1AM)).text === 'enforced until 2 am');
  check('ruleNow: overnight rule off at 3 am, back at 4 pm', ruleNow(RULES.evening, stanfordClock(TUE_3AM)).text === 'not enforced until 4 pm');
  check('ruleNow: 24/7 is always on', ruleNow(RULES.always, stanfordClock(SAT_NOON)).on === true);

  // clockLabel's own two boundaries. 12:00 and 24:00 are the only hours where `h % 12` is 0
  // (so the `|| 12` fallback fires) and where the am/pm comparison sits exactly on 12. No
  // shipped rule ends at either -- permit and visitor stop at 16, the Oval at 18, the evening
  // rule at 26 (= 2 am) -- so the hours are reachable only through a rule handed in, which is
  // what ruleNow takes. index.html prints this text verbatim, so "13 pm" would ship.
  const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
  check('clockLabel: a rule ending at noon says 12 pm, not 0 pm or 13 pm',
    ruleNow({ label: 'noon', days: EVERY_DAY, from: 6, to: 12 }, { day: 1, hour: 7 }).text === 'enforced until 12 pm');
  check('clockLabel: a rule starting at noon says 12 pm',
    ruleNow({ label: 'noon', days: EVERY_DAY, from: 12, to: 18 }, { day: 1, hour: 9 }).text === 'not enforced until 12 pm');
  check('clockLabel: a rule ending at midnight says 12 am (24 % 24 = 0, not the 24/7 case)',
    ruleNow({ label: 'mid', days: EVERY_DAY, from: 6, to: 24 }, { day: 1, hour: 7 }).text === 'enforced until 12 am');
  check('clockLabel: a rule starting at midnight says 12 am',
    ruleNow({ label: 'mid', days: EVERY_DAY, from: 0, to: 9 }, { day: 1, hour: 10 }).text === 'not enforced until tomorrow 12 am');
  check('clockLabel: 13:00 is 1 pm (the hour either side of the % 12 wrap)',
    ruleNow({ label: 'one', days: EVERY_DAY, from: 6, to: 13 }, { day: 1, hour: 7 }).text === 'enforced until 1 pm');

  const M = [[37.4000, -122.1600, 'C'], [37.4001, -122.1600, 'V'], [37.4100, -122.1600, 'O']];
  const ring = [[37.4200, -122.1700], [37.4200, -122.1690], [37.4210, -122.1690], [37.4210, -122.1700]];
  const Lt = [['ACV', 'Test Garage', [ring]]];
  const z = { markers: M, lots: Lt, shared: [] };
  check('zoneAt: inside a lot takes the lot\'s whole set', zoneAt({ lat: 37.4205, lon: -122.1695 }, z).types === 'ACV'
    && zoneAt({ lat: 37.4205, lon: -122.1695 }, z).lot === 'Test Garage');
  check('zoneAt: street spot takes markers within 40 m', zoneAt(offset({ lat: 37.4000, lon: -122.1600 }, 25, 270), z).types === 'CV');
  check('zoneAt: nothing within 40 m and no lot -> null', zoneAt(offset({ lat: 37.4000, lon: -122.1600 }, 60, 270), z) === null);
  check('zoneAt: bad coords -> null', zoneAt({ lat: NaN, lon: 0 }, z) === null && zoneAt(null, z) === null);
  const shz = zoneAt({ lat: SHARED[1].lat, lon: SHARED[1].lon }, { markers: M, lots: Lt });
  check('zoneAt: a shared resident lot overrides everything', !!shz && shz.shared === SHARED[1]);
  check('zoneLine: shared 24/7 lot never says "not enforced"', zoneLine(shz, SAT_NOON) === 'Quillen Ct shared lot · resident enforced 24/7');

  check('zoneLine: weekend C lot', zoneLine({ types: 'C', lot: '' }, SAT_NOON) === 'C permit · not enforced until Mon 6 am');
  check('zoneLine: garage lists permit and visitor separately at 7 am',
    zoneLine({ types: 'ACV', lot: 'G' }, MON_7AM) === 'A/C permit · enforced until 4 pm; visitor · not enforced until 8 am');
  check('zoneLine: 20-min only says nothing', zoneLine({ types: 'T', lot: '' }, MON_10AM) === null);
  check('zoneLine: 20-min alongside C is flagged', zoneLine({ types: 'CT', lot: '' }, MON_10AM) === 'C permit · enforced until 4 pm; 20-min spaces as posted');
  check('zoneLine: null zone -> null', zoneLine(null) === null);

  // moveBy: the alarm for a car left where enforcement is about to start.
  const SUN_9PM = at('2026-10-26T04:00:00Z'), FRI_6PM = at('2026-10-31T01:00:00Z');
  const mbC = moveBy({ types: 'C', lot: '' }, SUN_9PM);
  check('moveBy: C lot Sunday 9 pm -> Mon 6 am, 9 h off', !!mbC && mbC.ymd === '2026-10-26' && mbC.hour === 6
    && mbC.hours === 9 && mbC.label === 'tomorrow 6 am' && mbC.kind === 'C permit');
  check('moveBy: 5 am weekday -> today 6 am', moveBy({ types: 'C', lot: '' }, MON_5AM)?.label === 'today 6 am');
  check('moveBy: already enforced -> null', moveBy({ types: 'C', lot: '' }, MON_10AM) === null);
  check('moveBy: one rule enforced at a mixed spot -> null (7 am: permit on, visitor not)',
    moveBy({ types: 'ACV', lot: 'G' }, MON_7AM) === null);
  check('moveBy: the earliest start wins (C 6 am before visitor 8 am)',
    moveBy({ types: 'CV', lot: '' }, SUN_9PM)?.kind === 'C permit');
  check('moveBy: Saturday noon is 42 h off -> null at 18 h, Mon at 48 h',
    moveBy({ types: 'C', lot: '' }, SAT_NOON) === null && moveBy({ types: 'C', lot: '' }, SAT_NOON, { within: 48 })?.label === 'Mon 6 am');
  check('moveBy: Friday 6 pm -> null (Monday is not tonight\'s problem)', moveBy({ types: 'C', lot: '' }, FRI_6PM) === null);
  // Boundaries mutwatch found unpinned (2026-11-03): each check below kills one survivor.
  check('moveBy: a start exactly `within` hours off still counts (9 h at within 9)',
    moveBy({ types: 'C', lot: '' }, SUN_9PM, { within: 9 })?.hours === 9);
  const SUN_11AM = at('2026-10-25T18:00:00Z');   // Mon 6 am is 19 h off
  check('moveBy: the default window is 18 h (19 h off -> null, but found at within 19)',
    moveBy({ types: 'C', lot: '' }, SUN_11AM) === null && moveBy({ types: 'C', lot: '' }, SUN_11AM, { within: 19 })?.hours === 19);
  check('moveBy: a tie keeps the first kind (permit and Oval A both start Mon 6 am)',
    moveBy({ types: 'CO', lot: '' }, SUN_9PM)?.kind === 'C permit');
  // Winter closure is enforced as posted (holidayNote), so Fri 12-18 evening -> Mon 12-21.
  const closure = moveBy({ types: 'C', lot: '' }, at('2026-12-19T02:00:00Z'), { within: 72 });
  check('moveBy: the winter closure is not a holiday (Fri 12-18 6 pm -> Mon 12-21 6 am)',
    closure?.ymd === '2026-12-21' && closure?.label === 'Mon 6 am', JSON.stringify(closure));
  check('moveBy: 24/7 shared lot -> null', moveBy(shz, SAT_NOON) === null);
  check('moveBy: overnight shared lot at 3 am -> 4 pm today', moveBy({ shared: SHARED[0] }, TUE_3AM)?.label === 'today 4 pm');
  check('moveBy: 20-min only / no zone -> null', moveBy({ types: 'T', lot: '' }, SUN_9PM) === null && moveBy(null) === null);
  // Thanksgiving (Thu 11-26) and the Friday after are holidays: Wed 6 pm waits for Mon.
  check('moveBy: holiday lifts the next start (Wed before Thanksgiving -> null at 18 h)',
    moveBy({ types: 'C', lot: '' }, at('2026-11-26T02:00:00Z')) === null);
  const ics = moveByICS(mbC, { lat: 37.42, lon: -122.165 }, at('2026-10-25T00:00:00Z'));
  check('moveByICS: Stanford-time start, 30-min alarm, CRLF', ics.includes('DTSTART;TZID=America/Los_Angeles:20261026T060000\r\n')
    && ics.includes('TRIGGER:-PT30M') && ics.startsWith('BEGIN:VCALENDAR\r\n') && ics.endsWith('END:VCALENDAR\r\n')
    && !/[^\r]\n/.test(ics));
  check('moveByICS: commas in the summary are escaped', moveByICS({ ...mbC, kind: 'A, C permit' }, { lat: 1, lon: 2 }).includes('A\\, C permit'));

  // stayLimit: the 24 h commuter/visitor limit (Code 3.8) and the 72 h commuter tow rule.
  // FRI_6PM is Fri 10-30 PDT; DST ends Sun 11-01, so 72 real hours land at Mon 5 pm PST.
  const C = { types: 'C', lot: '' }, hr = h => new Date(+FRI_6PM + h * 36e5);
  check('stayLimit: the constants are Stanford\'s 24 h and 72 h', STAY_H === 24 && TOW_H === 72);
  const fri = stayLimit(C, +FRI_6PM, FRI_6PM);
  check('stayLimit: Fri 6 pm in a C lot -> move by tomorrow 6 pm, not Monday',
    fri?.text === '24 h limit in commuter parking: move it by tomorrow 6 pm' && fri.ymd === '2026-10-31' && fri.hour === 18 && fri.min === 0 && !fri.over,
    JSON.stringify(fri));
  check('stayLimit: Sun 9 pm in a C lot -> null (Mon 6 am comes first; moveBy says so)', stayLimit(C, +SUN_9PM, SUN_9PM) === null);
  check('stayLimit: parked while enforced (Mon 10 am, C) -> null', stayLimit(C, +MON_10AM, MON_10AM) === null);
  const sun = stayLimit(C, +FRI_6PM, hr(42));
  check('stayLimit: 42 h on -> over since yesterday, towable from tomorrow 5 pm (DST)',
    sun?.over && sun.text === 'over the 24 h commuter limit since yesterday 6 pm; towable from tomorrow 5 pm', JSON.stringify(sun));
  check('stayLimit: over shows even while enforced (Mon 10 am, parked Fri 6 pm)',
    stayLimit(C, +FRI_6PM, new Date('2026-11-02T18:00:00Z'))?.over === true);
  check('stayLimit: exactly 24 h is over, a minute less is not',
    stayLimit(C, +FRI_6PM, hr(24))?.over === true && stayLimit(C, +FRI_6PM, hr(24 - 1 / 60))?.over === false);
  const tow = stayLimit(C, +FRI_6PM, hr(72));
  check('stayLimit: 72 h in a commuter lot -> towable', tow?.towable === true && tow.text === 'here over 72 h: the police may tow it', JSON.stringify(tow));
  check('stayLimit: a minute short of 72 h is not yet towable', stayLimit(C, +FRI_6PM, hr(72 - 1 / 60))?.towable === false);
  const vis = stayLimit({ types: 'V', lot: '' }, +FRI_6PM, hr(80));
  check('stayLimit: a visitor-only spot never says tow (the 72 h rule is for commuter lots)',
    vis?.over && !vis.towable && vis.text === 'over the 24 h visitor limit since Sat 6 pm', JSON.stringify(vis));
  check('stayLimit: a garage with both kinds names both',
    stayLimit({ types: 'ACV', lot: 'G' }, +FRI_6PM, FRI_6PM)?.text.startsWith('24 h limit in commuter and visitor parking'));
  check('stayLimit: hospital, staff and shared lots, no zone, no time -> null',
    stayLimit({ types: 'V', lot: 'Pasteur Visitor Garage A' }, +FRI_6PM, hr(30)) === null
    && stayLimit({ types: 'V', lot: 'Pasteur Staff Garage' }, +FRI_6PM, hr(30)) === null
    && stayLimit(shz, +FRI_6PM, hr(30)) === null && stayLimit(null, +FRI_6PM) === null
    && stayLimit(C, NaN, FRI_6PM) === null && stayLimit({ types: 'T', lot: '' }, +FRI_6PM, hr(30)) === null);
  const odd = stayLimit(C, +FRI_6PM + 5 * 6e4, FRI_6PM);
  check('stayLimit: minutes carry (parked 6:05 pm -> 6:05 pm, min 5)', odd?.label === 'tomorrow 6:05 pm' && odd.min === 5, JSON.stringify(odd));
  // The 12-hour clock's two singular hours. `hh % 12 || 12` is 0 at BOTH noon and
  // midnight and falls through to its default, and `hh < 12` picks am/pm on the same
  // boundary -- so those are the only inputs that can tell the three constants on that
  // line apart. Every other stayLimit case here lands on 5, 6 or 11 o'clock, which is why
  // mutwatch found `< -> <=`, `|| 12 -> 13` and `< 12 -> < 13` all surviving the suite on
  // 2026-12-06. Parking Sat 1 pm PDT gives a Sunday deadline of NOON, not 1 pm: DST ends
  // 11-01, so 24 real hours land an hour earlier on the wall clock.
  const SAT_1PM = new Date('2026-10-31T20:00:00Z'), SAT_MIDNIGHT = new Date('2026-10-31T07:00:00Z');
  const noon = stayLimit(C, +SAT_1PM, SAT_1PM);
  check('stayLimit: a noon deadline reads 12 pm — not 12 am, not 13 pm',
    noon?.label === 'tomorrow 12 pm' && noon.hour === 12 && noon.min === 0, JSON.stringify(noon));
  const midnight = stayLimit(C, +SAT_MIDNIGHT, SAT_MIDNIGHT);
  check('stayLimit: a midnight deadline reads 12 am — not 0 am, not 13 am',
    midnight?.label === 'tomorrow 12 am' && midnight.hour === 0 && midnight.min === 0, JSON.stringify(midnight));
  // The limit must come strictly before the next start: Sun 6 am + 24 h IS Mon 6 am.
  const SUN_6AM = new Date('2026-10-25T13:00:00Z');
  check('stayLimit: a limit landing on the next start -> null; a minute earlier park -> shown',
    stayLimit(C, +SUN_6AM, SUN_6AM) === null && stayLimit(C, +SUN_6AM - 6e4, SUN_6AM)?.label === 'tomorrow 5:59 am');
  check('stayLimit: Wed 6 pm before Thanksgiving -> Thu 6 pm (the holiday weekend is not free)',
    stayLimit(C, Date.parse('2026-11-26T02:00:00Z'), new Date('2026-11-26T02:00:00Z'))?.label === 'tomorrow 6 pm');
  const sics = moveByICS(fri, { lat: 37.42, lon: -122.165 }, FRI_6PM), sics5 = moveByICS(odd, { lat: 37.42, lon: -122.165 }, FRI_6PM);
  check('moveByICS: a stay limit gets its own summary and its minute',
    sics.includes('\r\nSUMMARY:Move the car: 24 h limit in commuter parking\r\n') && sics5.includes('DTSTART;TZID=America/Los_Angeles:20261031T180500\r\n')
    && sics5.includes('\r\nDURATION:PT15M\r\n'), sics5.split('\r\n').filter(l => /^(SUMMARY|DTSTART|DURATION)/.test(l)).join(' | '));
  // Coordinate precision is five decimals (~1 m) in all three places the spot appears. Exact
  // strings on purpose: a regex like /GEO:37\.4/ passes at any precision, so it would not notice
  // toFixed(5) becoming toFixed(6) — a mutant that survived here until 2026-11-24. The sixth
  // decimal of this spot is non-zero in both lat and lon, so 5 vs 6 cannot read the same.
  const icsP = moveByICS(mbC, { lat: 37.427513, lon: -122.169736 }, at('2026-10-25T00:00:00Z'));
  check('moveByICS: GEO is lat;lon at exactly five decimals',
    icsP.includes('\r\nGEO:37.42751;-122.16974\r\n'), icsP.split('\r\n').find(l => l.startsWith('GEO:')));
  check('moveByICS: LOCATION is lat,lon at five decimals, comma escaped',
    icsP.includes('\r\nLOCATION:37.42751\\,-122.16974\r\n'), icsP.split('\r\n').find(l => l.startsWith('LOCATION:')));
  check('moveByICS: the UID digits are the five-decimal coordinates',
    icsP.includes('\r\nUID:20261026T060000-374275112216974@where-did-i-park\r\n'),
    icsP.split('\r\n').find(l => l.startsWith('UID:')));

  // The spot's note rides on the alarm (the line a phone shows when it fires) and the
  // description; a backslash, semicolon or comma in it is escaped, backslash first.
  const icsN = moveByICS(mbC, { lat: 37.42, lon: -122.165, note: 'P2 lvl 3; row C, by 4\\5' }, at('2026-10-25T00:00:00Z'));
  const valarm = icsN.split('BEGIN:VALARM')[1] || '';
  check('moveByICS: the alarm names the note, escaped',
    valarm.includes('\r\nDESCRIPTION:Move the car (P2 lvl 3\\; row C\\, by 4\\\\5)\r\n'), valarm.split('\r\n').find(l => l.startsWith('DESCRIPTION')));
  check('moveByICS: the event description leads with the note',
    icsN.includes('\r\nDESCRIPTION:P2 lvl 3\\; row C\\, by 4\\\\5\\nDefault Stanford'), icsN.split('\r\n').find(l => l.startsWith('DESCRIPTION')));
  check('moveByICS: no note, the alarm reads plain "Move the car"',
    ics.includes('\r\nDESCRIPTION:Move the car\r\n') && ics.includes('\r\nDESCRIPTION:Default Stanford'));

  // The real bundled data.
  check('zones.js: markers well-formed, all four kinds present',
    MARKERS.length > 200 && MARKERS.every(m => m.length === 3 && Number.isFinite(m[0]) && /^[ACOVT]$/.test(m[2]))
    && ['A', 'C', 'O', 'V'].every(t => MARKERS.some(m => m[2] === t)));
  check('zones.js: lots carry rings and types', LOTS.length > 40 && LOTS.every(l => /^[ACOVT]+$/.test(l[0]) && l[2].length && l[2][0].length >= 3));
  const ovalA = MARKERS.find(m => m[2] === 'O');
  const real = { markers: MARKERS, lots: LOTS };
  check('real data: an Oval A space reads the 6 pm rule at 5 pm Monday',
    !!ovalA && zoneLine(zoneAt({ lat: ovalA[0], lon: ovalA[1] }, real), MON_5PM) === 'Oval A · enforced until 6 pm');
  check('real data: Palo Alto airport has no zone', zoneAt({ lat: 37.4611, lon: -122.1150 }, real) === null);
  const garage = LOTS.find(l => l[1] === 'Roth Way Garage');
  const cen = garage && garage[2][0].reduce((a, p, i, r) => [a[0] + p[0] / r.length, a[1] + p[1] / r.length], [0, 0]);
  check('real data: inside Roth Way Garage reads its lot set', !!cen && zoneAt({ lat: cen[0], lon: cen[1] }, real)?.lot === 'Roth Way Garage');

  // Beckman/Li Ka Shing (L-15): visitor enforced 6 am - 6 pm, not the default 8 - 4. Only that
  // lot. Pasteur Visitor Garage A, 300 m away, is Stanford Health Care's pay garage instead.
  const ctr = name => { const l = LOTS.find(x => x[1] === name); return l && l[2][0].reduce((a, p, i, r) => ({ lat: a.lat + p[0] / r.length, lon: a.lon + p[1] / r.length }), { lat: 0, lon: 0 }); };
  check('LOT_RULES: every overridden lot exists in zones.js (or NAMED_AT) with that type',
    Object.entries(LOT_RULES).every(([n, o]) => LOTS.some(l => lotName(l[1], l[2]) === n && Object.keys(o).every(t => l[0].includes(t)))));
  check('NAMED_AT: each point names exactly one lot, and only an unnamed one',
    NAMED_AT.every(n => LOTS.filter(l => lotName(l[1], l[2]) === n.name).length === 1 && !LOTS.some(l => l[1] === n.name)));
  const ctr2 = l => l[2][0].reduce((a, p, i, r) => ({ lat: a.lat + p[0] / r.length, lon: a.lon + p[1] / r.length }), { lat: 0, lon: 0 });
  const lksc = ctr('LKSC Parking Lot'), pasteur = ctr('Pasteur Visitor Garage A');
  const MON_7PM = at('2026-10-27T02:00:00Z');
  check('LKSC lot: visitor enforced until 6 pm at 5 pm Monday', zoneLine(zoneAt(lksc, real), MON_5PM) === 'visitor · enforced until 6 pm',
    zoneLine(zoneAt(lksc, real), MON_5PM));
  check('LKSC lot: already enforced at 7 am (6 am start)', zoneLine(zoneAt(lksc, real), MON_7AM) === 'visitor · enforced until 6 pm');
  check('LKSC lot: free at 7 pm, until tomorrow 6 am', zoneLine(zoneAt(lksc, real), MON_7PM) === 'visitor · not enforced until tomorrow 6 am'
    && moveBy(zoneAt(lksc, real), MON_7PM)?.label === 'tomorrow 6 am');
  // Pasteur Visitor Garage: "Available 7 days a week, 24 hours a day", 2 h free then up to $18,
  // no free hours (Stanford Health Care, read 2026-12-03). Never "not enforced", never in Lots near me.
  const THX = at('2026-11-26T18:00:00Z');   // Thanksgiving 10 am; THX is declared further down
  check('Pasteur visitor garage is paid at all hours, Monday 5 pm', zoneLine(zoneAt(pasteur, real), MON_5PM) === 'hospital pay parking · paid at all hours',
    zoneLine(zoneAt(pasteur, real), MON_5PM));
  check('Pasteur visitor garage is paid on a Saturday and on Thanksgiving',
    zoneLine(zoneAt(pasteur, real), SAT_NOON) === 'hospital pay parking · paid at all hours'
    && zoneLine(zoneAt(pasteur, real), THX) === 'hospital pay parking · paid at all hours');
  check('Pasteur visitor garage offers no move-by alarm (nothing starts; it is always paid)', moveBy(zoneAt(pasteur, real), SAT_NOON) === null);
  const lk5 = freeLots(lksc, real, MON_5PM, { maxM: 400, limit: Infinity }).map(r => r.lot);
  check('freeLots at 5 pm Monday: neither LKSC nor Pasteur, but not empty', !lk5.includes('LKSC Parking Lot') && !lk5.includes('Pasteur Visitor Garage A') && lk5.length > 0, lk5.join(', '));
  for (const [name, when] of [['Saturday noon', SAT_NOON], ['Thanksgiving', THX]]) {
    const fr = freeLots(pasteur, real, when, { maxM: 400, limit: Infinity }).map(r => r.lot);
    check(`freeLots ${name} beside the hospital: never Pasteur Visitor Garage`, !fr.includes('Pasteur Visitor Garage A') && fr.length > 0, fr.join(', '));
  }
  check('freeNext never names Pasteur Visitor Garage', !(freeNext(pasteur, real, MON_10AM, { limit: Infinity })?.rows || []).some(r => r.lot === 'Pasteur Visitor Garage A'));
  // Blake Surface Lot (OSM way 325113347, unnamed there): SHC pay lot, "7 days a week, 24 hours
  // a day", $3 the first hour (read 2026-12-05). Pasteur Staff Garage: gated, SHC staff app
  // permit only ($16/day, SMT sheet 8/4/2026). Both were "free" at Saturday noon until park-v19.
  const blakeLot = LOTS.find(l => !l[1] && l[2][0].some(([a, o]) => Math.abs(a - 37.43643) < 1e-5 && Math.abs(o + 122.17731) < 1e-5));
  const blake = blakeLot && ctr2(blakeLot), staff = ctr('Pasteur Staff Garage');
  check('Blake Surface Lot: the unnamed lot north of Blake Wilbur is named and found', !!blake && zoneAt(blake, real)?.lot === 'Blake Surface Lot',
    JSON.stringify(blake && zoneAt(blake, real)));
  check('Blake Surface Lot is paid at all hours, Saturday noon and Monday 5 pm',
    zoneLine(zoneAt(blake, real), SAT_NOON) === 'hospital pay parking · paid at all hours'
    && zoneLine(zoneAt(blake, real), MON_5PM) === 'hospital pay parking · paid at all hours', zoneLine(zoneAt(blake, real), SAT_NOON));
  check('Pasteur Staff Garage: staff permit, enforced 24/7 (Saturday noon, Thanksgiving)',
    zoneLine(zoneAt(staff, real), SAT_NOON) === 'hospital staff permit · enforced 24/7'
    && zoneLine(zoneAt(staff, real), THX) === 'hospital staff permit · enforced 24/7', zoneLine(zoneAt(staff, real), SAT_NOON));
  check('Blake lot and staff garage offer no move-by alarm', moveBy(zoneAt(blake, real), SAT_NOON) === null && moveBy(zoneAt(staff, real), SAT_NOON) === null);
  const hosp = { lat: 37.4334, lon: -122.1756 };
  for (const [name, when] of [['Saturday noon', SAT_NOON], ['Monday 5 pm', MON_5PM], ['Thanksgiving', THX]]) {
    const fr = freeLots(hosp, real, when, { maxM: 600, limit: Infinity });
    const bad = fr.filter(r => r.lot === 'Blake Surface Lot' || r.lot === 'Pasteur Staff Garage');
    const nearBlake = fr.filter(r => blake && Math.abs(r.lat - blake.lat) < 1e-6 && Math.abs(r.lon - blake.lon) < 1e-6);
    check(`freeLots ${name} at the hospital: neither the Blake lot nor the staff garage, but not empty`,
      !bad.length && !nearBlake.length && fr.length > 0, fr.map(r => r.lot || r.m).join(', '));
  }
  check('freeNext from the hospital never names the Blake lot or the staff garage',
    !(freeNext(hosp, real, MON_10AM, { limit: Infinity })?.rows || []).some(r => r.lot === 'Blake Surface Lot' || r.lot === 'Pasteur Staff Garage'));
  check('ruleNow: a 24/7 permit rule still says enforced, a pay garage says paid',
    ruleNow(RULES.always, stanfordClock(SAT_NOON)).text === 'enforced 24/7' && ruleNow(RULES.hospital, stanfordClock(SAT_NOON)).text === 'paid at all hours');
  check('freeNext: the LKSC lot alone frees at 6 pm', freeNext(lksc, { lots: LOTS.filter(l => l[1] === 'LKSC Parking Lot') }, MON_5PM)?.label === '6 pm today');

  // freeLots: the inverse question, "where may I park right now with no permit?"
  check('hoursFree: 0 while enforced', hoursFree(P, stanfordClock(MON_10AM)) === 0);
  check('hoursFree: Sat noon to Mon 6 am is 42 h', hoursFree(P, stanfordClock(SAT_NOON)) === 42);
  check('hoursFree: 24/7 is never free', hoursFree(RULES.always, stanfordClock(SAT_NOON)) === 0);
  const sq = (lat, lon, d = 0.0005) => [[lat, lon], [lat, lon + d], [lat + d, lon + d], [lat + d, lon]];
  const near = { lat: 37.4300, lon: -122.1700 };
  const FL = [
    ['C', 'Far C', [sq(37.4300, -122.1500)]],           // ~1.75 km east: past maxM
    ['ACV', 'Garage', [sq(37.4310, -122.1700)]],         // ~140 m north
    ['C', 'Close C', [sq(37.4302, -122.1702)]],          // ~40 m
    ['T', 'Twenty', [sq(37.4301, -122.1701)]],           // 20-min only
    ['C', 'Resident', [sq(SHARED[1].lat - 0.00025, SHARED[1].lon - 0.00025)]],
  ];
  const fs = freeLots(near, { lots: FL }, SAT_NOON);
  check('freeLots: weekend returns nearest first, drops far, 20-min and shared lots',
    fs.map(r => r.lot).join() === 'Close C,Garage');
  check('freeLots: a garage reports the kind free longest (visitor to Mon 8 > permit to Mon 6)',
    fs[1].kind === 'visitor' && fs[1].text === 'not enforced until Mon 8 am');
  const f10 = freeLots(near, { lots: FL }, MON_10AM);
  check('freeLots: weekday 10 am, nothing is free, but 3 lots were in range (shared not counted)', f10.length === 0 && f10.nearby === 3);
  const f7 = freeLots(near, { lots: FL }, MON_7AM);
  check('freeLots: 7 am Monday only visitor spaces are free', f7.length === 1 && f7[0].lot === 'Garage' && f7[0].kind === 'visitor');
  check('freeLots: C lots free after 4 pm say tomorrow 6 am', freeLots(near, { lots: FL }, MON_5PM)[0].text === 'not enforced until tomorrow 6 am');
  check('freeLots: Saturday rows are long (free 42 h > 24 h limit), Monday 5 pm rows are not',
    fs.length > 0 && fs.every(r => r.long === true) && freeLots(near, { lots: FL }, MON_5PM).every(r => r.long === false));
  {
    const SUN_6AM = new Date('2026-10-25T13:00:00Z'), SUN_5AM = new Date('2026-10-25T12:00:00Z');
    check('freeLots: free exactly 24 h is not long, 25 h is',
      freeLots(near, { lots: FL }, SUN_6AM)[0]?.long === false && freeLots(near, { lots: FL }, SUN_5AM)[0]?.long === true);
  }
  check('freeLots: bad coords -> []', freeLots({ lat: NaN, lon: 0 }, { lots: FL }).length === 0 && freeLots(null, { lots: FL }).length === 0);
  // A good lat with a bad lon must stop too: past the guard, NaN > maxM is false and every lot comes back at NaN metres.
  check('freeLots: a bad lon alone -> []', freeLots({ lat: near.lat, lon: NaN }, { lots: FL }, SAT_NOON).length === 0 && freeLots({ lat: near.lat, lon: 'x' }, { lots: FL }, SAT_NOON).length === 0);
  // freeNext: when nothing is free, say when something will be (10 am weekday -> 4 pm).
  const n10 = freeNext(near, { lots: FL }, MON_10AM);
  check('freeNext: weekday 10 am -> 4 pm today, both in-range lots, nearest first',
    n10?.label === '4 pm today' && +n10.at === Date.parse('2026-10-26T23:00:00Z') && n10.count === 2 && n10.rows.map(r => r.lot).join() === 'Close C,Garage', JSON.stringify(n10));
  check('freeNext: the rows are read at that hour (C permit then waits for tomorrow 6 am)', n10?.rows[0].text === 'not enforced until tomorrow 6 am');
  check('freeNext: 3:00 pm sharp is one hour off, not two', freeNext(near, { lots: FL }, at('2026-10-26T22:00:00Z'))?.label === '4 pm today');
  check('freeNext: 3:59 pm still says 4 pm', +freeNext(near, { lots: FL }, at('2026-10-26T22:59:59Z'))?.at === Date.parse('2026-10-26T23:00:00Z'));
  check('freeNext: null while something is free', freeNext(near, { lots: FL }, SAT_NOON) === null && freeNext(near, { lots: FL }, MON_7AM) === null);
  check('freeNext: limit and count are separate', (r => r?.rows.length === 1 && r.count === 2)(freeNext(near, { lots: FL }, MON_10AM, { limit: 1 })));
  check('freeNext: nothing within withinH -> null', freeNext(near, { lots: FL }, MON_10AM, { withinH: 5 }) === null && freeNext(near, { lots: FL }, MON_10AM, { withinH: 6 }) !== null);
  check('freeNext: off campus -> null', freeNext({ lat: 37.0, lon: -122.0 }, { lots: FL }, MON_10AM) === null);
  check('freeNext: an Oval-only lot at 5 pm frees at 6 pm', freeNext(near, { lots: [['O', 'Oval', [sq(37.4302, -122.1702)]]] }, MON_5PM)?.label === '6 pm today');
  // The Wednesday before Thanksgiving: free from 4 pm, and the row says until Monday.
  const wedTg = freeNext(near, { lots: FL }, at('2026-11-25T18:00:00Z'));
  check('freeNext: Wed before Thanksgiving frees at 4 pm until Mon 6 am', wedTg?.label === '4 pm today' && wedTg.rows[0].text === 'not enforced until Mon 6 am', JSON.stringify(wedTg?.rows[0]));
  const realNext = freeNext({ lat: 37.4275, lon: -122.1697 }, real, MON_10AM);
  check('freeNext: real data from the Quad at 10 am frees at 4 pm, several lots', realNext?.label === '4 pm today' && realNext.count >= 5 && realNext.rows.length === 5);
  // freeNext's OWN default maxM, not freeLots' -- the same 1.5 km edge as the freeLots test
  // below, reached without passing maxM, so a changed default shows up here.
  const fnBox = (q, d = 0.0002) => [[q.lat - d, q.lon - d], [q.lat - d, q.lon + d], [q.lat + d, q.lon + d], [q.lat + d, q.lon - d]];
  const farLot = [['C', 'Out', [fnBox(offset(near, 1500.5, 0))]]];
  const nearLot = [['C', 'In', [fnBox(offset(near, 1499.5, 0))]]];
  check('freeNext: the default 1.5 km applies here too -- 1500.5 m out, 1499.5 m in',
    freeNext(near, { lots: farLot, shared: [] }, MON_10AM) === null
    && freeNext(near, { lots: farLot, shared: [] }, MON_10AM, { maxM: 1501 })?.label === '4 pm today'
    && freeNext(near, { lots: nearLot, shared: [] }, MON_10AM)?.label === '4 pm today');
  // Why freeNext's label is always "<h> today" on the shipped data, and why that matters:
  // every rule freeLots can reach (permit 6-16, Oval 6-18, visitor 8-16) lapses before
  // midnight, so the first free hour is always the same Stanford day. The 'tomorrow' and
  // weekday arms of the label are therefore unreachable -- and so UNTESTED, which is why
  // mutating them survives. One context per mapped rule, not just the real map: with only
  // the real map a single overnight rule stays hidden, because some other lot nearby is
  // still free at night. Measured 2026-12-01 against a copy of zone.js: control 'today'
  // only; permit, Oval or visitor pushed past midnight ON ITS OWN each adds 'tomorrow'.
  {
    const oneLot = t => ({ lots: [[t, t, [fnBox(near)]]], shared: [] });
    const ctxs = [oneLot('C'), oneLot('O'), oneLot('V'), real];
    const labels = new Set();
    for (const ctx of ctxs) for (let d = 0; d < 14; d++) for (let hh = 0; hh < 24; hh++) {
      const t = new Date(Date.parse('2026-11-23T08:00:00Z') + d * 864e5 + hh * 36e5);
      const r = freeNext(near, ctx, t); if (r) labels.add(r.label.replace(/^\d+ (am|pm) /, ''));
    }
    check('freeNext: every answer is same-day, so the tomorrow/weekday arms are dead code',
      labels.size === 1 && labels.has('today'), [...labels].sort().join());
  }
  check('freeLots: limit caps the list', freeLots(near, { lots: FL }, SAT_NOON, { limit: 1 }).length === 1);
  const quad = { lat: 37.4275, lon: -122.1697 };
  const realSat = freeLots(quad, real, SAT_NOON);
  check('real data: Saturday noon at the Quad finds 5 free lots, all within 1.5 km',
    realSat.length === 5 && realSat.every(r => r.m <= 1500) && realSat.every((r, i, a) => !i || a[i - 1].m <= r.m));
  check('real data: Monday 10 am at the Quad finds none', freeLots(quad, real, MON_10AM).length === 0);
  check('real data: Palo Alto airport finds none, and no lot in range', freeLots({ lat: 37.4611, lon: -122.1150 }, real, SAT_NOON).nearby === 0);

  // Holidays: "enforcement remains as posted, including winter closure, except on university
  // holidays". PST is UTC-8 from Nov 1.
  const THANKS_10AM = at('2026-11-26T18:00:00Z'), THANKS_5PM = at('2026-11-27T01:00:00Z'),
    BLACKFRI = at('2026-11-27T18:00:00Z'), WED_BEFORE_5PM = at('2026-11-26T01:00:00Z'),
    CLOSURE_TUE = at('2026-12-22T18:00:00Z'), DEC23_5PM = at('2026-12-24T01:00:00Z'),
    XMAS = at('2026-12-25T18:00:00Z'), NYE_5PM = at('2027-01-01T01:00:00Z'),
    THANKS_2028 = at('2028-11-23T18:00:00Z');
  check('stanfordClock: carries the Stanford date, not the UTC one', stanfordClock(WED_BEFORE_5PM).ymd === '2026-11-25');
  check('holiday: Thanksgiving 10 am, permit is off until Mon 6 am and says why',
    ruleNow(P, stanfordClock(THANKS_10AM)).on === false
    && ruleNow(P, stanfordClock(THANKS_10AM)).text === 'not enforced until Mon 6 am (university holiday)');
  check('holiday: Oval and visitor are lifted too', !ruleNow(RULES.oval, stanfordClock(THANKS_10AM)).on && !ruleNow(RULES.visitor, stanfordClock(BLACKFRI)).on);
  // visitorLate is the FOURTH rule carrying `holidays: true`, and the line above checked the
  // other three. Dropping its flag changed what the page says and nothing caught it
  // (mutwatch, 2026-12-02). The posted policy makes no distinction -- holidayNote itself
  // promises "permit, Oval and visitor parking not enforced today" -- so the 6 am-6 pm
  // visitor lots have to be lifted exactly like the 8 am-4 pm ones. Checked through the lot
  // a reader actually opens, not just the rule, so the LOT_RULES mapping is in the path too.
  check('holiday: the 6 am-6 pm visitor lots are lifted as well',
    !ruleNow(RULES.visitorLate, stanfordClock(THANKS_10AM)).on
    && ruleNow(RULES.visitorLate, stanfordClock(THANKS_10AM)).text === 'not enforced until Mon 6 am (university holiday)',
    JSON.stringify(ruleNow(RULES.visitorLate, stanfordClock(THANKS_10AM))));
  check('holiday: ...so the LKSC lot reads as free on Thanksgiving, not enforced until 6 pm',
    zoneLine(zoneAt(lksc, real), THANKS_10AM) === 'visitor · not enforced until Mon 6 am (university holiday)',
    zoneLine(zoneAt(lksc, real), THANKS_10AM));
  check('holiday: the day before skips Thu+Fri to Mon, with no holiday tag today',
    ruleNow(P, stanfordClock(WED_BEFORE_5PM)).text === 'not enforced until Mon 6 am');
  check('holiday: hoursFree Wed 5 pm before Thanksgiving is 109 h (to Mon 6 am)', hoursFree(P, stanfordClock(WED_BEFORE_5PM)) === 109);
  check('holiday: shared and resident lots keep their hours', ruleNow(RULES.evening, stanfordClock(THANKS_5PM)).on && ruleNow(RULES.always, stanfordClock(THANKS_10AM)).on);
  check('holiday: winter closure is NOT a holiday (the 2019 r/stanford question)', ruleNow(P, stanfordClock(CLOSURE_TUE)).text === 'enforced until 4 pm');
  check('holiday: Dec 23 5 pm skips Dec 24-25 to Mon 6 am', ruleNow(P, stanfordClock(DEC23_5PM)).text === 'not enforced until Mon 6 am');
  check('holiday: Dec 31 5 pm skips Jan 1 to Mon 6 am', ruleNow(P, stanfordClock(NYE_5PM)).text === 'not enforced until Mon 6 am');
  check('holiday: past the published list it says enforced (safe)', ruleNow(P, stanfordClock(THANKS_2028)).on === true);
  check('holiday: a clock with no date has no holidays', ruleNow(P, { day: 4, hour: 10 }).on === true);
  check('holiday: zoneLine on Thanksgiving', zoneLine({ types: 'C', lot: 'x' }, THANKS_10AM) === 'C permit · not enforced until Mon 6 am (university holiday)');
  const ft = freeLots(near, { lots: FL }, THANKS_10AM);
  check('holiday: freeLots on Thanksgiving 10 am lists what Monday 10 am does not',
    ft.map(r => r.lot).join() === 'Close C,Garage' && ft[1].kind === 'visitor');
  check('holiday: real data, the Quad on Thanksgiving 10 am finds 5 free lots', freeLots(quad, real, THANKS_10AM).length === 5);
  check('holidayNote: Thanksgiving', holidayNote(THANKS_10AM) === 'Thanksgiving: permit, Oval and visitor parking not enforced today');
  check('holidayNote: the Friday after', holidayNote(BLACKFRI) === 'The Friday after Thanksgiving: permit, Oval and visitor parking not enforced today');
  check('holidayNote: Christmas', holidayNote(XMAS).startsWith('The winter holiday: '));
  check('holidayNote: closure names the holidays inside it',
    holidayNote(CLOSURE_TUE) === 'Winter closure: enforced as posted, except university holidays Dec 24, Dec 25 and Jan 1');
  check('holidayNote: an ordinary day is null', holidayNote(MON_10AM) === null && holidayNote(SAT_NOON) === null);
  // Mutation-audit, 2026-10-26: the checks above never stood on a boundary (6:00 sharp,
  // 4 pm sharp, 2 am sharp), never asked about Thursday or Sunday, and only tested inRing
  // on a rectangle, whose crossing formula is constant. Each line below killed a survivor.
  const T = iso => stanfordClock(at(iso));
  check('boundary: permit is on at 6:00 sharp, off at 4:00 pm sharp',
    ruleNow(P, T('2026-10-26T13:00:00Z')).text === 'enforced until 4 pm'
    && ruleNow(P, T('2026-10-26T23:00:00Z')).text === 'not enforced until tomorrow 6 am');
  check('boundary: overnight rule is off at 2:00 am sharp, and on (not just labelled) at 1 am',
    ruleNow(RULES.evening, T('2026-10-27T09:00:00Z')).on === false && ruleNow(RULES.evening, stanfordClock(TUE_1AM)).on === true);
  check('boundary: Oval on at 6:30 am, off at 6:30 pm; visitor off at 4:30 pm',
    ruleNow(RULES.oval, T('2026-10-26T13:30:00Z')).on && ruleNow(RULES.oval, T('2026-10-27T01:30:00Z')).text === 'not enforced until tomorrow 6 am'
    && ruleNow(RULES.visitor, T('2026-10-26T23:30:00Z')).text === 'not enforced until tomorrow 8 am');
  const week = ['2026-10-25', '2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31'];
  check('every day: permit on 10 am Mon-Fri only',
    week.map(d => ruleNow(P, T(d + 'T17:00:00Z')).on ? 1 : 0).join('') === '0111110');
  check('every day: the evening rule is on at 5 pm all seven days, and runs past midnight into each',
    ['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01'].every(d => ruleNow(RULES.evening, T(d + 'T00:00:00Z')).on)
    && week.every(d => ruleNow(RULES.evening, T(d + 'T08:00:00Z')).on));
  check('weekday math: Saturday before MLK Day waits for Tuesday', ruleNow(P, T('2026-01-17T20:00:00Z')).text === 'not enforced until Tue 6 am'
    && hoursFree(P, T('2026-01-17T20:00:00Z')) === 66);
  check('hoursFree: 5 am Monday is 1 h, not 25', hoursFree(P, stanfordClock(MON_5AM)) === 1);
  const friNight = { label: 'x', days: [5], from: 20, to: 26 };
  check('overnight rule that starts Friday is on at 1 am Saturday, off at 1 am Friday',
    ruleNow(friNight, T('2026-10-31T08:00:00Z')).on === true && ruleNow(friNight, T('2026-10-30T08:00:00Z')).on === false);
  check('a once-a-week rule a week out names the date, not the weekday',
    ruleNow({ label: 'x', days: [1], from: 6, to: 16 }, stanfordClock(MON_5PM)).text === 'not enforced until Nov 2 6 am');
  check('a rule with no days is never on and never free-until',
    JSON.stringify(ruleNow({ label: 'x', days: [], from: 6, to: 16 }, stanfordClock(MON_5PM))) === '{"on":false,"text":"not enforced"}'
    && hoursFree({ label: 'x', days: [], from: 6, to: 16 }, stanfordClock(MON_5PM)) === Infinity);
  const tri = [[37.4200, -122.1700], [37.4200, -122.1600], [37.4300, -122.1700]];   // hypotenuse lat = 37.43 - (lon + 122.17)
  const zt = { markers: [], lots: [['C', 'Tri', [tri]]], shared: [] };
  check('zoneAt: a slanted lot edge is honoured on both sides',
    zoneAt({ lat: 37.4270, lon: -122.1680 }, zt)?.lot === 'Tri' && zoneAt({ lat: 37.4290, lon: -122.1680 }, zt) === null
    && zoneAt({ lat: 37.4210, lon: -122.1620 }, zt)?.lot === 'Tri' && zoneAt({ lat: 37.4210, lon: -122.1595 }, zt) === null);
  // On a vertex's exact meridian the crossing test must stay half-open: '>=' on either side
  // made every point due south of a real lot read as inside it (found by a grid sweep).
  check('zoneAt: a point on a vertex\'s meridian, outside the lot, is outside',
    [-122.1700, -122.1600].every(o => zoneAt({ lat: 37.4100, lon: o }, zt) === null && zoneAt({ lat: 37.4400, lon: o }, zt) === null));
  const m0 = { lat: 37.4000, lon: -122.1600 };
  const zm = { markers: [[m0.lat, m0.lon, 'C']], lots: [], shared: [] };
  check('zoneAt: street markers count to 40 m and no further', zoneAt(offset(m0, 39.5, 90), zm)?.types === 'C' && zoneAt(offset(m0, 40.5, 90), zm) === null);
  // Literal radii: reading s.r back out of SHARED would move with a mutated table.
  check('zoneAt: each shared lot\'s radius is the published one (90, 60, 70, 80 m)',
    SHARED.length === 4 && [90, 60, 70, 80].every((r, i) => zoneAt(offset(SHARED[i], r - 0.5, 0), { markers: [], lots: [] })?.shared === SHARED[i]
      && zoneAt(offset(SHARED[i], r + 0.5, 0), { markers: [], lots: [], shared: [SHARED[i]] }) === null));
  check('zoneLine: the Blackwelder lot reads the C-evening rule',
    zoneLine(zoneAt(SHARED[0], { markers: [], lots: [] }), MON_5PM) === "Blackwelder / EVGR-A shared lot · 'C' enforced until 2 am");
  const box = (q, d = 0.0002) => [[q.lat - d, q.lon - d], [q.lat - d, q.lon + d], [q.lat + d, q.lon + d], [q.lat + d, q.lon - d]];
  const edge = freeLots(near, { lots: [['C', 'In', [box(offset(near, 1499.5, 0))]], ['C', 'Out', [box(offset(near, 1500.5, 0))]]], shared: [] }, SAT_NOON);
  check('freeLots: 1.5 km means 1499.5 m in, 1500.5 m out', edge.map(r => r.lot).join() === 'In' && edge.nearby === 1);
  const six = [600, 100, 500, 200, 400, 300].map(mm => ['C', 'L' + mm, [box(offset(near, mm, 0))]]);
  check('freeLots: the default list is 5 long, nearest first from scrambled input',
    freeLots(near, { lots: six, shared: [] }, SAT_NOON).map(r => r.lot).join() === 'L100,L200,L300,L400,L500');
  check('freeLots: a permit-only multi-type lot names its permit letters',
    freeLots(near, { lots: [['ACT', 'Mixed', [box(offset(near, 50, 0))]]], shared: [] }, SAT_NOON)[0]?.kind === 'A/C permit');
  check('holidayNote: first day of the closure is a closure day', holidayNote(at('2026-12-21T18:00:00Z')).startsWith('Winter closure:'));
  check('holidayNote: two holidays read "X and Y", none reads nothing',
    holidayNote(CLOSURE_TUE, { closures: [['2026-12-21', '2026-12-31']] }) === 'Winter closure: enforced as posted, except university holidays Dec 24 and Dec 25'
    && holidayNote(CLOSURE_TUE, { closures: [['2026-12-21', '2026-12-24']] }) === 'Winter closure: enforced as posted, except university holidays Dec 24'
    && holidayNote(CLOSURE_TUE, { closures: [['2026-12-21', '2026-12-23']] }) === 'Winter closure: enforced as posted');
  check('holidayNote: a closure includes its last day and a holiday on its first',
    holidayNote(at('2026-12-23T18:00:00Z'), { closures: [['2026-12-21', '2026-12-23']] }) === 'Winter closure: enforced as posted'
    && holidayNote(at('2026-12-28T18:00:00Z'), { closures: [['2026-12-24', '2026-12-31']] }) === 'Winter closure: enforced as posted, except university holidays Dec 24 and Dec 25');
  check('overnight: a rule ending at 1 am is on at 0:30',
    ruleNow({ label: 'x', days: [0, 1, 2, 3, 4, 5, 6], from: 20, to: 25 }, T('2026-10-27T07:30:00Z')).on === true);
  check('overnight: a holiday-lifted night rule stays lifted past midnight, and only that night',
    ruleNow({ label: 'x', days: [1, 2, 3, 4, 5], from: 20, to: 26, holidays: true }, T('2026-11-27T09:00:00Z')).on === false
    && ruleNow({ label: 'x', days: [1, 2, 3, 4, 5], from: 20, to: 26, holidays: true }, T('2026-11-26T09:00:00Z')).on === true);
  check('HOLIDAYS: 20 dates, all valid, all weekdays', HOLIDAYS.size === 20
    && [...HOLIDAYS.keys()].every(d => { const w = new Date(d + 'T12:00:00Z').getUTCDay(); return w >= 1 && w <= 5; }));
}

// The page: guiding must steer without feeding the detector (a walk back to the car pushed
// into it could record a false park over the real one), and it starts on opening.
{
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
  const body = html.match(/function startGuide\([^)]*\)\{([\s\S]*?)\n\}/)?.[1] ?? '';
  check('page: startGuide sets the position and repaints', /here\s*=/.test(body) && /paint\(\)/.test(body));
  check('page: startGuide never feeds the detector', body !== '' && !/det\./.test(body));
  check('page: a saved spot starts guiding on open when location is allowed',
    /permissions\.query\(\{name:'geolocation'\}\)[\s\S]{0,80}'granted'\) startGuide\(/.test(html));
  check('page: the guide button exists and is wired', /id="btn-guide"/.test(html) && /\$\('btn-guide'\)\.onclick/.test(html));
}

// One release at a time: every module import is pinned to the service worker's VERSION,
// or an updated index.html is handed an old cached module and dies on its first open.
{
  const { readFileSync } = await import('node:fs');
  const rd = f => readFileSync(new URL('./' + f, import.meta.url), 'utf8');
  const sw = rd('sw.js'), ver = sw.match(/const VERSION = '([^']+)'/)?.[1];
  const imports = ['index.html', 'zone.js', 'zones.js', 'landmarks.js', 'detector.js']
    .flatMap(f => [...rd(f).matchAll(/from '(\.\/[^']+)'/g)].map(m => `${f}: ${m[1]}`));
  const bare = imports.filter(i => !i.endsWith(`?v=${ver}'`.slice(0, -1)));
  check('modules: every relative import carries ?v=<sw VERSION>', ver && imports.length >= 5 && bare.length === 0,
    bare.join(', ') || `${imports.length} imports`);
  check('modules: the worker precaches the versioned module URLs', /\.map\(u => `\$\{u\}\?v=\$\{VERSION\}`\)/.test(sw) && /\.\.\.MODS/.test(sw));
  check('modules: install fetches past the HTTP cache', /cache: 'reload'/.test(sw));
  // Nothing else here loads sw.js; a stray paren once left it unparseable, so no new
  // worker ever installed and phones kept the old release's cache.
  const { Script } = await import('node:vm');
  let swErr = ''; try { new Script(sw, { filename: 'sw.js' }); } catch (e) { swErr = e.message; }
  check('sw.js parses', swErr === '', swErr);
}

console.log('\n13. fix timestamps the clock disagrees with (WebKit microseconds, 2026-11-17)');
{
  const now = 1_794_936_389_427;
  check('a sane stamp is kept (the fix time, not the arrival time)', fixTime({ timestamp: now - 1200 }, now) === now - 1200);
  check('a microsecond stamp falls back to the clock', fixTime({ timestamp: 1_794_936_388_419_000 }, now) === now);
  check('a stamp in seconds falls back to the clock', fixTime({ timestamp: 1_794_936_388 }, now) === now);
  check('missing / NaN stamps fall back to the clock', fixTime({}, now) === now && fixTime({ timestamp: NaN }, now) === now && fixTime(null, now) === now);
  check('5 min of skew is tolerated, a ms more is not',
    fixTime({ timestamp: now - 300_000 }, now) === now - 300_000 && fixTime({ timestamp: now + 300_001 }, now) === now);
  // The whole trip of test 1 with every stamp in microseconds, as WebKit sends it: through
  // fixTime the park is still found; with raw stamps each 1 s step reads as a 16 min hole.
  const f = trace([{ speed: 13, seconds: 300, bearing: 90 }, { speed: 0, seconds: 30 }, { speed: 1.4, seconds: 120, bearing: 0 }]);
  const via = g => run(f.map(p => ({ ...p, t: g({ timestamp: p.t * 1000 }, p.t) }))).parks.length;
  check('a microsecond-stamped trip is still detected through fixTime', via(fixTime) === 1, `got ${via(fixTime)}`);
  check('... and raw microsecond stamps would have missed it (the control)', via(pos => pos.timestamp) === 0);
  // The page must use it everywhere it reads a fix time.
  const html = (await import('node:fs')).readFileSync(new URL('./index.html', import.meta.url), 'utf8');
  check('index.html never reads pos.timestamp directly', !/\bpos\.timestamp\b/.test(html) && (html.match(/fixTime\(pos\)/g) || []).length >= 2);
}

console.log('\n14. a stop still waiting on the walk-away rule can be kept (settle, 2026-11-20)');
{
  // Drive, stop, 10 m on foot: a candidate is open but not confirmed (needs 25 m and 75 s).
  const f = trace([{ speed: 13, seconds: 120, bearing: 90 }, { speed: 0, seconds: 20 }, { speed: 1.25, seconds: 8, bearing: 0 }]);
  const { d, events, parks } = run(f);
  const stop = d.candidate?.fix;
  check('setup: candidate open, nothing confirmed', stop && parks.length === 0);
  const got = d.settle(f.at(-1).t + 500);
  const ev = events.at(-1);
  check('settle saves the stop point, not where you stand',
    got && got.lat === stop.lat && got.lon === stop.lon && haversine(got, f.at(-1)) > 5);
  check('settle keeps time, mode and accuracy of the stop', got.atMs === stop.t && got.mode === 'car' && got.accuracy === 10 && got.confirmedAtMs === f.at(-1).t + 500);
  check('settle marks itself: walkedAwayM null, settledAwayM is the distance so far',
    got.walkedAwayM === null && got.settledAwayM === Math.round(haversine(stop, f.at(-1))) && got.settledAwayM >= 9);
  // settledAwayM is ROUNDED, and this trace's 10.0 m walk floors to the same metre, so neither
  // the line above nor any other case could tell round from floor. 1.4 m/s for 9 s is 12.6 m.
  {
    const w = trace([{ speed: 13, seconds: 120, bearing: 90 }, { speed: 0, seconds: 20 }, { speed: 1.4, seconds: 9, bearing: 0 }]);
    const r = run(w);
    check('setup: the 12.6 m walk also leaves a candidate, not a confirmed park', r.d.candidate && r.parks.length === 0);
    const s13 = r.d.settle(w.at(-1).t + 500);
    check('settle rounds the distance it saves: 12.6 m is 13, not 12', s13.settledAwayM === 13, String(s13.settledAwayM));
  }
  // Its confirmed-park twin, walkedAwayM, is rounded too and was equally unobserved: a park
  // confirms on the FIRST fix past walkAwayM (25 m), so the distance saved is 25 plus a fraction
  // of one step, and at 1.4 m/s that is 25.2 -- the same metre either way. 1.35 m/s crosses at
  // 25.65, which is 26 rounded and 25 truncated.
  {
    const w = trace([{ speed: 13, seconds: 120, bearing: 90 }, { speed: 0, seconds: 80 }, { speed: 1.35, seconds: 20, bearing: 0 }]);
    const r = run(w);
    check('a park confirms after 80 s stopped and 25 m walked', r.parks.length === 1, String(r.parks.length));
    check('park rounds how far you walked: 25.65 m is 26, not 25', r.parks[0].at.walkedAwayM === 26, String(r.parks[0].at.walkedAwayM));
  }
  {
    const x = new ParkingDetector({}, e => { if (e.type === 'park') seen = x.candidate; });
    let seen = 'unset'; for (const p of f) x.push(p); x.settle(f.at(-1).t + 1);
    check('settle has closed the candidate by the time its park event is heard', seen === null, String(seen));
  }
  check('settle emits one park event flagged settled', ev.type === 'park' && ev.settled === true && ev.at === got && events.filter(e => e.type === 'park').length === 1);
  check('settle closes the candidate and becomes the parked spot', d.candidate === null && d.parked === got);
  check('a second settle finds nothing to keep', d.settle(f.at(-1).t + 900) === null);
  // Settling clears the drive, so the rest of the walk cannot confirm the same stop again.
  for (const p of trace([{ speed: 1.4, seconds: 120, bearing: 0 }]).map(p => ({ ...p, t: p.t + 200_000 }))) d.push(p);
  check('... and walking on does not record that stop a second time', events.filter(e => e.type === 'park').length === 1);
  const fresh = new ParkingDetector({}, () => {});
  check('settle with no candidate is null and leaves parked alone', fresh.settle(1) === null && fresh.parked === null);
  check('settle on a fresh-stopped detector with no fixes still works', (() => {
    const x = new ParkingDetector({}, () => {}); x.candidate = { fix: { lat: 1, lon: 2, t: 5 }, atMs: 5, mode: 'bike' };
    const r = x.settle(9); return r.settledAwayM === 0 && r.accuracy === null && r.mode === 'bike'; })());
  // The page: Stop tracking keeps an open stop, and the card shows it while it waits.
  const html = (await import('node:fs')).readFileSync(new URL('./index.html', import.meta.url), 'utf8');
  const stopBody = html.match(/function stopTracking\(\)\{([\s\S]*?)\n\}/)?.[1] ?? '';
  check('page: stopTracking settles an open stop before the watch is dropped',
    /det\.settle\(/.test(stopBody) && stopBody.indexOf('det.settle(') < stopBody.indexOf('watchId = null'));
  check('page: the pending box, its save button, and paint() repaints it',
    /id="pending"/.test(html) && /\$\('btn-settle'\)\.onclick = \(\) => \{[^}]*if \(det\.settle\(/.test(html) && /function paint\(\)\{\n  paintPending\(\);/.test(html));
}

console.log('\n15. a falsy-but-real accuracy survives, and the drive state is cleared (2026-11-21)');
{
  // `accuracy ?? null` and `accuracy || null` differ on exactly one input: 0. Section 14
  // tested 10 and undefined, so both spellings passed, and the mutation sat ACCEPTED as a
  // "measured equivalent" on BOTH lines that carry it. It is not equivalent: index.html's
  // `p.accuracy != null ? ±… : null` renders 0 as "±0 m fix" and null as nothing.
  const z = (ps) => ps.map((p) => ({ ...p, accuracy: 0 }));
  const f = z(trace([{ speed: 13, seconds: 120, bearing: 90 }, { speed: 0, seconds: 20 }, { speed: 1.25, seconds: 8, bearing: 0 }]));
  const { d } = run(f);
  check('setup: the open candidate carries an accuracy of 0', d.candidate && d.candidate.fix.accuracy === 0);
  check('settle keeps an accuracy of 0 instead of losing it to null', d.settle(f.at(-1).t + 1).accuracy === 0);
  // The same expression one method up, on the path where the walk-away rule confirms by itself.
  // The walk is slow on purpose: the clear happens AFTER the park event and the walking fixes
  // raise the peak again straight away, so a 1.3 m/s walk hides `0 -> 1` behind Math.max.
  const g = z(trace([{ speed: 13, seconds: 120, bearing: 90 }, { speed: 0, seconds: 20 }, { speed: 0.5, seconds: 90, bearing: 0 }]));
  let peakAtPark = null;
  const r = run(g);
  check('setup: the walk-away rule confirmed a park on its own', r.parks.length === 1);
  check('a confirmed park keeps an accuracy of 0 too', r.d.parked.accuracy === 0);
  // peakSpeed is set to 0 in three places and nothing asserted it, so `0 -> 1` survived at
  // all three. It is what decides the car/bike verdict of the NEXT stop.
  check('a fresh detector has no peak speed', new ParkingDetector().peakSpeed === 0);
  check('reset clears the peak speed of the drive before it', (() => {
    const x = new ParkingDetector(); for (const p of f) x.push(p); x.reset(); return x.peakSpeed === 0; })());
  {
    const x = new ParkingDetector({}, (e) => { if (e.type === 'park' && peakAtPark === null) peakAtPark = x.peakSpeed; });
    for (const q of g) x.push(q);
    check('setup: the drive peak reached the park verdict', peakAtPark > 12, String(peakAtPark));
    check('a confirmed park drops the drive peak, so the next stop is judged on its own drive',
      x.peakSpeed < 1 && x.peakSpeed > 0, String(x.peakSpeed));
  }
  check('settle clears the peak speed too', d.peakSpeed === 0);
}

console.log('\n15. a stop voided by a data hole is kept as unconfirmed, never auto-saved (2026-11-22)');
{
  // The phone locks at the stop (a page's location stops with the screen); 20 min later
  // it wakes 300 m away on foot. 3c pins that this is not a park; here, what is left of it.
  const hole = (after = []) => {
    const f = trace([{ speed: 13, seconds: 300, bearing: 90 }, { speed: 0, seconds: 30 }]);
    const last = f.at(-1), far = offset(last, 300, 45);
    f.push({ ...far, t: last.t + 20 * 60_000, accuracy: 10, speed: 1.4 });
    f.push({ ...far, t: last.t + 21 * 60_000, accuracy: 10, speed: 1.4 });
    for (const [s, v] of after) f.push({ ...offset(far, v * s, 0), t: last.t + 21 * 60_000 + s * 1000, accuracy: 10, speed: v });
    return { f, ...run(f) };
  };
  const { d, events, parks } = hole();
  const stop = events.find(e => e.type === 'candidate')?.at.fix;
  check('setup: no park across the hole, the candidate closed', parks.length === 0 && d.candidate === null && stop);
  check('the voided stop is kept as unconfirmed, at the stop point',
    d.unconfirmed && d.unconfirmed.fix === stop && d.unconfirmed.mode === 'car', JSON.stringify(d.unconfirmed));
  check('... with the length of the hole', d.unconfirmed?.gapMs >= 20 * 60_000 && d.unconfirmed?.gapMs < 21 * 60_000, String(d.unconfirmed?.gapMs));
  check('the gap cancel event carries it', events.some(e => e.type === 'cancel' && e.unconfirmed === d.unconfirmed));
  check('nothing was saved on its own', d.parked === null);
  const got = d.settle(d.fixes.at(-1).t + 1000);
  check('settle keeps the unconfirmed stop at the stop point, not where you stand',
    got && got.lat === stop.lat && got.lon === stop.lon && got.atMs === stop.t, JSON.stringify(got));
  check('... flagged with its gap, 300 m from you', got?.gapMs === d.parked?.gapMs && got.gapMs >= 20 * 60_000 && Math.abs(got.settledAwayM - 300) <= 2, JSON.stringify(got));
  check('... and is then gone', d.unconfirmed === null);
  const x = hole().d;
  check('dismiss drops it and says so; a second dismiss has nothing', x.dismiss() === true && x.unconfirmed === null && x.dismiss() === false && x.parked === null);
  check('a settled ordinary candidate has no gap', run(trace([{ speed: 13, seconds: 120 }, { speed: 0, seconds: 20 }])).d.settle(T0 + 999_999)?.gapMs === null);
  // Driving again after the hole: you are in the car, so the old stop is not where it is.
  const drove = hole(Array.from({ length: 40 }, (_, i) => [i + 1, 13])).d;
  check('a real drive after the hole drops it', drove.unconfirmed === null);
  const blip = hole(Array.from({ length: 10 }, (_, i) => [i + 1, 13])).d;
  check('... but 10 s of vehicular speed (under minMovingMs) does not', blip.unconfirmed !== null);
  const parkedAgain = hole([...Array.from({ length: 40 }, (_, i) => [i + 1, 13]), ...Array.from({ length: 6 }, (_, i) => [41 + i, 0]), ...Array.from({ length: 120 }, (_, i) => [47 + i, 1.4])]);
  check('setup: a new drive after the hole parks on its own', parkedAgain.parks.length === 1);
  check('... and leaves no stale unconfirmed stop', parkedAgain.d.unconfirmed === null);
}

console.log('\n16. the two boundaries section 15 straddled but never stood on (2026-11-23)');
{
  // bin/mutwatch had `>= -> >` on the minMovingMs test and `60000 -> 60001` on the rendered
  // gap as survivors. Section 15 drives 40 s and blips 10 s -- either side of minMovingMs,
  // never ON it -- and checks gapMs in milliseconds, never the string a person reads. Both
  // mutants are real defects, not equivalents: /60001 turns a 15.5 min hole into "15 min".
  const holeOf = (gapMs, after = []) => {
    const f = trace([{ speed: 13, seconds: 300, bearing: 90 }, { speed: 0, seconds: 30 }]);
    const last = f.at(-1), far = offset(last, 300, 45);
    f.push({ ...far, t: last.t + gapMs, accuracy: 10, speed: 1.4 });
    for (const [s, v] of after) f.push({ ...offset(far, v * s, 0), t: last.t + gapMs + s * 1000, accuracy: 10, speed: v });
    return run(f);
  };
  const minsIn = (gapMs) => holeOf(gapMs).events.find(e => e.type === 'cancel' && /gap of/.test(e.reason))?.reason;
  // Math.round is half-UP, so a hole of exactly 15.5 min reads 16, and 20.5 reads 21.
  check('a 15.5 min hole reads "16 min", not 15', minsIn(930_000) === 'gap of 16 min in fixes — cannot vouch for it', String(minsIn(930_000)));
  check('a 20.5 min hole reads "21 min", not 20', minsIn(1_230_000) === 'gap of 21 min in fixes — cannot vouch for it', String(minsIn(1_230_000)));
  check('a 16 min hole still reads "16 min"', minsIn(960_000) === 'gap of 16 min in fixes — cannot vouch for it', String(minsIn(960_000)));

  // Resuming vehicular motion drops the unconfirmed stop the moment the drive has lasted
  // minMovingMs -- exactly that, not a fix later. Asserted as the property rather than as a
  // magic fix count: find the first drive length that clears it, then show the fix that did
  // sits exactly minMovingMs after movingSinceMs. Under `>` the clearing fix is one second
  // late and that equality fails, which is the whole point.
  let cleared = null;
  for (let nAfter = 1; nAfter <= 60 && cleared === null; nAfter++) {
    const d = holeOf(20 * 60_000, Array.from({ length: nAfter }, (_, i) => [i + 1, 13])).d;
    if (d.unconfirmed === null) cleared = { nAfter, d };
  }
  check('setup: driving again after the hole does eventually clear it', cleared !== null);
  check('the fix that cleared it sits exactly minMovingMs after the drive began',
    cleared && cleared.d.fixes.at(-1).t - cleared.d.movingSinceMs === DEFAULTS.minMovingMs,
    cleared ? String(cleared.d.fixes.at(-1).t - cleared.d.movingSinceMs) : 'never cleared');
  const justShort = cleared && holeOf(20 * 60_000, Array.from({ length: cleared.nAfter - 1 }, (_, i) => [i + 1, 13])).d;
  check('... and one fix earlier, a second short of it, it is still there',
    justShort && justShort.unconfirmed !== null,
    justShort ? String(justShort.fixes.at(-1).t - justShort.movingSinceMs) : 'n/a');
}


// ---- cabin heat (heat.js): the paper's constants, then the edges of every comparison ----
{
  const near = (a, b, e = 1e-9) => Math.abs(a - b) < e;
  check('heat: the 60-min rise is McLaren 2005\'s 41 °F (28–49)', RISE_F.mid === 41 && RISE_F.lo === 28 && RISE_F.hi === 49);
  check('heat: 80% of the 60-min rise by 30 min, as the paper reports', near(riseFraction(30), 0.8), String(riseFraction(30)));
  check('heat: all of it at 60 min', near(riseFraction(60), 1));
  check('heat: flat after 60 min (unmeasured), not still climbing', riseFraction(61) === riseFraction(60) && riseFraction(600) === riseFraction(60));
  check('heat: still climbing at 59 min', riseFraction(59) < riseFraction(60));
  check('heat: zero at 0 min and for a clock that ran backwards', riseFraction(0) === 0 && riseFraction(-5) === 0 && riseFraction(NaN) === 0);
  const sun = { tempC: 20, cloud: 0, isDay: true };
  const e60 = cabinEstimate(sun, 60);
  check('heat: 20 °C + 41 °F of rise = 42.8 °C at 60 min', near(e60.mid, 20 + 41 * 5 / 9) && e60.sky === 'sun', String(e60.mid));
  check('heat: the rise does not depend on ambient (paper)', near(cabinEstimate({ ...sun, tempC: 30 }, 25).mid - 30, cabinEstimate(sun, 25).mid - 20));
  check('heat: lo < mid < hi', e60.lo < e60.mid && e60.mid < e60.hi);
  check(`heat: cloud exactly ${CLEAR_CLOUD}% still counts as clear`, cabinEstimate({ ...sun, cloud: CLEAR_CLOUD }, 30).sky === 'sun');
  check(`heat: cloud ${CLEAR_CLOUD + 1}% gives no number`, cabinEstimate({ ...sun, cloud: CLEAR_CLOUD + 1 }, 30).sky === 'cloud' && cabinEstimate({ ...sun, cloud: CLEAR_CLOUD + 1 }, 30).mid === undefined);
  check('heat: night gives no number even under a clear sky', cabinEstimate({ ...sun, isDay: false }, 30).sky === 'night');
  check('heat: a missing cloud value is not read as clear', cabinEstimate({ ...sun, cloud: undefined }, 30).sky === 'cloud');
  // The warning edges: hi exactly at 45 warns "could", mid exactly at 45 warns "past".
  const atHi = DEVICE_C - 49 * 5 / 9, atMid = DEVICE_C - 41 * 5 / 9;
  const L = t => heatLine(cabinEstimate({ ...sun, tempC: t }, 60));
  check('heat: hi exactly 45 °C says it COULD pass the limit', /Could pass/.test(L(atHi)), L(atHi));
  check('heat: hi just under 45 °C says nothing about devices', !/storage limit/.test(L(atHi - 0.01)), L(atHi - 0.01));
  check('heat: mid exactly 45 °C says it is PAST the limit', /Past a phone/.test(L(atMid)), L(atMid));
  check('heat: mid just under 45 °C is only "could"', /Could pass/.test(L(atMid - 0.01)), L(atMid - 0.01));
  check('heat: the sunny line shows both units and the range', /~43 °C \/ 109 °F \(36–47 °C\), outside 20 °C \/ 68 °F/.test(L(20)), L(20));
  check('heat: every line with a number says never a person or pet', /Never leave a person or pet/.test(L(20)) && /Never leave/.test(L(-10)));
  check('heat: the cloudy line names the cover and gives no cabin number', /Cloudy now \(80% cover/.test(heatLine(cabinEstimate({ ...sun, cloud: 80 }, 30))) && !/cabin is/.test(heatLine(cabinEstimate({ ...sun, cloud: 80 }, 30))));
  // Privacy: what leaves the phone is the 0.1° cell, never the spot.
  const spot = { lat: 37.42749, lon: -122.16971 };
  const u = weatherURL(spot);
  check('heat: the URL carries the 0.1° cell', u.includes('latitude=37.4&') && u.includes('longitude=-122.2&'), u);
  check('heat: the URL carries no digit of the spot past the first decimal', !/37\.42|122\.16|122\.17/.test(u), u);
  check('heat: coarse rounds, not truncates', coarse({ lat: 37.46, lon: -122.14 }).lat === 37.5 && coarse({ lat: 37.46, lon: -122.14 }).lon === -122.1);
  // Open-Meteo shape as fetched 2026-12-04 (current: {temperature_2m, cloud_cover, is_day}).
  const live = { current: { time: '2026-12-04T15:00', interval: 900, temperature_2m: 13.4, cloud_cover: 10, is_day: 1 } };
  const w = parseWeather(live);
  check('heat: parses the real Open-Meteo shape', w && w.tempC === 13.4 && w.cloud === 10 && w.isDay === true);
  check('heat: is_day 0 parses as night, not as missing', parseWeather({ current: { ...live.current, is_day: 0 } })?.isDay === false);
  check('heat: a missing field is null, not a made-up 0', parseWeather({ current: { temperature_2m: 13.4, is_day: 1 } }) === null && parseWeather(null) === null && parseWeather({}) === null);
  // Page wiring: opt-in button, footer disclosure, imports the module.
  const { readFileSync } = await import('node:fs');
  const page = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
  check('heat: the page has the opt-in button and the output line', /id="btn-heat"/.test(page) && /id="heat"/.test(page));
  check('heat: the footer discloses the Open-Meteo request', /exception, and only after you tap it/.test(page) && /open-meteo\.com/.test(page));
  check('heat: nothing fetches before the opt-in flag', /if \(!car \|\| !ok\)\{ out\.hidden = true; return; \}\n  const c = coarse/.test(page));
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
