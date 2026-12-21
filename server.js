// Hill Country motorcycle loop planner.  Run: node server.js   (after: node build.js)
// Self-check: node server.js --check
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = Number(process.env.PORT) || 5055; // not 5060: browsers block the SIP port
const HOST = process.env.HOST || '127.0.0.1'; // only this computer unless told otherwise (the Dockerfile sets 0.0.0.0)
const D = f => path.join(__dirname, 'data', f);
if (!fs.existsSync(D('graph.json'))) { console.error('No road data yet. Run: node build.js'); process.exit(1); }

const { meta: M, nodeLat, nodeLon, names, e: EC, pts: PTS } = JSON.parse(fs.readFileSync(D('graph.json'), 'utf8'));
const POIS = JSON.parse(fs.readFileSync(D('pois.json'), 'utf8'));
const demFile = fs.readFileSync(D('dem.bin'));
const DEM = new Int16Array(demFile.buffer.slice(demFile.byteOffset, demFile.byteOffset + demFile.length));
const NN = nodeLat.length, NE = EC.a.length, KX = 96534, KY = 110852, MI = 1609.34, FT = 3.28084;
const dist = (la1, lo1, la2, lo2) => Math.hypot((lo2 - lo1) * KX, (la2 - la1) * KY);
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

function ele(lat, lon) { // metres, bilinear on the ~90 m grid
  const fr = clamp((M.N - lat) * 1200, 0, M.rows - 1.001), fc = clamp((lon - M.W) * 1200, 0, M.cols - 1.001);
  const r = Math.floor(fr), c = Math.floor(fc), a = fr - r, b = fc - c, i = r * M.cols + c;
  return DEM[i] * (1 - a) * (1 - b) + DEM[i + 1] * (1 - a) * b + DEM[i + M.cols] * a * (1 - b) + DEM[i + M.cols + 1] * a * b;
}

// ---------- graph: arcs out of each junction ----------
const head = new Int32Array(NN + 1);
for (let e = 0; e < NE; e++) { if (EC.ow[e] >= 0) head[EC.a[e] + 1]++; if (EC.ow[e] <= 0) head[EC.b[e] + 1]++; }
for (let i = 0; i < NN; i++) head[i + 1] += head[i];
const NA = head[NN], arcTo = new Int32Array(NA), arcFrom = new Int32Array(NA), arcEdge = new Int32Array(NA); // arcEdge = edge*2 + (1 if travelled b->a)
{
  const fill = head.slice(0, NN);
  const add = (from, to, code) => { const i = fill[from]++; arcTo[i] = to; arcFrom[i] = from; arcEdge[i] = code; };
  for (let e = 0; e < NE; e++) { if (EC.ow[e] >= 0) add(EC.a[e], EC.b[e], e * 2); if (EC.ow[e] <= 0) add(EC.b[e], EC.a[e], e * 2 + 1); }
}
// Spatial grids (2 km cells for segment midpoints, 1 km for junctions and POIs).
const cell = (lat, lon, size) => Math.floor(lat / size) * 100000 + Math.floor((lon + 180) / size);
const bucket = (map, k, v) => { const a = map.get(k); a ? a.push(v) : map.set(k, [v]); };
const EG = 0.02, NG = 0.01, edgeGrid = new Map(), nodeGrid = new Map(), poiGrid = new Map(), midLat = new Float64Array(NE), midLon = new Float64Array(NE);
for (let e = 0; e < NE; e++) { const p = PTS[e], m = (p.length >> 2) * 2; midLat[e] = p[m]; midLon[e] = p[m + 1]; bucket(edgeGrid, cell(p[m], p[m + 1], EG), e); }
{
  const local = new Uint8Array(NN); // junctions you can actually start from (not freeway-only)
  for (let e = 0; e < NE; e++) if (EC.cls[e] > 0 && !(EC.flags[e] & 4)) local[EC.a[e]] = local[EC.b[e]] = 1;
  for (let n = 0; n < NN; n++) if (local[n]) bucket(nodeGrid, cell(nodeLat[n], nodeLon[n], NG), n);
}
POIS.forEach((p, i) => bucket(poiGrid, cell(p.lat, p.lon, NG), i));
function nearestNode(lat, lon) {
  let best = -1, bd = Infinity;
  for (let ring = 1; ring <= 6 && best < 0; ring += 2) // widen until something turns up (~1, 3, 5 km)
    for (let i = -ring; i <= ring; i++) for (let j = -ring; j <= ring; j++)
      for (const n of nodeGrid.get(cell(lat + i * NG, lon + j * NG, NG)) || []) { const d = dist(lat, lon, nodeLat[n], nodeLon[n]); if (d < bd) { bd = d; best = n; } }
  return best;
}

// ---------- what makes a road worth riding ----------
// Cost per metre = road-class base x urban penalty x surface factor / fun, plus a fixed cost per signal / stop sign.
// These numbers are the tuning knobs: calibrated by eye against known roads, not derived.
const BASE = [5, 2.5, 1.5, 1, 0.9, 1, 1.5]; // motorway, trunk, primary, secondary, tertiary, unclassified, residential
const scenicOf = e => Math.min(1, 0.45 * EC.relief[e] / 100 + 0.35 * EC.ridge[e] / 100 + 0.5 * EC.water[e] / 100) * (1 - EC.urban[e] / 100);
const twistOf = e => Math.min(1, EC.cw[e] / EC.len[e] / 0.5) * (EC.cls[e] === 6 ? 0.5 : 1); // 0..1; 0.5 weighted curve-metres per metre is as twisty as it gets here. Subdivision wiggles count half.
function costs(w) {
  const cost = new Float32Array(NE), fun = new Float32Array(NE);
  for (let e = 0; e < NE; e++) {
    const f = 1 + w.curvy * 3 * twistOf(e) + w.scenic * 1.5 * scenicOf(e) + w.hills * 1.2 * EC.relief[e] / 100;
    let m = BASE[EC.cls[e]] * (1 + 3 * EC.urban[e] / 100) / f;
    if (EC.flags[e] & 1) m *= [10, 1, 0.3][w.gravel]; else if (w.gravel === 2) m *= 1.3;
    cost[e] = EC.len[e] * m + 300 * EC.sig[e] + 40 * EC.stop[e]; // sig/stop are stored in halves: 600 m per light, 80 m per stop sign
    fun[e] = 1 / m;
  }
  // "Fun mass" per 2 km cell, used to aim loops at neighbourhoods full of good road.
  const mass = new Map();
  for (const [k, list] of edgeGrid) { let s = 0; for (const e of list) if (EC.cls[e] > 1) s += EC.len[e] * Math.max(0, fun[e] - 1); mass.set(k, s); }
  return { cost, fun, mass, reach: w.gravel === 2 ? 0.6 : 0.4, keepSpurs: w.gravel === 2 }; // gravel is sparse, so reach further for it
}
function bestVia(lat, lon, radius, C) { // the junction on the best road in the best cell within `radius` of a target point
  const span = Math.ceil(radius / (EG * KY)); let bestCell = null, bs = -1;
  for (let i = -span; i <= span; i++) for (let j = -span; j <= span; j++) {
    const la = lat + i * EG, lo = lon + j * EG, d = dist(lat, lon, la, lo); if (d > radius) continue;
    const k = cell(la, lo, EG), s = (C.mass.get(k) || 0) * (1 - 0.5 * d / radius);
    if (s > bs) { bs = s; bestCell = k; }
  }
  let be = -1, bes = -1;
  for (const e of edgeGrid.get(bestCell) || []) { const s = EC.cls[e] > 1 ? EC.len[e] * Math.max(0.01, C.fun[e] - 1) : -1; if (s > bes) { bes = s; be = e; } }
  return be < 0 ? nearestNode(lat, lon) : EC.a[be];
}

// ---------- shortest path (Dijkstra, binary heap) ----------
const dBuf = new Float64Array(NN), prev = new Int32Array(NN), hk = new Float64Array(NA + 2), hv = new Int32Array(NA + 2);
const REUSE = 5; // riding the same road twice in one loop costs 5x
function route(src, dst, cost, used) {
  if (src === dst) return [];
  dBuf.fill(Infinity); prev.fill(-1);
  let hn = 0;
  const push = (k, v) => { let i = hn++; while (i > 0) { const p = (i - 1) >> 1; if (hk[p] <= k) break; hk[i] = hk[p]; hv[i] = hv[p]; i = p; } hk[i] = k; hv[i] = v; };
  dBuf[src] = 0; push(0, src);
  while (hn) {
    const dk = hk[0], n = hv[0];
    { const k = hk[--hn], v = hv[hn]; let i = 0; for (;;) { let c = 2 * i + 1; if (c >= hn) break; if (c + 1 < hn && hk[c + 1] < hk[c]) c++; if (hk[c] >= k) break; hk[i] = hk[c]; hv[i] = hv[c]; i = c; } hk[i] = k; hv[i] = v; }
    if (dk > dBuf[n]) continue;
    if (n === dst) break;
    for (let i = head[n]; i < head[n + 1]; i++) {
      const e = arcEdge[i] >> 1, nd = dk + cost[e] * (used[e] ? REUSE : 1), t = arcTo[i];
      if (nd < dBuf[t]) { dBuf[t] = nd; prev[t] = i; push(nd, t); }
    }
  }
  if (prev[dst] < 0) return null;
  const out = []; for (let n = dst; n !== src;) { const i = prev[n]; out.push(arcEdge[i]); n = arcFrom[i]; }
  return out.reverse();
}

// ---------- loops ----------
// Start sits on a circle of radius r whose centre lies `bearing` degrees away; three via points a quarter-turn apart
// are snapped to the best nearby road, then joined. r is rescaled until the loop comes out near the target length.
const offset = (lat, lon, deg, m) => [lat + Math.cos(deg * Math.PI / 180) * m / KY, lon + Math.sin(deg * Math.PI / 180) * m / KX];
const brg = (la1, lo1, la2, lo2) => Math.atan2((lo2 - lo1) * Math.cos(la1 * Math.PI / 180), la2 - la1) * 180 / Math.PI; // compass bearing, degrees
function loop(start, bearing, r, C, vias) {
  const [cla, clo] = offset(nodeLat[start], nodeLon[start], bearing, r);
  const stops = [start, ...vias.map(a => { // big loops would aim outside the mapped box: pull those targets back inside
    const [la, lo] = offset(cla, clo, bearing + a, r);
    return bestVia(clamp(la, M.S + 0.04, M.N - 0.04), clamp(lo, M.W + 0.04, M.E - 0.04), Math.max(1500, r * C.reach), C);
  }), start];
  if (stops.includes(-1)) return null;
  const used = new Uint8Array(NE), arcs = [];
  for (let i = 0; i < stops.length - 1; i++) {
    const leg = route(stops[i], stops[i + 1], C.cost, used); if (!leg) return null;
    for (const a of leg) {
      used[a >> 1] = 1;
      // A via at the end of a spur makes a pointless out-and-back: cancel any U-turn as it forms.
      // (Kept when seeking gravel, where the spur is often the gravel.)
      if (!C.keepSpurs && arcs.length && (arcs[arcs.length - 1] ^ a) === 1) arcs.pop(); else arcs.push(a);
    }
  }
  let len = 0; for (const a of arcs) len += EC.len[a >> 1];
  return len ? { arcs, len } : null;
}
function plan(lat, lon, miles, w) {
  const C = costs(w), start = nearestNode(lat, lon), target = miles * MI;
  if (start < 0) return { error: 'No rideable road within a few miles of that point.' };
  let factor = 1.45; const cands = []; // road miles per straight-line mile, learned as we go
  for (const [vias, perim] of [[[-90, 0, 90], 5.66], [[-60, 60], 5.2]]) for (let bearing = 0; bearing < 360; bearing += 20) { // squares and triangles, every 20 degrees
    let best = null;
    for (let it = 0; it < 3; it++) {
      const r = target / (perim * factor), L = loop(start, bearing, r, C, vias); if (!L) break;
      factor = clamp(L.len / (perim * r), 1.05, 3);
      if (!best || Math.abs(L.len - target) < Math.abs(best.len - target)) best = L;
      if (Math.abs(L.len / target - 1) < 0.08) break;
    }
    if (best) cands.push(best);
  }
  for (const c of cands) { // rank: fun per mile by the rider's own weights, docked for missing the distance or doubling back
    let cost = 0, rep = 0, unp = 0; const seen = new Set();
    for (const a of c.arcs) { const e = a >> 1; cost += C.cost[e]; if (EC.flags[e] & 1) unp += EC.len[e]; seen.has(e) ? rep += EC.len[e] : seen.add(e); }
    c.edges = seen; c.rank = c.len / cost * (1 - Math.min(0.6, Math.abs(c.len / target - 1))) * (1 - 0.7 * rep / c.len) * (w.gravel === 2 ? 1 + 10 * unp / c.len : 1); // gravel is rare: when asked for, it leads
  }
  cands.sort((a, b) => b.rank - a.rank);
  const keep = [];
  for (const c of cands) { // drop near-duplicates
    const dup = keep.some(k => { let s = 0; for (const e of c.edges) if (k.edges.has(e)) s += EC.len[e]; return s / Math.min(c.len, k.len) > 0.6; });
    if (!dup) keep.push(c); if (keep.length === 4) break;
  }
  return { start: [nodeLat[start], nodeLon[start]], routes: keep.map(c => describe(c.arcs)) };
}

// ---------- describe a route: stats, map pieces, elevation profile, POIs ----------
function describe(arcs) {
  let len = 0, cl = 0, cw = 0, sec = 0, sig = 0, stop = 0, unp = 0, urb = 0, scen = 0, rep = 0;
  const seen = new Set(), byName = new Map(), pieces = [], sm = [], sla = [], slo = [], sel = []; // samples every <=150 m
  const sample = (la, lo, m) => { sm.push(m); sla.push(la); slo.push(lo); sel.push(ele(la, lo)); };
  for (const a of arcs) {
    const e = a >> 1, L = EC.len[e], tw = EC.cw[e] / L, unpaved = EC.flags[e] & 1, nm = names[EC.name[e]];
    const mph = Math.min(unpaved ? 28 : 99, EC.mph[e] * (1 - 0.3 * Math.min(1, tw / 0.5))); // corners and gravel slow you down
    sec += L / (mph * 0.44704) + 12.5 * EC.sig[e] + 3 * EC.stop[e]; // ~25 s per light, ~6 s per stop sign
    sig += EC.sig[e] / 2; stop += EC.stop[e] / 2; cl += EC.cl[e]; cw += EC.cw[e]; urb += L * EC.urban[e] / 100; scen += L * scenicOf(e);
    if (unpaved) unp += L;
    seen.has(e) ? rep += L : seen.add(e);
    if (nm) { const r = byName.get(nm) || { len: 0, cw: 0 }; r.len += L; r.cw += EC.cw[e]; byName.set(nm, r); }
    const p = PTS[e], n = p.length / 2, k = (tw < 0.06 ? 0 : tw < 0.2 ? 1 : tw < 0.45 ? 2 : 3) + (unpaved ? 4 : 0);
    let piece = pieces[pieces.length - 1];
    if (!piece || piece.k !== k) { piece = { k, pts: [] }; pieces.push(piece); }
    for (let i = 0; i < n; i++) {
      const j = (a & 1 ? n - 1 - i : i) * 2, la = p[j], lo = p[j + 1];
      if (i === 0 && piece.pts.length) continue; // junction already drawn by the previous segment (a new piece starts on it, so pieces join up)
      piece.pts.push([la, lo]);
      if (!sm.length) { sample(la, lo, 0); continue; }
      const pla = sla[sla.length - 1], plo = slo[slo.length - 1], pm = sm[sm.length - 1], d = dist(pla, plo, la, lo), steps = Math.max(1, Math.ceil(d / 150));
      for (let s = 1; s <= steps; s++) sample(pla + (la - pla) * s / steps, plo + (lo - plo) * s / steps, pm + d * s / steps);
    }
    len += L;
  }
  const total = sm[sm.length - 1] || len;
  let gain = 0, anchor = sel[0], hi = -1e9, lo = 1e9; // climb with 2 m hysteresis so DEM ripple doesn't add up
  for (const z of sel) { if (z > hi) hi = z; if (z < lo) lo = z; if (z - anchor > 2) { gain += z - anchor; anchor = z; } else if (anchor - z > 2) anchor = z; }
  const profile = [], step = Math.max(1, Math.floor(sm.length / 320));
  for (let i = 0; i < sm.length; i += step) profile.push([+(sm[i] / MI).toFixed(2), Math.round(sel[i] * FT), +sla[i].toFixed(5), +slo[i].toFixed(5)]);

  // POIs within their own reach of the line
  const grid = new Map(); for (let i = 0; i < sm.length; i++) bucket(grid, cell(sla[i], slo[i], NG), i);
  const pois = [];
  for (const [k, idxs] of poiGrid) for (const pi of idxs) {
    const p = POIS[pi], span = Math.ceil(p.r / 900); let bd = p.r, bi = -1;
    for (let i = -span; i <= span; i++) for (let j = -span; j <= span; j++)
      for (const si of grid.get(cell(p.lat + i * NG, p.lon + j * NG, NG)) || []) { const d = dist(p.lat, p.lon, sla[si], slo[si]); if (d < bd) { bd = d; bi = si; } }
    if (bi < 0) continue;
    // Street View camera: stand about 100 m back along the route and look down the road, turned toward the spot by at most 35 degrees so the road stays in frame
    let j = bi; while (j > 0 && sm[bi] - sm[j] < 100) j--;
    if (j === bi) while (j < sm.length - 1 && sm[j] - sm[bi] < 100) j++; // spot at the very start: stand just past it and look back
    const road = brg(sla[j], slo[j], sla[bi], slo[bi]), turn = ((brg(sla[j], slo[j], p.lat, p.lon) - road + 540) % 360) - 180;
    pois.push({ t: p.t, n: p.n, lat: p.lat, lon: p.lon, mi: +(sm[bi] / MI).toFixed(1), off: Math.round(bd), sv: [+sla[j].toFixed(5), +slo[j].toFixed(5), Math.round(road + Math.max(-35, Math.min(35, turn)) + 360) % 360] });
  }
  pois.sort((a, b) => a.mi - b.mi);
  const fuel = pois.filter(p => p.t === 'fuel').map(p => p.mi), marks = [0, ...fuel, total / MI];
  let gap = 0; for (let i = 1; i < marks.length; i++) gap = Math.max(gap, marks[i] - marks[i - 1]);

  return {
    miles: +(len / MI).toFixed(1), minutes: Math.round(sec / 60), curvePct: Math.round(100 * cl / len), twist: +(cw / len).toFixed(2),
    scenic: Math.round(100 * Math.min(1, scen / len / 0.55)), ruralPct: Math.round(100 * (1 - urb / len)), unpavedMi: +(unp / MI).toFixed(1),
    climbFt: Math.round(gain * FT), lowFt: Math.round(lo * FT), highFt: Math.round(hi * FT), signals: Math.round(sig), stops: Math.round(stop), repeatMi: +(rep / MI).toFixed(1),
    highlights: [...byName].filter(([, r]) => r.len > 2400).sort((x, y) => y[1].cw - x[1].cw).slice(0, 6).map(([n, r]) => ({ name: n, miles: +(r.len / MI).toFixed(1), twist: +(r.cw / r.len).toFixed(2) })),
    gas: { count: fuel.length, maxGapMi: Math.round(gap) }, pieces, profile, pois,
  };
}

// ---------- self-check ----------
if (process.argv.includes('--check')) {
  const assert = require('assert'), t0 = Date.now();
  const r = plan(29.9975, -98.0986, 90, { curvy: 1, scenic: 1, hills: 0.5, gravel: 0 }); // Wimberley
  assert(r.routes.length >= 2, 'expected several loops');
  assert(r.routes.every(x => x.pois.every(q => q.sv.length === 3 && q.sv[2] >= 0 && q.sv[2] < 360)), 'every stop needs a Street View camera');
  for (const x of r.routes) {
    assert(Math.abs(x.miles / 90 - 1) < 0.25, `distance off target: ${x.miles}`);
    assert(x.minutes > 60 && x.climbFt > 500 && x.profile.length > 50, 'implausible stats');
    const a = x.pieces[0].pts[0], z = x.pieces[x.pieces.length - 1].pts.slice(-1)[0];
    assert(dist(a[0], a[1], z[0], z[1]) < 5, 'loop does not close');
    for (let i = 1; i < x.pieces.length; i++) { const p = x.pieces[i - 1].pts.slice(-1)[0], q = x.pieces[i].pts[0]; assert(dist(p[0], p[1], q[0], q[1]) < 5, 'gap between map pieces'); }
    console.log(`${x.miles} mi  ${x.minutes} min  ${x.curvePct}% curves  scenic ${x.scenic}  rural ${x.ruralPct}%  ${x.climbFt} ft  ${x.signals} lights  repeat ${x.repeatMi} mi  | ${x.highlights.map(h => h.name).join(', ')}`);
  }
  const g = plan(30.0977, -98.4217, 80, { curvy: 1, scenic: 1, hills: 0.5, gravel: 2 }); // Blanco
  console.log('gravel-seeking 80 mi from Blanco:', g.routes.map(x => `${x.miles} mi / ${x.unpavedMi} unpaved`).join(' | '));
  const big = plan(29.9975, -98.0986, 250, { curvy: 1, scenic: 1, hills: 0.5, gravel: 0 }), edge = plan(29.52, -97.77, 120, { curvy: 1, scenic: 1, hills: 0.5, gravel: 0 });
  assert(big.routes.length && edge.routes, 'oversized or corner-of-map loops must still return');
  console.log('250 mi asked:', big.routes.map(x => x.miles + ' mi').join(' | '), ' corner start:', edge.routes.map(x => x.miles + ' mi').join(' | '));
  console.log(`ok in ${Date.now() - t0} ms (${NN} junctions, ${NE} segments)`);
  process.exit(0);
}

// ---------- hosted mode (optional): a shared access code in front of everything, like the ACR planner ----------
//   MOTO_ACCESS_CODE     the code riders type (any letter case). Unset = no sign-in.
//   MOTO_SESSION_SECRET  long random string; keeps riders signed in across restarts.
//   MOTO_TRUST_PROXY=1   behind a hosting proxy (Fly.io): take the visitor's address from its headers, mark cookies Secure.
const CODE = (process.env.MOTO_ACCESS_CODE || '').trim().toUpperCase();
const SECRET = process.env.MOTO_SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const TRUST_PROXY = process.env.MOTO_TRUST_PROXY === '1', SESSION_S = 30 * 86400, WINDOW = 15 * 60e3;
const digest = s => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(digest(a), digest(b)); // constant-time, any lengths
const sign = exp => crypto.createHmac('sha256', SECRET).update(String(exp)).digest('hex');
const signedIn = req => { const m = /(?:^|;\s*)moto_access=(\d+)\.([0-9a-f]+)/.exec(req.headers.cookie || ''); return !!m && +m[1] > Date.now() && same(m[2], sign(m[1])); };
const ipOf = req => (TRUST_PROXY && (req.headers['fly-client-ip'] || String(req.headers['x-forwarded-for'] || '').split(',').pop().trim())) || req.socket.remoteAddress || '?';
const tally = new Map(); // key -> [count, window start]
const counter = (key, windowMs) => { const now = Date.now(); let h = tally.get(key); if (!h || now - h[1] > windowMs) tally.set(key, h = [0, now]); return h; };
setInterval(() => { const now = Date.now(); for (const [k, h] of tally) if (now - h[1] > WINDOW) tally.delete(k); }, WINDOW).unref();
const loginPage = msg => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow">
<title>Hill Country Moto Planner</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f9f9f9;color:#191919;font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
form{background:#fff;border:1px solid rgba(11,11,11,.1);border-radius:12px;padding:28px;width:min(92vw,340px)}h1{font-size:19px;margin:0 0 4px}p{margin:0 0 16px;color:#666}
input,button{font:inherit;width:100%;padding:9px 11px;border-radius:8px;box-sizing:border-box}input{border:1px solid #c2c2c2;margin-bottom:10px}button{border:0;background:#ad3f0a;color:#fff;font-weight:600;cursor:pointer}.err{color:#b3261e;font-weight:600}</style></head>
<body><form method="post" action="/login"><h1>Hill Country Moto Planner</h1><p>Enter the access code to plan a ride.</p>${msg ? `<p class="err" role="alert">${msg}</p>` : ''}
<label for="code">Access code</label><input id="code" name="code" type="password" autocomplete="off" autofocus required><button>Open the planner</button></form></body></html>`;

// ---------- http ----------
const num = (q, k, lo, hi, dflt) => { const v = parseFloat(q.get(k)); return Number.isFinite(v) ? clamp(v, lo, hi) : dflt; };
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost'), ip = ipOf(req);
  const send = (code, type, body, extra = {}) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'strict-origin-when-cross-origin', ...extra }); res.end(body); };
  const json = (code, obj) => send(code, 'application/json', JSON.stringify(obj));
  if (u.pathname === '/robots.txt') return send(200, 'text/plain', 'User-agent: *\nDisallow: /\n'); // also the hosting health check

  if (CODE && u.pathname === '/login') {
    if (req.method !== 'POST') return send(200, 'text/html; charset=utf-8', loginPage(''));
    const mine = counter('fail:' + ip, WINDOW), all = counter('fail:*', WINDOW); // 5 wrong codes per address, 100 from everyone, per 15 min
    if (mine[0] >= 5 || all[0] >= 100) return send(429, 'text/html; charset=utf-8', loginPage('Too many wrong codes. Try again in 15 minutes.'));
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2000) req.destroy(); });
    req.on('end', () => {
      if (same((new URLSearchParams(body).get('code') || '').trim().toUpperCase(), CODE)) {
        const exp = Date.now() + SESSION_S * 1000;
        return send(303, 'text/plain', 'Signed in', { Location: '/', 'Set-Cookie': `moto_access=${exp}.${sign(exp)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_S}${TRUST_PROXY ? '; Secure' : ''}` });
      }
      mine[0]++; all[0]++;
      send(401, 'text/html; charset=utf-8', loginPage('That code is not right.'));
    });
    return;
  }
  if (CODE && !signedIn(req)) return u.pathname.startsWith('/api/') ? json(401, { error: 'Please sign in again.' }) : send(302, 'text/plain', 'Sign in', { Location: '/login' });

  if (u.pathname === '/') return send(200, 'text/html; charset=utf-8', fs.readFileSync(path.join(__dirname, 'index.html')));
  if (u.pathname === '/api/plan') {
    if (++counter('plan:' + ip, 60e3)[0] > 60) return json(429, { error: 'Too many route requests. Give it a minute.' });
    const q = u.searchParams, lat = parseFloat(q.get('lat')), lon = parseFloat(q.get('lon'));
    if (!(lat > M.S && lat < M.N && lon > M.W && lon < M.E)) return json(400, { error: 'Start is outside the mapped area (San Antonio to Austin, west to Fredericksburg).' });
    const w = { curvy: num(q, 'curvy', 0, 2, 1), scenic: num(q, 'scenic', 0, 2, 1), hills: num(q, 'hills', 0, 2, 0.5), gravel: Math.round(num(q, 'gravel', 0, 2, 0)) };
    // ponytail: planning runs on the request thread (well under a second). Fine for a handful of riders; move to a worker if it gets busy.
    try { return json(200, { ...plan(lat, lon, num(q, 'miles', 20, 300, 90), w), built: M.built, box: [M.S, M.W, M.N, M.E] }); } // box lets the page keep place searches inside the mapped area
    catch (e) { console.error(e); return json(500, { error: 'Planning failed: ' + e.message }); }
  }
  send(404, 'text/plain', 'Not found');
}).listen(PORT, HOST, () => console.log(`Moto planner: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}${CODE ? ' (access code on)' : ''}`));
