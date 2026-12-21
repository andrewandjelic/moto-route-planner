// One-time data build: OSM roads + POIs (Overpass) and SRTM elevation
// -> data/graph.json, data/pois.json, data/dem.bin.  Run: node build.js
// Raw downloads are cached in data/raw/, so re-runs are offline. Delete that folder to refresh.
const fs = require('fs'), path = require('path'), zlib = require('zlib');

const S = 29.50, W = -98.98, N = 30.40, E = -97.75; // North San Antonio -> South Austin, west past Fredericksburg and Comfort.
// Keep the box inside lat 29-31 / lon -99..-97: those are the four elevation tiles fetched below.
const BB = `(${S},${W},${N},${E})`;
const DATA = path.join(__dirname, 'data'), RAW = path.join(DATA, 'raw');
fs.mkdirSync(RAW, { recursive: true });
const UA = 'moto-route-planner/0.1';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp01 = x => Math.max(0, Math.min(1, x));

// Local flat-earth metres. ponytail: one scale for the whole box (±0.5% error at the edges);
// switch to per-latitude scaling if the region ever grows past a couple of degrees.
const KX = 96534, KY = 110852;
const dist = (a, b) => Math.hypot((b[1] - a[1]) * KX, (b[0] - a[0]) * KY);

// ---------- fetch (cached) ----------
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass.openstreetmap.fr/api/interpreter'];
async function overpass(name, q) {
  const f = path.join(RAW, `${name}_${S}_${W}_${N}_${E}.json`); // keyed by the box, so changing it refetches
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  for (let i = 0; i < 9; i++) {
    const url = OVERPASS[i % OVERPASS.length];
    try {
      console.log(`overpass ${name} <- ${new URL(url).host}`);
      const r = await fetch(url, { method: 'POST', headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(`[out:json][timeout:300];${q}`) });
      const text = await r.text();
      const j = JSON.parse(text); // error pages are HTML and throw here
      if (!j.elements || j.remark) throw new Error(j.remark || 'no elements'); // a timeout returns partial data plus a remark
      fs.writeFileSync(f, text);
      return j;
    } catch (e) { console.log('  retry:', String(e.message).slice(0, 100)); await sleep(4000 * (i + 1)); }
  }
  throw new Error('Overpass failed: ' + name);
}
async function hgt(lat, lon) { // 1-arcsecond SRTM tile from the AWS open-data terrain bucket
  const name = `N${lat}W${String(-lon).padStart(3, '0')}`, f = path.join(RAW, name + '.hgt.gz');
  if (!fs.existsSync(f)) {
    console.log('elevation', name);
    const r = await fetch(`https://s3.amazonaws.com/elevation-tiles-prod/skadi/N${lat}/${name}.hgt.gz`, { headers: { 'User-Agent': UA } });
    if (!r.ok) throw new Error(`elevation ${name}: HTTP ${r.status}`);
    fs.writeFileSync(f, Buffer.from(await r.arrayBuffer()));
  }
  const b = zlib.gunzipSync(fs.readFileSync(f));
  if (b.length !== 3601 * 3601 * 2) throw new Error(`elevation ${name}: unexpected size ${b.length}`);
  return b;
}

// ---------- curvature ----------
// Resample each way every ~10 m and measure the heading change across +/-50 m. The long baseline ignores
// digitising wobble and reads coarsely drawn rural curves correctly. Weights follow the roadcurvature.com idea
// (tighter = more) but reach out to 500 m radius, because Hill Country fun is mostly 55 mph sweepers.
const STEP = 10, ARM = 5;
const weightOf = r => r < 30 ? 2 : r < 60 ? 1.6 : r < 100 ? 1.3 : r < 175 ? 1 : r < 300 ? 0.7 : r < 500 ? 0.4 : 0;
function curvature(pts) { // -> per original segment: length, weighted curve metres, curved metres
  const n = pts.length, L = new Float64Array(n - 1), cw = new Float64Array(n - 1), cl = new Float64Array(n - 1);
  let total = 0; for (let i = 0; i < n - 1; i++) total += L[i] = dist(pts[i], pts[i + 1]);
  const m = Math.max(2, Math.round(total / STEP)) + 1, h = total / (m - 1), sx = new Float64Array(m), sy = new Float64Array(m), seg = new Int32Array(m);
  for (let k = 0, j = 0, acc = 0; k < m; k++) {
    const s = Math.min(total, k * h); while (j < n - 2 && acc + L[j] < s) acc += L[j++];
    const t = L[j] ? Math.min(1, (s - acc) / L[j]) : 0;
    sx[k] = (pts[j][1] + (pts[j + 1][1] - pts[j][1]) * t) * KX; sy[k] = (pts[j][0] + (pts[j + 1][0] - pts[j][0]) * t) * KY; seg[k] = j;
  }
  const turn = (a, k, b) => { const ux = sx[k] - sx[a], uy = sy[k] - sy[a], vx = sx[b] - sx[k], vy = sy[b] - sy[k]; return Math.abs(Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy)); };
  const corner = new Uint8Array(m); // a 45+ degree kink within 20 m is a junction-style corner, not a curve
  for (let k = 1; k < m - 1; k++) if (turn(k - 1, k, k + 1) > 0.8) for (let q = Math.max(0, k - ARM); q <= Math.min(m - 1, k + ARM); q++) corner[q] = 1;
  for (let k = 0; k < m; k++) {
    const a = Math.max(0, k - ARM), b = Math.min(m - 1, k + ARM); if (k - a < 2 || b - k < 2) continue; // too close to the way's end to judge
    const th = turn(a, k, b), w = th > 0 ? Math.min(corner[k] ? 0.3 : 9, weightOf((b - a) / 2 * h / th)) : 0;
    if (w) { cw[seg[k]] += h * w; cl[seg[k]] += h; }
  }
  return { L, cw, cl };
}

(async () => {
  // ---------- download ----------
  const roads = await overpass('roads', `way[highway~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)$"]${BB};out tags geom;`);
  const ctl = await overpass('controls', `(node[highway~"^(traffic_signals|stop)$"]${BB};node[ford]${BB};);out;`);
  const water = await overpass('water', `(way[waterway=river]${BB};way[natural=water][name]${BB};relation[natural=water][name]${BB};);out geom;`);
  const poi = await overpass('pois', `(nwr[amenity=fuel]${BB};nwr[shop~"^motorcycle"]${BB};nwr[tourism~"^(viewpoint|attraction|picnic_site)$"]${BB};nwr[amenity~"^(cafe|biergarten)$"]${BB};nwr[cuisine~"barbecue|bbq"]${BB};nwr[leisure=nature_reserve][name]${BB};nwr[boundary=protected_area][name]${BB};node[natural=peak][name]${BB};nwr[natural=spring][name]${BB};nwr[waterway~"^(dam|waterfall)$"][name]${BB};nwr[leisure=swimming_area][name]${BB};);out center tags;`);
  const tiles = {};
  for (const la of [29, 30]) for (const lo of [-99, -98]) tiles[`${la},${lo}`] = await hgt(la, lo);

  // ---------- elevation grid (3 arcsec, ~90 m: the 30 m data is too noisy to sum climbs from) ----------
  const ROWS = Math.round((N - S) * 1200) + 1, COLS = Math.round((E - W) * 1200) + 1;
  const dem = new Int16Array(ROWS * COLS);
  const raw30 = (lat, lon) => {
    const tl = Math.floor(lat), to = Math.floor(lon), t = tiles[`${tl},${to}`];
    return t.readInt16BE((Math.round((tl + 1 - lat) * 3600) * 3601 + Math.round((lon - to) * 3600)) * 2);
  };
  for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
    let s = 0, k = 0;
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      const v = raw30(Math.min(30.9999, N - r / 1200 + i / 3600), W + c / 1200 + j / 3600);
      if (v > -1000) { s += v; k++; } // skip voids
    }
    dem[r * COLS + c] = k ? Math.round(s / k) : 0;
  }
  fs.writeFileSync(path.join(DATA, 'dem.bin'), Buffer.from(dem.buffer));
  const demAt = (lat, lon) => {
    const fr = Math.max(0, Math.min(ROWS - 1.001, (N - lat) * 1200)), fc = Math.max(0, Math.min(COLS - 1.001, (lon - W) * 1200));
    const r = Math.floor(fr), c = Math.floor(fc), a = fr - r, b = fc - c, i = r * COLS + c;
    return dem[i] * (1 - a) * (1 - b) + dem[i + 1] * (1 - a) * b + dem[i + COLS] * a * (1 - b) + dem[i + COLS + 1] * a * b;
  };
  // Coarse terrain rasters (~360 m cells): relief within ~900 m, and mean elevation within ~2 km (for ridge-top detection).
  const CR = Math.ceil(ROWS / 4), CC = Math.ceil(COLS / 4), relief = new Float32Array(CR * CC), mean2k = new Float32Array(CR * CC);
  for (let cr = 0; cr < CR; cr++) for (let cc = 0; cc < CC; cc++) {
    const r0 = cr * 4, c0 = cc * 4; let lo = 1e9, hi = -1e9, s = 0, k = 0;
    for (let r = Math.max(0, r0 - 10); r <= Math.min(ROWS - 1, r0 + 10); r++) for (let c = Math.max(0, c0 - 10); c <= Math.min(COLS - 1, c0 + 10); c++) { const v = dem[r * COLS + c]; if (v < lo) lo = v; if (v > hi) hi = v; }
    for (let r = Math.max(0, r0 - 22); r <= Math.min(ROWS - 1, r0 + 22); r += 2) for (let c = Math.max(0, c0 - 22); c <= Math.min(COLS - 1, c0 + 22); c += 2) { s += dem[r * COLS + c]; k++; }
    relief[cr * CC + cc] = hi - lo; mean2k[cr * CC + cc] = s / k;
  }
  const coarse = (lat, lon) => Math.min(CR - 1, Math.max(0, Math.round((N - lat) * 300))) * CC + Math.min(CC - 1, Math.max(0, Math.round((lon - W) * 300)));
  console.log('elevation grid', ROWS, 'x', COLS);

  // ---------- ways -> segments between junctions ----------
  const key = (lat, lon) => Math.round(lat * 1e6) * 268435456 + Math.round(lon * 1e6 + 1e8);
  const BAD = /^(no|private)$/, CLS = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential'];
  const UNPAVED = /^(unpaved|gravel|fine_gravel|dirt|ground|compacted|earth|sand|grass|mud|pebblestone|rock)$/;
  const MPH = [70, 65, 55, 50, 45, 40, 30];
  const ways = roads.elements.filter(w => w.geometry && w.geometry.length > 1 && w.tags.area !== 'yes'
    && !BAD.test(w.tags.access || '') && !BAD.test(w.tags.motor_vehicle || '') && !BAD.test(w.tags.vehicle || '') && w.tags.motorcycle !== 'no');
  console.log('ways', ways.length, 'of', roads.elements.length);
  const uses = new Map();
  for (const w of ways) { w.pts = w.geometry.map(g => [g.lat, g.lon]); w.geometry = null; for (const p of w.pts) { const k = key(p[0], p[1]); uses.set(k, (uses.get(k) || 0) + 1); } }

  const sigAt = new Map(), fordAt = new Set();
  for (const n of ctl.elements) { const k = key(n.lat, n.lon); if (n.tags.ford && n.tags.ford !== 'no') fordAt.add(k); if (n.tags.highway) sigAt.set(k, n.tags.highway === 'stop' ? 2 : 1); }

  const nodeId = new Map(), nodes = []; // junction nodes
  const nid = p => { const k = key(p[0], p[1]); let i = nodeId.get(k); if (i === undefined) { i = nodes.length; nodeId.set(k, i); nodes.push(p); } return i; };
  let edges = [];
  for (const w of ways) {
    const t = w.tags, cv = curvature(w.pts), base = t.highway.replace('_link', '');
    const cls = Math.max(0, CLS.indexOf(base === 'living_street' ? 'residential' : base));
    const mph = parseInt(t.maxspeed) || MPH[cls]; // Texas tags are "55 mph"
    const ow = /^(yes|1|true)$/.test(t.oneway || '') ? 1 : /^(-1|reverse)$/.test(t.oneway || '') ? -1 : (t.oneway !== 'no' && (base === 'motorway' || /roundabout|circular/.test(t.junction || ''))) ? 1 : 0;
    const name = t.ref && t.name && !t.name.includes(t.ref) ? `${t.ref.split(';')[0]} · ${t.name}` : (t.ref ? t.ref.split(';')[0] : t.name || '');
    const common = { cls, mph, ow, name, unpaved: UNPAVED.test(t.surface || ''), wford: !!t.ford && t.ford !== 'no', bridge: !!t.bridge && t.bridge !== 'no', link: t.highway.endsWith('_link') };
    let s = 0;
    for (let i = 1; i < w.pts.length; i++) {
      if (i < w.pts.length - 1 && uses.get(key(w.pts[i][0], w.pts[i][1])) < 2) continue;
      let len = 0, cw = 0, cl = 0, sig = 0, stop = 0, ford = common.wford;
      for (let j = s; j < i; j++) { len += cv.L[j]; cw += cv.cw[j]; cl += cv.cl[j]; }
      for (let j = s; j <= i; j++) {
        const k = key(w.pts[j][0], w.pts[j][1]), c = sigAt.get(k), half = j === s || j === i ? 1 : 2; // end vertices are shared with the next segment
        if (c === 1) sig += half; else if (c === 2) stop += half;
        if (fordAt.has(k)) ford = true;
      }
      const a = nid(w.pts[s]), b = nid(w.pts[i]);
      if (a !== b && len > 0) edges.push({ ...common, a, b, len, cw, cl, sig, stop, ford, pts: w.pts.slice(s, i + 1) });
      s = i;
    }
  }
  console.log('segments', edges.length, 'junctions', nodes.length);

  // Local-street density, counted before pruning: cul-de-sacs are what make a suburb a suburb.
  const UC = 0.005, ugrid = new Map();
  for (const e of edges) if (e.cls === 6) { const m = e.pts[e.pts.length >> 1], k = Math.floor(m[0] / UC) + ':' + Math.floor(m[1] / UC); ugrid.set(k, (ugrid.get(k) || 0) + e.len); }

  // ---------- prune dead ends (cul-de-sacs, ranch driveways), keep the main network ----------
  const adj = nodes.map(() => []);
  edges.forEach((e, i) => { adj[e.a].push(i); adj[e.b].push(i); });
  const deg = adj.map(a => a.length), dead = new Uint8Array(edges.length), stack = [];
  deg.forEach((d, i) => { if (d === 1) stack.push(i); });
  while (stack.length) {
    const n = stack.pop(); if (deg[n] !== 1) continue;
    const ei = adj[n].find(i => !dead[i]); dead[ei] = 1; deg[n] = 0;
    const o = edges[ei].a === n ? edges[ei].b : edges[ei].a; if (--deg[o] === 1) stack.push(o);
  }
  const comp = new Int32Array(nodes.length).fill(-1); let best = -1, bestSize = 0;
  for (let s = 0, c = 0; s < nodes.length; s++) {
    if (comp[s] >= 0 || !deg[s]) continue;
    let size = 0; const q = [s]; comp[s] = c;
    while (q.length) { const n = q.pop(); size++; for (const ei of adj[n]) if (!dead[ei]) { const o = edges[ei].a === n ? edges[ei].b : edges[ei].a; if (comp[o] < 0) { comp[o] = c; q.push(o); } } }
    if (size > bestSize) { bestSize = size; best = c; } c++;
  }
  edges = edges.filter((e, i) => !dead[i] && comp[e.a] === best);
  const remap = new Map(), nodeLat = [], nodeLon = [];
  const rn = i => { let j = remap.get(i); if (j === undefined) { j = nodeLat.length; remap.set(i, j); nodeLat.push(+nodes[i][0].toFixed(6)); nodeLon.push(+nodes[i][1].toFixed(6)); } return j; };
  for (const e of edges) { e.a = rn(e.a); e.b = rn(e.b); }
  console.log('after pruning: segments', edges.length, 'junctions', nodeLat.length);

  // ---------- water proximity ----------
  const WC = 0.003, wgrid = new Map(), wnames = [''];
  const addWater = (g, name) => {
    let ni = wnames.indexOf(name); if (ni < 0) { ni = wnames.length; wnames.push(name); }
    for (let i = 0; i < g.length - 1; i++) {
      const a = [g[i].lat, g[i].lon], b = [g[i + 1].lat, g[i + 1].lon], steps = Math.max(1, Math.ceil(dist(a, b) / 80));
      for (let s = 0; s <= steps; s++) {
        const p = [a[0] + (b[0] - a[0]) * s / steps, a[1] + (b[1] - a[1]) * s / steps, ni], k = Math.floor(p[0] / WC) + ':' + Math.floor(p[1] / WC);
        if (!wgrid.has(k)) wgrid.set(k, []); wgrid.get(k).push(p);
      }
    }
  };
  for (const el of water.elements) {
    const name = (el.tags && el.tags.name) || '';
    if (el.geometry) addWater(el.geometry, name);
    for (const m of el.members || []) if (m.geometry) addWater(m.geometry, name);
  }
  const nearWater = (p, maxM) => { // -> [distance, name index] of the closest water point, or null
    let bd = maxM, bn = -1; const r = Math.floor(p[0] / WC), c = Math.floor(p[1] / WC);
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const q of wgrid.get((r + i) + ':' + (c + j)) || []) { const d = dist(p, q); if (d < bd) { bd = d; bn = q[2]; } }
    return bn < 0 ? null : [bd, bn];
  };

  // ---------- urban density: metres of local street per ~1.5 km window ----------
  const urbanAt = p => { let s = 0; const r = Math.floor(p[0] / UC), c = Math.floor(p[1] / UC); for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) s += ugrid.get((r + i) + ':' + (c + j)) || 0; return clamp01((s / 1000 - 6) / 20); };

  // ---------- per-segment terrain, water, urban ----------
  const pois = [], seenCross = new Set();
  for (const e of edges) {
    let rel = 0, ridge = 0, wet = 0;
    for (const p of e.pts) {
      const ci = coarse(p[0], p[1]);
      rel += clamp01((relief[ci] - 25) / 90);
      ridge += clamp01((demAt(p[0], p[1]) - mean2k[ci] - 5) / 35);
      if (nearWater(p, 250)) wet++;
    }
    const n = e.pts.length, mid = e.pts[n >> 1];
    e.relief = rel / n; e.ridge = ridge / n; e.water = wet / n; e.urban = urbanAt(mid);
    if (e.ford || e.bridge) { // river crossings are worth a pin
      const nw = nearWater(mid, e.ford ? 150 : 60);
      if (e.ford || (nw && /River|Lake/.test(wnames[nw[1]]))) { // every creek bridge would bury the map in pins
        const river = nw ? wnames[nw[1]] : '', k = river + ':' + mid[0].toFixed(2) + ':' + mid[1].toFixed(2);
        if (!seenCross.has(k)) { seenCross.add(k); pois.push({ t: 'cross', n: e.ford ? `Low-water crossing${river ? ' · ' + river : ''}` : `Bridge over ${river}`, lat: +mid[0].toFixed(5), lon: +mid[1].toFixed(5), r: 80 }); }
      }
    }
  }

  // ---------- POIs ----------
  for (const el of poi.elements) {
    const t = el.tags || {}, lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon; if (lat == null) continue;
    let type, label, r;
    if (t.amenity === 'fuel') [type, label, r] = ['fuel', 'Gas station', 350];
    else if (/^motorcycle/.test(t.shop || '')) [type, label, r] = ['moto', t.shop === 'motorcycle_repair' ? 'Motorcycle repair' : 'Motorcycle shop', 2500];
    else if (t.tourism === 'viewpoint') [type, label, r] = ['view', 'Viewpoint', 700];
    else if (t.natural === 'peak') [type, label, r] = ['view', 'Peak', 1200];
    else if (t.leisure === 'nature_reserve' || t.boundary === 'protected_area') [type, label, r] = ['view', 'Park / natural area', 2500];
    else if (t.natural === 'spring' || t.waterway || t.leisure === 'swimming_area') [type, label, r] = ['view', t.waterway === 'dam' ? 'Dam' : t.waterway === 'waterfall' ? 'Waterfall' : t.natural === 'spring' ? 'Spring' : 'Swimming hole', 800];
    else if (t.tourism === 'attraction') [type, label, r] = ['view', 'Attraction', 500];
    else if (t.tourism === 'picnic_site') [type, label, r] = ['view', 'Picnic stop', 300];
    else if (t.amenity === 'cafe' || t.amenity === 'biergarten' || t.cuisine) [type, label, r] = ['food', /barbecue|bbq/.test(t.cuisine || '') ? 'BBQ' : t.amenity === 'biergarten' ? 'Biergarten' : 'Coffee', 300];
    else continue;
    const nm = t.name || t.brand || '';
    if (type === 'view' && !nm && label !== 'Viewpoint' && label !== 'Picnic stop') continue;
    pois.push({ t: type, n: nm ? `${nm}${nm.toLowerCase().includes(label.toLowerCase()) ? '' : ' (' + label + ')'}` : label, lat: +lat.toFixed(5), lon: +lon.toFixed(5), r });
  }
  fs.writeFileSync(path.join(DATA, 'pois.json'), JSON.stringify(pois));

  // ---------- write graph ----------
  const names = [''], nameIdx = new Map([['', 0]]);
  const col = f => edges.map(f), pct = x => Math.round(x * 100);
  const out = {
    meta: { S, W, N, E, rows: ROWS, cols: COLS, built: new Date().toISOString().slice(0, 10), osm: roads.osm3s?.timestamp_osm_base },
    nodeLat, nodeLon, names,
    e: {
      a: col(e => e.a), b: col(e => e.b), len: col(e => Math.max(1, Math.round(e.len))), cw: col(e => Math.round(e.cw)), cl: col(e => Math.round(e.cl)),
      cls: col(e => e.cls), ow: col(e => e.ow), mph: col(e => e.mph), flags: col(e => (e.unpaved ? 1 : 0) | (e.ford ? 2 : 0) | (e.link ? 4 : 0)),
      sig: col(e => e.sig), stop: col(e => e.stop), // counted in halves
      relief: col(e => pct(e.relief)), ridge: col(e => pct(e.ridge)), water: col(e => pct(e.water)), urban: col(e => pct(e.urban)),
      name: col(e => { let i = nameIdx.get(e.name); if (i === undefined) { i = names.length; names.push(e.name); nameIdx.set(e.name, i); } return i; }),
    },
    pts: edges.map(e => e.pts.flatMap(p => [+p[0].toFixed(5), +p[1].toFixed(5)])),
  };
  fs.writeFileSync(path.join(DATA, 'graph.json'), JSON.stringify(out));

  // ---------- report ----------
  const mi = m => (m / 1609.34).toFixed(0), sum = f => edges.reduce((s, e) => s + f(e), 0);
  console.log(`\nroads ${mi(sum(e => e.len))} mi | curves ${mi(sum(e => e.cl))} mi | unpaved ${mi(sum(e => e.unpaved ? e.len : 0))} mi | pois ${pois.length}`);
  console.log('pois by type', pois.reduce((m, p) => (m[p.t] = (m[p.t] || 0) + 1, m), {}));
  const by = new Map();
  for (const e of edges) if (e.name && e.cls < 6) { const r = by.get(e.name) || { len: 0, cw: 0 }; r.len += e.len; r.cw += e.cw; by.set(e.name, r); }
  console.log('twistiest named roads (3+ mi):');
  for (const k of ['RM 32', 'River Road', 'FM 2722', 'FM 306', 'Purgatory Road', 'Fischer Store Road', 'RM 12', 'RM 150', 'RM 1826', 'FM 3237', 'RM 2325', 'RM 165', 'Lime Kiln Road', 'Mount Sharp Road', 'US 281', 'I 35']) for (const [n, r] of by) if (n === k || n.startsWith(k + ' ·') || n.endsWith('· ' + k)) console.log(`  known: ${(r.cw / r.len).toFixed(2)}  ${mi(r.len).padStart(3)} mi  ${n}`);
  [...by].filter(([, r]) => r.len > 4800).sort((x, y) => y[1].cw / y[1].len - x[1].cw / x[1].len).slice(0, 25).forEach(([n, r]) => console.log(`  ${(r.cw / r.len).toFixed(2)}  ${mi(r.len).padStart(3)} mi  ${n}`));
})().catch(e => { console.error(e); process.exit(1); });
