// Ocean currents, plain and turned, in several projections.
//
// Surface geostrophic currents (Copernicus Marine DUACS, 0.125 degree,
// daily) are read in the browser from the service's public Zarr store and
// drawn twice per view: as stored, with the east and north components used
// as the map's x and y (what a plain warp of the two bands gives), and
// turned to the map's axes by wxy-warp's rotation (wasm `turnUv`, the turn
// `wxy warp --frame east-north` makes; design m39).

import init, { Transform, turnUv } from "./pkg/wxy_web.js";
import { bloscDecode } from "./blosc.js";

const PRODUCT = "SEALEVEL_GLO_PHY_L4_NRT_008_046";
const DATASET = "cmems_obs-sl_glo_phy-ssh_nrt_allsat-l4-duacs-0.125deg_P1D";
const STORE = `https://s3.waw3-1.cloudferro.com/mdl-arco-time-045/arco/${PRODUCT}/${DATASET}_202506/timeChunked.zarr/`;
const EPOCH_1950 = -7305; // 1950-01-01 in days since 1970
const DAY_MS = 86400000;

// Each view: a CRS, a centre (lon, lat) and a half width in metres.
const VIEWS = [
  { id: "south", crs: "EPSG:3031", centre: [0, -90], half: 5.3e6, big: true,
    title: "Southern Ocean, south polar stereographic (EPSG:3031)",
    note: "The plain map's arrows all keep the source's east and north as the map's right and up, so the Antarctic Circumpolar Current, which runs east (clockwise here), points every which way. Turned, it circles the continent. The turn is minus the longitude: none at 0 degrees, half a turn at 180." },
  { id: "drake", crs: "EPSG:3031", centre: [-62, -58], half: 1.0e6,
    title: "Drake Passage and the Scotia Sea, EPSG:3031",
    note: "Near 60 W the plain arrows are about 60 degrees off: only once turned do the jets' arrows run along the bands of fast water, not across them." },
  { id: "arctic", crs: "EPSG:3413", centre: [0, 76], half: 1.4e6,
    title: "Nordic Seas and Fram Strait, north polar stereographic (EPSG:3413)",
    note: "This grid's lon_0 is 45 W, so on the prime meridian every plain arrow is 45 degrees off, and more to the east, over the Barents Sea." },
  { id: "gulf", crs: "+proj=lcc +lat_0=40 +lon_0=-96 +lat_1=20 +lat_2=60 +datum=WGS84 +units=m",
    centre: [-66, 38], half: 1.3e6,
    title: "Gulf Stream, North America Lambert conformal conic (lon_0 96 W)",
    note: "Thirty degrees of longitude east of this map's centre the grid's north leans 20 to 30 degrees: small enough to miss by eye, large enough to bias a transport or a trajectory." },
  { id: "agulhas", crs: "+proj=eqearth +lon_0=150 +datum=WGS84 +units=m", centre: [22, -38], half: 1.3e6,
    title: "Agulhas retroflection, Equal Earth centred on 150 E",
    note: "Far from the centre of a world equal-area map, the meridians lean and the map shears: the turn is not a rotation any more. Turned arrows follow the motion on the map and keep their speed." },
  { id: "eac", crs: "EPSG:32756", centre: [153.5, -33], half: 6e5,
    title: "East Australian Current, UTM zone 56 S (EPSG:32756)",
    note: "The control: near a UTM zone's central meridian (153 E) the grid's north is true north to within a degree or two, and a plain warp is nearly right." },
];

const $ = (id) => document.getElementById(id);
const status = (msg, err = false) => { const s = $("status"); s.textContent = msg; s.className = err ? "error" : ""; };

async function getBytes(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} for ${url.slice(url.lastIndexOf("/", url.length - 2) + 1)}`);
  return new Uint8Array(await r.arrayBuffer());
}

// ---- the store ------------------------------------------------------------

const S = { bytes: 0 };

async function openStore() {
  const meta = JSON.parse(new TextDecoder().decode(await getBytes(STORE + ".zmetadata"))).metadata;
  const u = meta["ugos/.zarray"], t = meta["time/.zarray"];
  if (u.compressor?.id !== "blosc" || u.dtype !== "<i4" || u.order !== "C") throw new Error("unexpected array encoding");
  if (u.shape[1] !== 1440 || u.shape[2] !== 2880) throw new Error("unexpected grid");
  S.shape = u.shape; S.chunks = u.chunks; S.fill = u.fill_value;
  S.uscale = meta["ugos/.zattrs"].scale_factor ?? 1;
  S.vscale = meta["vgos/.zattrs"].scale_factor ?? 1;
  S.res = 0.125; S.lat0 = -90; S.lon0 = -180;
  const nt = t.shape[0], tc = t.chunks[0];
  const parts = await Promise.all(Array.from({ length: Math.ceil(nt / tc) }, (_, i) => getBytes(`${STORE}time/${i}`).then(bloscDecode)));
  S.days = new Map();
  let i = 0;
  for (const p of parts) {
    for (const d of new Float32Array(p.buffer, p.byteOffset, p.byteLength / 4)) {
      if (i < nt && Number.isFinite(d)) S.days.set(Math.round(d) + EPOCH_1950, i);
      i++;
    }
  }
  const keys = [...S.days.keys()].sort((a, b) => a - b);
  S.first = keys[0]; S.last = keys[keys.length - 1];
}

// One day's rows of chunks (512 rows of latitude each), fetched as views ask.
class Day {
  constructor(day) { this.day = day; this.ti = S.days.get(day); this.rows = new Map(); }
  row(r) {
    if (!this.rows.has(r)) {
      const p = Promise.all(["ugos", "vgos"].map((n) => this.readRow(n, r)));
      p.catch(() => this.rows.delete(r));
      this.rows.set(r, p);
    }
    return this.rows.get(r);
  }
  async readRow(name, r) {
    const [, ch, cw] = S.chunks, w = S.shape[2], h = Math.min(ch, S.shape[1] - r * ch), nc = Math.ceil(w / cw);
    const out = new Int32Array(w * h);
    await Promise.all(Array.from({ length: nc }, async (_, c) => {
      const z = await getBytes(`${STORE}${name}/${this.ti}.${r}.${c}`);
      S.bytes += z.byteLength;
      const raw = bloscDecode(z);
      const a = new Int32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
      const cols = Math.min(cw, w - c * cw);
      for (let y = 0; y < h; y++) out.set(a.subarray(y * cw, y * cw + cols), y * w + c * cw);
    }));
    return out;
  }
  async need(lats) {
    const ch = S.chunks[1], rows = new Set();
    for (const lat of lats) {
      if (!Number.isFinite(lat)) continue;
      const j = Math.floor((lat - S.lat0) / S.res);
      for (const jj of [j - 1, j, j + 1]) if (jj >= 0 && jj < S.shape[1]) rows.add(Math.floor(jj / ch));
    }
    const got = await Promise.all([...rows].map(async (r) => [r, await this.row(r)]));
    for (const [r, uv] of got) this[`r${r}`] = uv;
  }
  // [u, v] in m/s at lon, lat, bilinear between cell centres; null where missing
  sample(lon, lat) {
    const w = S.shape[2], ch = S.chunks[1];
    let fx = (lon - S.lon0) / S.res - 0.5;
    fx = ((fx % w) + w) % w;
    const fy = (lat - S.lat0) / S.res - 0.5;
    const i = Math.floor(fx), j = Math.floor(fy), a = fx - i, t = fy - j;
    if (j < 0 || j + 1 >= S.shape[1]) return null;
    const i1 = (i + 1) % w;
    let uu = 0, vv = 0;
    const wt = [(1 - a) * (1 - t), a * (1 - t), (1 - a) * t, a * t];
    const cells = [[j, i], [j, i1], [j + 1, i], [j + 1, i1]];
    for (let n = 0; n < 4; n++) {
      const [jj, ii] = cells[n], r = Math.floor(jj / ch), uv = this[`r${r}`];
      if (!uv) return null;
      const k = (jj - r * ch) * w + ii, u = uv[0][k], v = uv[1][k];
      if (u === S.fill || v === S.fill) return null;
      uu += u * wt[n]; vv += v * wt[n];
    }
    return [uu * S.uscale, vv * S.vscale];
  }
}

// ---- drawing --------------------------------------------------------------

const SPEED = [[0, [255, 255, 255]], [0.1, [204, 227, 253]], [0.25, [132, 185, 243]], [0.45, [51, 140, 237]], [0.7, [27, 100, 190]], [1.0, [14, 61, 126]]];
const LAND = [226, 226, 226];
function speedColour(s) {
  if (s >= 1) return SPEED[SPEED.length - 1][1];
  for (let k = 1; k < SPEED.length; k++) {
    const [b, cb] = SPEED[k];
    if (s <= b) {
      const [a, ca] = SPEED[k - 1], f = (s - a) / (b - a);
      return ca.map((c, n) => c + f * (cb[n] - c));
    }
  }
  return SPEED[0][1];
}
// angle in degrees, -180..180: blue (negative) through grey to red
function angleColour(d) {
  const f = Math.max(-1, Math.min(1, d / 180));
  const mid = [239, 239, 239], neg = [14, 61, 126], pos = [163, 36, 27];
  const e = f < 0 ? neg : pos, g = Math.abs(f) ** 0.8;
  return mid.map((c, n) => c + g * (e[n] - c));
}

function extentOf(view, tr) {
  const [cx, cy] = view.centre[1] === -90 || view.centre[1] === 90 ? [0, 0] : tr.forward(Float64Array.from(view.centre));
  return [cx - view.half, cx + view.half, cy - view.half, cy + view.half];
}

// cell centres of an ncol x nrow grid over extent, interleaved x, y
function centres(ext, ncol, nrow) {
  const dx = (ext[1] - ext[0]) / ncol, dy = (ext[3] - ext[2]) / nrow, xy = new Float64Array(2 * ncol * nrow);
  let k = 0;
  for (let r = 0; r < nrow; r++) for (let c = 0; c < ncol; c++) { xy[k++] = ext[0] + (c + 0.5) * dx; xy[k++] = ext[3] - (r + 0.5) * dy; }
  return xy;
}

const ARROW_PX = 22, ARROW_PX_BIG = 26;
const MS_PER_GAP = 0.5; // 0.5 m/s spans the gap between arrows

async function drawView(view, day, el, background) {
  const tr = new Transform("EPSG:4326", view.crs);
  const ext = extentOf(view, tr);
  const size = view.big ? 560 : 380, px = 2, n = size / px;
  // lon/lat of the background's cells and of the arrow lattice
  const ll = tr.inverse(centres(ext, n, n));
  const na = Math.round(size / (view.big ? ARROW_PX_BIG : ARROW_PX)), all = tr.inverse(centres(ext, na, na));
  const lats = [];
  for (let k = 1; k < ll.length; k += 2 * 7) lats.push(ll[k]);
  for (let k = 1; k < all.length; k += 2) lats.push(all[k]);
  await day.need(lats);

  // arrows: sampled, then turned by wxy-warp
  const m = na * na, u = new Float64Array(m), v = new Float64Array(m);
  for (let k = 0; k < m; k++) {
    const s = day.sample(all[2 * k], all[2 * k + 1]);
    u[k] = s ? s[0] : NaN; v[k] = s ? s[1] : NaN;
  }
  const step = (ext[1] - ext[0]) / na;
  const gt = [ext[0], step, 0, ext[3], 0, -step];
  const t0 = performance.now();
  const uv = turnUv("EPSG:4326", "east-north", view.crs, gt, na, na, u, v);
  const turnMs = performance.now() - t0;
  const ru = uv.subarray(0, m), rv = uv.subarray(m);

  // background: speed, or the angle a plain warp misses
  let bg;
  if (background === "angle") {
    const one = new Float64Array(n * n).fill(1), zero = new Float64Array(n * n);
    const g = [ext[0], (ext[1] - ext[0]) / n, 0, ext[3], 0, -(ext[3] - ext[2]) / n];
    const a = turnUv("EPSG:4326", "east-north", view.crs, g, n, n, one, zero);
    bg = (k) => (day.sample(ll[2 * k], ll[2 * k + 1]) ? angleColour((Math.atan2(a[n * n + k], a[k]) * 180) / Math.PI) : LAND);
  } else {
    bg = (k) => { const s = day.sample(ll[2 * k], ll[2 * k + 1]); return s ? speedColour(Math.hypot(s[0], s[1])) : LAND; };
  }
  const img = new ImageData(n, n);
  for (let k = 0; k < n * n; k++) {
    const c = Number.isFinite(ll[2 * k]) ? bg(k) : LAND;
    img.data[4 * k] = c[0]; img.data[4 * k + 1] = c[1]; img.data[4 * k + 2] = c[2]; img.data[4 * k + 3] = 255;
  }
  const off = new OffscreenCanvas(n, n);
  off.getContext("2d").putImageData(img, 0, 0);

  // the angle stats, over arrows faster than 0.05 m/s
  const turns = [];
  for (let k = 0; k < m; k++) {
    if (!(Math.hypot(u[k], v[k]) > 0.05)) continue;
    let d = Math.atan2(rv[k], ru[k]) - Math.atan2(v[k], u[k]);
    d = ((d + 3 * Math.PI) % (2 * Math.PI)) - Math.PI;
    turns.push(Math.abs((d * 180) / Math.PI));
  }
  turns.sort((a, b) => a - b);
  const med = turns.length ? turns[Math.floor(turns.length / 2)] : NaN, max = turns.length ? turns[turns.length - 1] : NaN;

  for (const [canvas, a, b] of [[el.plain, u, v], [el.turned, ru, rv]]) {
    canvas.width = size; canvas.height = size;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(off, 0, 0, size, size);
    drawArrows(ctx, a, b, na, size / na);
  }
  el.stats.textContent = turns.length
    ? `Turn between the two: median ${med.toFixed(1)} degrees, largest ${max.toFixed(0)} degrees, over ${turns.length} arrows (wxy-warp turned ${m} in ${turnMs.toFixed(0)} ms).`
    : "No currents in view.";
}

function drawArrows(ctx, u, v, na, gap) {
  const k = gap / MS_PER_GAP, arrows = [];
  for (let r = 0; r < na; r++) for (let c = 0; c < na; c++) {
    const i = r * na + c, sp = Math.hypot(u[i], v[i]);
    if (!(sp > 0.01)) continue;
    const len = Math.min(1.6 * gap, sp * k), cx = (c + 0.5) * gap, cy = (r + 0.5) * gap;
    const dx = (u[i] / sp) * len, dy = (-v[i] / sp) * len;
    arrows.push([cx - dx / 2, cy - dy / 2, cx + dx / 2, cy + dy / 2, len]);
  }
  ctx.lineCap = "round"; ctx.lineJoin = "round";
  for (const [w, col] of [[3, "rgba(255,255,255,0.75)"], [1.3, "#191919"]]) {
    ctx.lineWidth = w; ctx.strokeStyle = col; ctx.beginPath();
    for (const [ax, ay, bx, by, len] of arrows) {
      ctx.moveTo(ax, ay); ctx.lineTo(bx, by);
      if (len < 3) continue;
      const h = Math.min(6, 0.3 * len + 1.5), a = Math.atan2(by - ay, bx - ax);
      ctx.moveTo(bx - h * Math.cos(a - 0.5), by - h * Math.sin(a - 0.5));
      ctx.lineTo(bx, by);
      ctx.lineTo(bx - h * Math.cos(a + 0.5), by - h * Math.sin(a + 0.5));
    }
    ctx.stroke();
  }
}

// ---- page -----------------------------------------------------------------

function build() {
  const host = $("views"), els = new Map();
  for (const v of VIEWS) {
    const sec = document.createElement("section");
    sec.className = v.big ? "view big" : "view";
    sec.innerHTML = `<h2>${v.title}</h2><p class="note">${v.note}</p>
      <div class="pair"><figure><canvas></canvas><figcaption>Plain: east and north drawn as the map's x and y</figcaption></figure>
      <figure><canvas></canvas><figcaption>Turned to the map's axes (wxy-warp)</figcaption></figure></div>
      <p class="stats"></p><p class="crs"><code>${v.crs}</code></p>`;
    host.appendChild(sec);
    const [plain, turned] = sec.querySelectorAll("canvas");
    els.set(v.id, { plain, turned, stats: sec.querySelector(".stats") });
  }
  return els;
}

const iso = (d) => new Date(d * DAY_MS).toISOString().slice(0, 10);

async function main() {
  const els = build();
  status("Loading wxylib (wasm) and the store's metadata ...");
  await init();
  await openStore();
  const date = $("date");
  date.min = iso(S.first); date.max = iso(S.last); date.value = iso(S.last);
  const run = async () => {
    let d = Math.round(Date.parse(date.value) / DAY_MS);
    while (d > S.first && !S.days.has(d)) d--;
    const day = new Day(d), bg = $("background").value;
    for (const v of VIEWS) {
      status(`${iso(d)}: ${v.title} ...`);
      try { await drawView(v, day, els.get(v.id), bg); }
      catch (e) { els.get(v.id).stats.textContent = `Failed: ${e.message}`; }
    }
    status(`${iso(d)}, ${(S.bytes / 1e6).toFixed(1)} MB read from the Zarr store so far.`);
  };
  $("background").addEventListener("change", () => {
    const a = $("background").value === "angle";
    $("legend-speed").hidden = a; $("legend-angle").hidden = !a;
  });
  date.addEventListener("change", run);
  $("background").addEventListener("change", run);
  await run();
}

main().catch((e) => status(e.message, true));
