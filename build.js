// Builds one map area: OpenStreetMap roads, water and stops (Overpass) plus SRTM elevation -> one .bin file the server loads.
//   node build.js home                 the preloaded Hill Country area -> data/home.bin
//   node build.js <lat> <lon> <out>    a ~70 x 70 mile area centred there (what the server runs for a start it has no map for)
//   node build.js --check              self-check of the download parser and the file format
// Memory is bounded on purpose, because on a small host this runs beside the server: the download is parsed as a stream,
// one element at a time, and stops at BUDGET bytes; elevation tiles are read one at a time; road points sit in one typed array.
// Progress goes to stdout (the server shows the last line to the rider); the road report goes to stderr.
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const { pipeline } = require('stream/promises');

const HOME = [29.50, -98.98, 30.40, -97.75]; // S, W, N, E: north San Antonio -> south Austin, west past Fredericksburg and Comfort
const BUDGET = 128 * 1048576; // most road data (bytes of Overpass JSON) one on-demand area may download. Hill Country takes ~85 MB; a big city fills it with its middle cells and stops there.
const RAW = process.env.MOTO_RAW; // optional folder that keeps the raw downloads, so repeat builds are offline (development)
const UA = 'moto-route-planner/0.2';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp01 = x => Math.max(0, Math.min(1, x));
const tidy = () => global.gc && global.gc(); // the server runs builds with --expose-gc: collecting at each phase end keeps the peak near what is really in use

// ---------- area file: [uint32 header length][header JSON][typed arrays, each padded to 8 bytes] ----------
const TYPES = { f64: Float64Array, i32: Int32Array, i16: Int16Array, i8: Int8Array, u8: Uint8Array }, VERSION = 1;
const pad = n => (n + 7) & ~7;
function writeArea(file, head, arrays) {
  const kind = a => Object.keys(TYPES).find(k => a.constructor === TYPES[k]);
  const h = Buffer.from(JSON.stringify({ v: VERSION, ...head, arrays: Object.entries(arrays).map(([k, a]) => [k, kind(a), a.length]) }));
  const len = Buffer.alloc(4); len.writeUInt32LE(h.length);
  const fd = fs.openSync(file + '.tmp', 'w');
  let at = 0; const put = b => { fs.writeFileSync(fd, b); at += b.length; const gap = pad(at) - at; if (gap) { fs.writeFileSync(fd, Buffer.alloc(gap)); at += gap; } };
  put(Buffer.concat([len, h])); for (const a of Object.values(arrays)) put(Buffer.from(a.buffer, a.byteOffset, a.byteLength));
  fs.closeSync(fd); fs.renameSync(file + '.tmp', file); // a half-written file never carries the real name
}
function readArea(file) { // -> { meta, names, pois, A: { name: TypedArray } }
  const b = fs.readFileSync(file), hl = b.readUInt32LE(0), h = JSON.parse(b.toString('utf8', 4, 4 + hl)), A = {};
  if (h.v !== VERSION) throw new Error('area file is from another version');
  let at = pad(4 + hl);
  for (const [k, t, n] of h.arrays) { const bytes = n * TYPES[t].BYTES_PER_ELEMENT; A[k] = new TYPES[t](b.buffer.slice(b.byteOffset + at, b.byteOffset + at + bytes)); at = pad(at + bytes); }
  if (at > pad(b.length)) throw new Error('area file is cut short');
  return { ...h, A };
}

// ---------- download ----------
// An Overpass answer can be 100+ MB. Scan the bytes and hand over one element at a time, so only one is ever parsed in memory.
// The root object is depth 1, its "elements" array depth 2, each element depth 3. Stops (over: true) once `limit` bytes have arrived.
async function scan(stream, onEl, limit = Infinity) {
  let depth = 0, str = false, esc = false, held = [], bytes = 0, tail = Buffer.alloc(0), first = 0;
  for await (const chunk of stream) {
    if ((bytes += chunk.length) > limit) return { bytes, over: true };
    let from = held.length ? 0 : -1; // where the element that is still open starts in this chunk
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i];
      if (!first && c > 32) first = c;
      if (str) { if (esc) esc = false; else if (c === 92) esc = true; else if (c === 34) str = false; }
      else if (c === 34) str = true;
      else if (c === 123 || c === 91) { if (++depth === 3) from = i; }
      else if ((c === 125 || c === 93) && --depth === 2) { held.push(chunk.subarray(from, i + 1)); onEl(JSON.parse(Buffer.concat(held).toString())); held = []; from = -1; }
    }
    if (from >= 0) held.push(chunk.subarray(from));
    tail = Buffer.concat([tail, chunk]).subarray(-600);
  }
  if (first !== 123 || depth !== 0) throw new Error('map server sent a broken answer'); // an HTML error page, or a connection cut mid-way
  const remark = /\]\s*,\s*"remark"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(tail.toString()); // a timeout sends partial data plus a remark
  if (remark) throw new Error(remark[1]);
  return { bytes, over: false };
}
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass.openstreetmap.fr/api/interpreter'];
const ROADS = 'motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link';
const query = bb => { // one request per cell: roads first, so a cell cut off by the budget still has them
  const B = `(${bb.join(',')})`;
  return `[out:json][timeout:180];way[highway~"^(${ROADS})$"]${B};out tags geom qt;`
    + `(node[highway~"^(traffic_signals|stop)$"]${B};node[ford]${B};);out qt;`
    + `(way[waterway=river]${B};way[natural=water][name]${B};relation[natural=water][name]${B};);out geom qt;`
    + `(nwr[amenity=fuel]${B};nwr[shop~"^motorcycle"]${B};nwr[tourism~"^(viewpoint|attraction|picnic_site)$"]${B};nwr[amenity~"^(cafe|biergarten)$"]${B};nwr[cuisine~"barbecue|bbq"]${B};nwr[leisure=nature_reserve][name]${B};nwr[boundary=protected_area][name]${B};node[natural=peak][name]${B};nwr[natural=spring][name]${B};nwr[waterway~"^(dam|waterfall)$"][name]${B};nwr[leisure=swimming_area][name]${B};);out center tags qt;`;
};
let turn = 0; // which server to try first; moves on after a failure
async function cell(bb, onEl, limit) { // -> { bytes, over }. onEl may see an element twice (a retry, or a way in two cells): it must not mind.
  const f = RAW && path.join(RAW, `cell_${bb.join('_')}.json`);
  if (f && fs.existsSync(f)) return scan(fs.createReadStream(f), onEl, limit);
  for (let i = 0; ; i++) {
    const url = OVERPASS[turn % OVERPASS.length];
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(query(bb)), signal: AbortSignal.timeout(300e3) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      if (!f) return await scan(r.body, onEl, limit);
      await pipeline(r.body, fs.createWriteStream(f + '.part')); fs.renameSync(f + '.part', f);
      return await scan(fs.createReadStream(f), onEl, limit);
    } catch (e) {
      console.error(`  ${new URL(url).host}: ${String(e.message).slice(0, 120)}`); turn++;
      if (f) fs.rmSync(f, { force: true });
      if (i >= 5) throw new Error('The map servers are busy or out of reach. Try again in a few minutes.');
      await sleep(4000 * (i + 1));
    }
  }
}
const tileName = (la, lo) => `${la < 0 ? 'S' : 'N'}${String(Math.abs(la)).padStart(2, '0')}${lo < 0 ? 'W' : 'E'}${String(Math.abs(lo)).padStart(3, '0')}`;
async function hgt(la, lo, into) { // 1-arcsecond elevation tile (named by its SW corner) from the AWS open-data terrain bucket, unzipped straight into
  // the one reused buffer `into`, so four tiles cost the memory of one. -> false where there is no tile (open sea)
  const name = tileName(la, lo), f = RAW && path.join(RAW, name + '.hgt.gz');
  for (let i = 0; ; i++) {
    try {
      let src = f && fs.existsSync(f) ? fs.createReadStream(f) : null;
      if (!src) {
        const r = await fetch(`https://s3.amazonaws.com/elevation-tiles-prod/skadi/${name.slice(0, 3)}/${name}.hgt.gz`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(120e3) });
        if (r.status === 404 || r.status === 403) return false;
        if (!r.ok) throw new Error('HTTP ' + r.status);
        if (f) { await pipeline(r.body, fs.createWriteStream(f + '.part')); fs.renameSync(f + '.part', f); src = fs.createReadStream(f); } else src = r.body;
      }
      let at = 0;
      await pipeline(src, zlib.createGunzip({ chunkSize: 1 << 20 }), async chunks => { for await (const c of chunks) { if (at + c.length > into.length) throw new Error('tile too big'); c.copy(into, at); at += c.length; } });
      if (at !== into.length) throw new Error(`tile is ${at} bytes`);
      return true;
    } catch (e) {
      console.error(`  elevation ${name}: ${String(e.message).slice(0, 120)}`);
      if (i >= 3) throw new Error('The elevation server is out of reach. Try again in a few minutes.');
      await sleep(3000 * (i + 1));
    }
  }
}

// ---------- curvature ----------
// Resample each way every ~10 m and measure the heading change across +/-50 m. The long baseline ignores
// digitising wobble and reads coarsely drawn rural curves correctly. Weights follow the roadcurvature.com idea
// (tighter = more) but reach out to 500 m radius, because Hill Country fun is mostly 55 mph sweepers.
const STEP = 10, ARM = 5;
const weightOf = r => r < 30 ? 2 : r < 60 ? 1.6 : r < 100 ? 1.3 : r < 175 ? 1 : r < 300 ? 0.7 : r < 500 ? 0.4 : 0;
function curvature(P, o, n, UX, UY) { // way of n points at P[o] (microdegrees) -> per original segment: length, weighted curve metres, curved metres
  const L = new Float64Array(n - 1), cw = new Float64Array(n - 1), cl = new Float64Array(n - 1);
  let total = 0; for (let i = 0, q = o; i < n - 1; i++, q += 2) total += L[i] = Math.hypot((P[q + 3] - P[q + 1]) * UX, (P[q + 2] - P[q]) * UY);
  const m = Math.max(2, Math.round(total / STEP)) + 1, h = total / (m - 1), sx = new Float64Array(m), sy = new Float64Array(m), seg = new Int32Array(m);
  for (let k = 0, j = 0, acc = 0; k < m; k++) {
    const s = Math.min(total, k * h); while (j < n - 2 && acc + L[j] < s) acc += L[j++];
    const t = L[j] ? Math.min(1, (s - acc) / L[j]) : 0, q = o + 2 * j;
    sx[k] = (P[q + 1] + (P[q + 3] - P[q + 1]) * t) * UX; sy[k] = (P[q] + (P[q + 2] - P[q]) * t) * UY; seg[k] = j;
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

// The on-demand box: half a degree (~35 miles) each way from the centre, widened east-west so it stays square on the ground.
const boxAround = (lat, lon) => { const hx = 0.5 / Math.cos(lat * Math.PI / 180); return [lat - 0.5, lon - hx, lat + 0.5, lon + hx].map(x => +x.toFixed(4)); };

async function build([S, W, N, E], out, budget) {
  if (W < -180 || E > 180) throw new Error('That start is too close to the date line for this planner.'); // ponytail: no areas across the 180th meridian
  const say = m => console.log(m), t0 = Date.now();
  const rad = (S + N) / 2 * Math.PI / 180; // metres per degree at this latitude (flat-earth, good to a fraction of a percent across one area)
  const KY = 111132.92 - 559.82 * Math.cos(2 * rad) + 1.175 * Math.cos(4 * rad), KX = 111412.84 * Math.cos(rad) - 93.5 * Math.cos(3 * rad), UX = KX / 1e6, UY = KY / 1e6;
  const gkey = (y, x) => (y + 4e4) * 2e5 + x + 1e5; // one number per grid cell, for cells of 250 m and up anywhere on Earth

  // ---------- what the download turns into, as it arrives ----------
  let P = new Int32Array(1 << 21), np = 0; // every road point in microdegrees: lat, lon, lat, lon...
  const ways = [], names = [''], nameIdx = new Map([['', 0]]), sigAt = new Map(), fordAt = new Set(), pois = [], seen = new Set();
  const once = (role, id) => { const k = role * 2 ** 40 + id; return !seen.has(k) && !!seen.add(k); };
  // Junction key: microdegrees from 4 degrees south-west of the box, 24 bits each. Exact in a double, unlike raw lat/lon packed together.
  const S6 = Math.round(S * 1e6) - 4e6, W6 = Math.round(W * 1e6) - 4e6, LIM = 2 ** 24 - 1;
  const key = (la6, lo6) => Math.min(LIM, Math.max(0, la6 - S6)) * 2 ** 24 + Math.min(LIM, Math.max(0, lo6 - W6));
  const BAD = /^(no|private)$/, CLS = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential'], RE_ROAD = new RegExp(`^(${ROADS})$`);
  const UNPAVED = /^(unpaved|gravel|fine_gravel|dirt|ground|compacted|earth|sand|grass|mud|pebblestone|rock)$/, MPH = [70, 65, 55, 50, 45, 40, 30];
  let tagMph = 0, tagBare = 0;
  function road(g, t) {
    if (g.length < 2 || t.area === 'yes' || BAD.test(t.access || '') || BAD.test(t.motor_vehicle || '') || BAD.test(t.vehicle || '') || t.motorcycle === 'no') return;
    if (np + g.length * 2 > P.length) { const big = new Int32Array(P.length * 2); big.set(P); P = big; }
    const o = np; for (const p of g) { P[np++] = Math.round(p.lat * 1e6); P[np++] = Math.round(p.lon * 1e6); }
    const base = t.highway.replace('_link', ''), cls = Math.max(0, CLS.indexOf(base === 'living_street' ? 'residential' : base));
    const sp = /^(\d+)\s*(mph)?/.exec(t.maxspeed || ''); if (sp) sp[2] ? tagMph++ : tagBare++;
    const ow = /^(yes|1|true)$/.test(t.oneway || '') ? 1 : /^(-1|reverse)$/.test(t.oneway || '') ? -1 : (t.oneway !== 'no' && (base === 'motorway' || /roundabout|circular/.test(t.junction || ''))) ? 1 : 0;
    const name = t.ref && t.name && !t.name.includes(t.ref) ? `${t.ref.split(';')[0]} · ${t.name}` : (t.ref ? t.ref.split(';')[0] : t.name || '');
    let ni = nameIdx.get(name); if (ni === undefined) { ni = names.length; names.push(name); nameIdx.set(name, ni); }
    ways.push({ o, n: g.length, cls, ow, ni, speed: sp ? +sp[1] : 0, mph: !!(sp && sp[2]), bridge: !!t.bridge && t.bridge !== 'no',
      flags: (UNPAVED.test(t.surface || '') ? 1 : 0) | (t.ford && t.ford !== 'no' ? 2 : 0) | (t.highway.endsWith('_link') ? 4 : 0) });
  }
  // Water within reach of a road is scenery, and names the river a bridge crosses. Points every <=80 m, in 300 m cells.
  const WC = 300, wgrid = new Map(), wnames = [''], wbig = [false];
  function water(g, ni) {
    for (let i = 0; i < g.length - 1; i++) {
      const a = g[i], b = g[i + 1], steps = Math.max(1, Math.ceil(Math.hypot((b.lon - a.lon) * KX, (b.lat - a.lat) * KY) / 80));
      for (let s = 0; s <= steps; s++) {
        const la6 = Math.round((a.lat + (b.lat - a.lat) * s / steps) * 1e6), lo6 = Math.round((a.lon + (b.lon - a.lon) * s / steps) * 1e6), k = gkey(Math.floor(la6 * UY / WC), Math.floor(lo6 * UX / WC));
        const list = wgrid.get(k); list ? list.push(la6, lo6, ni) : wgrid.set(k, [la6, lo6, ni]);
      }
    }
  }
  function poi(el, t) {
    const lat = el.lat ?? el.center.lat, lon = el.lon ?? el.center.lon;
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
    else return;
    const nm = t.name || t.brand || '';
    if (type === 'view' && !nm && label !== 'Viewpoint' && label !== 'Picnic stop') return;
    pois.push({ t: type, n: nm ? `${nm}${nm.toLowerCase().includes(label.toLowerCase()) ? '' : ' (' + label + ')'}` : label, lat: +lat.toFixed(5), lon: +lon.toFixed(5), r });
  }
  // The four parts of a cell's answer are told apart by what each element carries: roads and water have geometry, stops are bare nodes, POIs have a centre.
  function onEl(el) {
    const t = el.tags || {}, role = el.type === 'node' ? 0 : el.type === 'way' ? 1 : 2;
    if (role === 1 && el.geometry && RE_ROAD.test(t.highway || '')) { if (once(0, el.id)) road(el.geometry, t); return; }
    if (role === 0 && (t.ford || /^(traffic_signals|stop)$/.test(t.highway || ''))) {
      const k = key(Math.round(el.lat * 1e6), Math.round(el.lon * 1e6));
      if (t.ford && t.ford !== 'no') fordAt.add(k);
      if (t.highway === 'traffic_signals' || t.highway === 'stop') sigAt.set(k, t.highway === 'stop' ? 2 : 1);
    }
    if (el.geometry || el.members) { // water, drawn out
      if ((t.waterway === 'river' || t.natural === 'water') && once(1 + role, el.id)) {
        const name = t.name || ''; let ni = wnames.indexOf(name); if (ni < 0) { ni = wnames.length; wnames.push(name); wbig.push(false); }
        if (name && (/River|Lake/.test(name) || (t.waterway === 'river' && !/Creek/i.test(name)))) wbig[ni] = true; // worth a bridge pin; every creek would bury the map
        if (el.geometry) water(el.geometry, ni);
        for (const m of el.members || []) if (m.geometry) water(m.geometry, ni);
      }
    } else if ((el.lat ?? el.center?.lat) != null && once(4 + role, el.id)) poi(el, t);
  }

  // ---------- download, cell by cell from the middle out, until the budget is spent ----------
  const rows = Math.ceil((N - S) / 0.34), cols = Math.ceil((E - W) / 0.4), cells = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) cells.push([S + (N - S) * r / rows, W + (E - W) * c / cols, S + (N - S) * (r + 1) / rows, W + (E - W) * (c + 1) / cols].map(x => +x.toFixed(5)));
  const off = b => Math.hypot((b[0] + b[2] - S - N) * KY, (b[1] + b[3] - W - E) * KX);
  cells.sort((a, b) => off(a) - off(b));
  let used = 0, done = 0;
  for (const bb of cells) {
    if (used >= budget) break;
    say(`Downloading roads: part ${done + 1} of ${cells.length} (${Math.round(used / 1048576)} MB so far)`);
    const r = await cell(bb, onEl, budget - used); used += r.bytes;
    if (r.over) break; // what arrived from this cell is kept
    done++;
  }
  if (!ways.length) throw new Error('No roads found around that start.');
  seen.clear(); nameIdx.clear(); tidy();
  console.error(`download ${Math.round(used / 1048576)} MB, ${done}/${cells.length} cells, ${ways.length} ways, ${np / 2} points, ${((Date.now() - t0) / 1000).toFixed(0)} s`);

  // ---------- elevation grid (3 arcsec, ~90 m: the 30 m data is too noisy to sum climbs from), one tile in memory at a time ----------
  const ROWS = Math.round((N - S) * 1200) + 1, COLS = Math.round((E - W) * 1200) + 1, dem = new Int16Array(ROWS * COLS);
  let t = Buffer.alloc(3601 * 3601 * 2); // the one tile in memory, reused
  const tiles = []; for (let la = Math.floor(S); la <= Math.floor(N); la++) for (let lo = Math.floor(W); lo <= Math.floor(E); lo++) tiles.push([la, lo]);
  for (const [ti, [tl, to]] of tiles.entries()) {
    say(`Downloading elevation: part ${ti + 1} of ${tiles.length}`);
    if (!await hgt(tl, to, t)) continue; // sea: stays 0
    for (let r = 0; r < ROWS; r++) {
      const lat = N - r / 1200; if (Math.floor(lat) !== tl) continue;
      const tr = Math.round((tl + 1 - lat) * 3600);
      for (let c = 0; c < COLS; c++) {
        const lon = W + c / 1200; if (Math.floor(lon) !== to) continue;
        const tc = Math.round((lon - to) * 3600); let s = 0, k = 0;
        for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
          const v = t.readInt16BE((Math.min(3600, Math.max(0, tr + i)) * 3601 + Math.min(3600, Math.max(0, tc + j))) * 2);
          if (v > -1000) { s += v; k++; } // skip voids
        }
        dem[r * COLS + c] = k ? Math.round(s / k) : 0;
      }
    }
    tidy();
  }
  t = null;
  say('Scoring roads for curves and scenery');
  const demAt = (lat, lon) => {
    const fr = Math.max(0, Math.min(ROWS - 1.001, (N - lat) * 1200)), fc = Math.max(0, Math.min(COLS - 1.001, (lon - W) * 1200));
    const r = Math.floor(fr), c = Math.floor(fc), a = fr - r, b = fc - c, i = r * COLS + c;
    return dem[i] * (1 - a) * (1 - b) + dem[i + 1] * (1 - a) * b + dem[i + COLS] * a * (1 - b) + dem[i + COLS + 1] * a * b;
  };
  // Coarse terrain rasters (every 4th cell): relief within ~900 m, and mean elevation within ~2 km (for ridge-top detection).
  // ponytail: the windows are counted in grid cells, so they narrow east-west away from the equator. Fine to about 55 degrees; make the grid metric if rides in Norway matter.
  const CR = Math.ceil(ROWS / 4), CC = Math.ceil(COLS / 4), relief = new Float32Array(CR * CC), mean2k = new Float32Array(CR * CC);
  for (let cr = 0; cr < CR; cr++) for (let cc = 0; cc < CC; cc++) {
    const r0 = cr * 4, c0 = cc * 4; let lo = 1e9, hi = -1e9, s = 0, k = 0;
    for (let r = Math.max(0, r0 - 10); r <= Math.min(ROWS - 1, r0 + 10); r++) for (let c = Math.max(0, c0 - 10); c <= Math.min(COLS - 1, c0 + 10); c++) { const v = dem[r * COLS + c]; if (v < lo) lo = v; if (v > hi) hi = v; }
    for (let r = Math.max(0, r0 - 22); r <= Math.min(ROWS - 1, r0 + 22); r += 2) for (let c = Math.max(0, c0 - 22); c <= Math.min(COLS - 1, c0 + 22); c += 2) { s += dem[r * COLS + c]; k++; }
    relief[cr * CC + cc] = hi - lo; mean2k[cr * CC + cc] = s / k;
  }
  const coarse = (lat, lon) => Math.min(CR - 1, Math.max(0, Math.round((N - lat) * 300))) * CC + Math.min(CC - 1, Math.max(0, Math.round((lon - W) * 300)));

  // ---------- junctions: points used twice, plus both ends of every way ----------
  // Sorting a copy of the keys finds them in 8 bytes a point; a hash map of every point would take ten times that.
  let K = new Float64Array(np / 2 + 2 * ways.length);
  for (let i = 0; i < np; i += 2) K[i >> 1] = key(P[i], P[i + 1]);
  ways.forEach((w, i) => { const z = w.o + 2 * w.n - 2; K[np / 2 + 2 * i] = key(P[w.o], P[w.o + 1]); K[np / 2 + 2 * i + 1] = key(P[z], P[z + 1]); }); // ends count twice already
  K.sort();
  let nj = 0; for (let i = 1; i < K.length; i++) if (K[i] === K[i - 1] && (!nj || K[nj - 1] !== K[i])) K[nj++] = K[i];
  const J = K.slice(0, nj); K = null; // sorted junction keys; a junction's number is its place in this list
  const nodeOf = k => { let lo = 0, hi = nj - 1; while (lo <= hi) { const m = (lo + hi) >> 1; if (J[m] < k) lo = m + 1; else if (J[m] > k) hi = m - 1; else return m; } return -1; };

  // ---------- ways -> segments between junctions, in typed columns (an object per segment would take five times the memory) ----------
  const mphLand = tagMph > tagBare; // a bare maxspeed number is km/h by the OSM rule, except where mappers plainly mean mph
  let cap = 1 << 16, ne = 0;
  const i32 = () => new Int32Array(cap), u8 = () => new Uint8Array(cap), G = { w: i32(), s: i32(), i: i32(), a: i32(), b: i32(), len: i32(), cw: i32(), cl: i32(), sig: u8(), stop: u8(), ford: u8() };
  ways.forEach((w, wi) => {
    const cv = curvature(P, w.o, w.n, UX, UY), v = w.speed * (w.mph || mphLand ? 1 : 0.621371);
    w.v = v >= 5 ? Math.min(120, Math.round(v)) : MPH[w.cls];
    let s = 0;
    for (let i = 1; i < w.n; i++) {
      if (i < w.n - 1 && nodeOf(key(P[w.o + 2 * i], P[w.o + 2 * i + 1])) < 0) continue;
      let len = 0, cw = 0, cl = 0, sig = 0, stop = 0, ford = w.flags & 2 ? 1 : 0;
      for (let j = s; j < i; j++) { len += cv.L[j]; cw += cv.cw[j]; cl += cv.cl[j]; }
      for (let j = s; j <= i; j++) {
        const k = key(P[w.o + 2 * j], P[w.o + 2 * j + 1]), c = sigAt.get(k), half = j === s || j === i ? 1 : 2; // end vertices are shared with the next segment
        if (c === 1) sig += half; else if (c === 2) stop += half;
        if (fordAt.has(k)) ford = 1;
      }
      const a = nodeOf(key(P[w.o + 2 * s], P[w.o + 2 * s + 1])), b = nodeOf(key(P[w.o + 2 * i], P[w.o + 2 * i + 1]));
      if (a !== b && len > 0) {
        if (ne === cap) { cap *= 2; for (const k in G) { const big = new G[k].constructor(cap); big.set(G[k]); G[k] = big; } }
        G.w[ne] = wi; G.s[ne] = s; G.i[ne] = i; G.a[ne] = a; G.b[ne] = b; G.len[ne] = Math.max(1, Math.round(len)); G.cw[ne] = Math.round(cw); G.cl[ne] = Math.round(cl);
        G.sig[ne] = Math.min(255, sig); G.stop[ne] = Math.min(255, stop); G.ford[ne] = ford; ne++; // sig and stop are counted in halves
      }
      s = i;
    }
  });
  tidy();
  const midOf = x => ways[G.w[x]].o + 2 * (G.s[x] + ((G.i[x] - G.s[x] + 1) >> 1)); // index in P of a segment's middle point
  console.error('segments', ne, 'junctions', nj);

  // Local-street density in 520 m cells, counted before pruning: cul-de-sacs are what make a suburb a suburb.
  const UC = 520, ugrid = new Map();
  for (let x = 0; x < ne; x++) if (ways[G.w[x]].cls === 6) { const m = midOf(x), k = gkey(Math.floor(P[m] * UY / UC), Math.floor(P[m + 1] * UX / UC)); ugrid.set(k, (ugrid.get(k) || 0) + G.len[x]); }
  const urbanAt = (la6, lo6) => { let s = 0; const r = Math.floor(la6 * UY / UC), c = Math.floor(lo6 * UX / UC); for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) s += ugrid.get(gkey(r + i, c + j)) || 0; return clamp01((s / 1000 - 6) / 20); }; // metres of local street per ~1.5 km window

  // ---------- prune dead ends (cul-de-sacs, ranch driveways), keep the main network ----------
  const deg = new Int32Array(nj), head = new Int32Array(nj + 1), adj = new Int32Array(2 * ne); // adj[head[n] .. head[n + 1]] = the segments at junction n
  for (let x = 0; x < ne; x++) { head[G.a[x] + 1]++; head[G.b[x] + 1]++; }
  for (let n = 0; n < nj; n++) { deg[n] = head[n + 1]; head[n + 1] += head[n]; }
  { const fill = head.slice(0, nj); for (let x = 0; x < ne; x++) { adj[fill[G.a[x]]++] = x; adj[fill[G.b[x]]++] = x; } }
  const other = (x, n) => G.a[x] === n ? G.b[x] : G.a[x], dead = new Uint8Array(ne), stack = [];
  for (let n = 0; n < nj; n++) if (deg[n] === 1) stack.push(n);
  while (stack.length) {
    const n = stack.pop(); if (deg[n] !== 1) continue;
    let x = head[n]; while (dead[adj[x]]) x++;
    dead[adj[x]] = 1; deg[n] = 0;
    const o = other(adj[x], n); if (--deg[o] === 1) stack.push(o);
  }
  const comp = new Int32Array(nj).fill(-1); let best = -1, bestSize = 0;
  for (let s = 0, c = 0; s < nj; s++) {
    if (comp[s] >= 0 || !deg[s]) continue;
    let size = 0; const q = [s]; comp[s] = c;
    while (q.length) { const n = q.pop(); size++; for (let i = head[n]; i < head[n + 1]; i++) if (!dead[adj[i]]) { const o = other(adj[i], n); if (comp[o] < 0) { comp[o] = c; q.push(o); } } }
    if (size > bestSize) { bestSize = size; best = c; } c++;
  }
  const keep = []; for (let x = 0; x < ne; x++) if (!dead[x] && comp[G.a[x]] === best) keep.push(x);
  if (!keep.length) throw new Error('No connected roads found around that start.');
  const remap = new Int32Array(nj).fill(-1); let NN = 0;
  for (const x of keep) { if (remap[G.a[x]] < 0) remap[G.a[x]] = NN++; if (remap[G.b[x]] < 0) remap[G.b[x]] = NN++; }
  const nodeLat = new Float64Array(NN), nodeLon = new Float64Array(NN);
  for (let i = 0; i < nj; i++) if (remap[i] >= 0) { nodeLat[remap[i]] = (Math.floor(J[i] / 2 ** 24) + S6) / 1e6; nodeLon[remap[i]] = (J[i] % 2 ** 24 + W6) / 1e6; }
  console.error('after pruning: segments', keep.length, 'junctions', NN);
  tidy();

  const nearWater = (la6, lo6, maxM) => { // -> [distance, name index] of the closest water point, or null
    let bd = maxM, bn = -1; const r = Math.floor(la6 * UY / WC), c = Math.floor(lo6 * UX / WC);
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) { const q = wgrid.get(gkey(r + i, c + j)); if (q) for (let k = 0; k < q.length; k += 3) { const d = Math.hypot((q[k + 1] - lo6) * UX, (q[k] - la6) * UY); if (d < bd) { bd = d; bn = q[k + 2]; } } }
    return bn < 0 ? null : [bd, bn];
  };

  // ---------- write: per-segment terrain, water and urban scores, then the file ----------
  const NE = keep.length, n32 = () => new Int32Array(NE), n8 = () => new Uint8Array(NE), pct = x => Math.round(x * 100);
  const A = { nodeLat, nodeLon, a: n32(), b: n32(), len: n32(), cw: n32(), cl: n32(), name: n32(), cls: n8(), ow: new Int8Array(NE), mph: n8(), flags: n8(), sig: n8(), stop: n8(),
    relief: n8(), ridge: n8(), water: n8(), urban: n8(), ptOff: new Int32Array(NE + 1), pt: null, dem };
  let total = 0; for (const x of keep) total += G.i[x] - G.s[x] + 1;
  const pt = A.pt = new Int32Array(total * 2), outNames = [''], nmap = new Int32Array(names.length).fill(-1), seenCross = new Set(); nmap[0] = 0;
  let at = 0;
  keep.forEach((x, y) => {
    const w = ways[G.w[x]], n = G.i[x] - G.s[x] + 1, o = w.o + 2 * G.s[x], ford = G.ford[x]; let rel = 0, ridge = 0, wet = 0;
    for (let q = o; q < o + 2 * n; q += 2) {
      const lat = P[q] / 1e6, lon = P[q + 1] / 1e6, ci = coarse(lat, lon);
      rel += clamp01((relief[ci] - 25) / 90);
      ridge += clamp01((demAt(lat, lon) - mean2k[ci] - 5) / 35);
      if (nearWater(P[q], P[q + 1], 250)) wet++;
    }
    const m = midOf(x);
    if (ford || w.bridge) { // river crossings are worth a pin
      const nw = nearWater(P[m], P[m + 1], ford ? 150 : 60);
      if (ford || (nw && wbig[nw[1]])) {
        const river = nw ? wnames[nw[1]] : '', lat = P[m] / 1e6, lon = P[m + 1] / 1e6, k = river + ':' + lat.toFixed(2) + ':' + lon.toFixed(2);
        if (!seenCross.has(k)) { seenCross.add(k); pois.push({ t: 'cross', n: ford ? `Low-water crossing${river ? ' · ' + river : ''}` : `Bridge over ${river}`, lat: +lat.toFixed(5), lon: +lon.toFixed(5), r: 80 }); }
      }
    }
    if (nmap[w.ni] < 0) { nmap[w.ni] = outNames.length; outNames.push(names[w.ni]); }
    A.a[y] = remap[G.a[x]]; A.b[y] = remap[G.b[x]]; A.len[y] = G.len[x]; A.cw[y] = G.cw[x]; A.cl[y] = G.cl[x]; A.name[y] = nmap[w.ni]; A.cls[y] = w.cls; A.ow[y] = w.ow; A.mph[y] = w.v;
    A.flags[y] = (w.flags & 5) | (ford ? 2 : 0); A.sig[y] = G.sig[x]; A.stop[y] = G.stop[x];
    A.relief[y] = pct(rel / n); A.ridge[y] = pct(ridge / n); A.water[y] = pct(wet / n); A.urban[y] = pct(urbanAt(P[m], P[m + 1]));
    A.ptOff[y] = at; pt.set(P.subarray(o, o + 2 * n), at); at += 2 * n;
  });
  A.ptOff[NE] = at;
  say('Saving the area');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  writeArea(out, { meta: { S, W, N, E, rows: ROWS, cols: COLS, kx: KX, ky: KY, built: new Date().toISOString().slice(0, 10), cells: [done, cells.length] }, names: outNames, pois }, A);

  // ---------- report ----------
  const mi = m => (m / 1609.34).toFixed(0), sum = f => keep.reduce((s, x) => s + f(x), 0), mem = process.memoryUsage();
  console.error(`roads ${mi(sum(x => G.len[x]))} mi | curves ${mi(sum(x => G.cl[x]))} mi | unpaved ${mi(sum(x => ways[G.w[x]].flags & 1 ? G.len[x] : 0))} mi | pois ${pois.length} ${JSON.stringify(pois.reduce((m, p) => (m[p.t] = (m[p.t] || 0) + 1, m), {}))}`);
  const by = new Map();
  for (const x of keep) { const w = ways[G.w[x]]; if (w.ni && w.cls < 6) { const r = by.get(w.ni) || { len: 0, cw: 0 }; r.len += G.len[x]; r.cw += G.cw[x]; by.set(w.ni, r); } }
  console.error('twistiest named roads (3+ mi):');
  [...by].filter(([, r]) => r.len > 4800).sort((x, y) => y[1].cw / y[1].len - x[1].cw / x[1].len).slice(0, 15).forEach(([n, r]) => console.error(`  ${(r.cw / r.len).toFixed(2)}  ${mi(r.len).padStart(3)} mi  ${names[n]}`));
  console.error(`${(fs.statSync(out).size / 1048576).toFixed(1)} MB in ${((Date.now() - t0) / 1000).toFixed(0)} s | speeds in ${mphLand ? 'mph' : 'km/h'} | heap ${Math.round(mem.heapUsed / 1048576)} MB, peak memory ${Math.round(process.resourceUsage().maxRSS / 1024)} MB`);
}

// ---------- self-check ----------
async function check() {
  const assert = require('assert');
  const els = [{ type: 'way', id: 1, tags: { name: 'Bob\'s "Road" }{][' }, geometry: [{ lat: 1, lon: 2 }, { lat: 1.5, lon: 2.5 }] }, { type: 'node', id: 2, lat: 1, lon: 2, tags: { name: 'Café \\' } }];
  const doc = Buffer.from(JSON.stringify({ version: 0.6, osm3s: { copyright: 'a {b} ] "c"' }, elements: els }, null, 1));
  const chunks = size => { const out = []; for (let i = 0; i < doc.length; i += size) out.push(doc.subarray(i, i + size)); return out; };
  for (const size of [1, 7, 1e6]) { const got = []; assert.deepStrictEqual(await scan(chunks(size), e => got.push(e)), { bytes: doc.length, over: false }); assert.deepStrictEqual(got, els, `elements differ at chunk size ${size}`); }
  assert((await scan(chunks(16), () => {}, 40)).over, 'must stop at the byte limit');
  await assert.rejects(scan([Buffer.from('{"elements": [\n\n  ],\n"remark": "runtime error: Query timed out"\n}')], () => {}), /timed out/);
  await assert.rejects(scan([Buffer.from('<html><style>a{b}</style>busy</html>')], () => {}), /broken/);
  await assert.rejects(scan([doc.subarray(0, doc.length - 5)], () => {}), /broken/);
  const f = path.join(require('os').tmpdir(), `moto-check-${process.pid}.bin`), A = { x: Float64Array.of(1.5, -2), y: Int8Array.of(-1, 0, 1), z: Int32Array.of(7) };
  writeArea(f, { meta: { S: 1 }, names: ['', 'é'], pois: [] }, A);
  const back = readArea(f); fs.rmSync(f);
  assert.deepStrictEqual([back.meta, back.names, back.A], [{ S: 1 }, ['', 'é'], A]);
  assert.deepStrictEqual([tileName(29, -99), tileName(-34, 151), boxAround(30, -99.25)], ['N29W099', 'S34E151', [29.5, -99.8274, 30.5, -98.6726]]);
  console.log('ok');
}

module.exports = { readArea };
if (require.main === module) (async () => {
  const a = process.argv.slice(2), lat = +a[0], lon = +a[1];
  if (a[0] === '--check') return check();
  if (a[0] === 'home') return build(HOME, path.join(__dirname, 'data', 'home.bin'), Infinity);
  if (!(Math.abs(lat) <= 70 && Math.abs(lon) <= 180) || !a[2]) throw new Error('usage: node build.js home | node build.js <lat> <lon> <out.bin> | node build.js --check');
  await build(boxAround(lat, lon), a[2], BUDGET);
})().catch(e => { console.error(e.message); process.exit(1); });
