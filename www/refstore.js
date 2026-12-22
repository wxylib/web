// Virtual stores as Zarr v3 key/value stores for the page: Icechunk,
// Kerchunk Parquet and byterefs (mdim-refs) flat tables. Each opens to
// { kind, url, store, getJson }, where `store.get(key)` resolves to the
// bytes of a key (a `zarr.json` document or a chunk) or to null. The
// wasm reader (Zarr.openStore) asks for keys and decodes the chunks; how
// a chunk's bytes are found (a manifest, a Parquet row, a table row) is
// the business of this module.
//
// The documents given are Zarr v3, whatever the store holds: Kerchunk's
// Zarr v2 metadata and a table's codec rows are rewritten, and the TIFF
// horizontal predictor (imagecodecs `imagecodecs_delta` along the last
// axis) is named `HorizontalDeltaCodec`, the codec the wasm reader has.
// A root group that lists no `multiscales` gets one when its arrays say
// which is an overview of which (`overview_of`, as byterefs proposal
// 0006 writes): finest first, each level with its own transform.

const CDN = "https://cdn.jsdelivr.net/npm";
const ICECHUNK = `${CDN}/@earthmover/icechunk@2.6.0`;
const HYPARQUET = [`${CDN}/hyparquet@1.31.4/+esm`, `${CDN}/hyparquet-compressors@1.1.2/+esm`];

const enc = new TextEncoder(), dec = new TextDecoder();
const asBytes = (doc) => enc.encode(JSON.stringify(doc));

// A source.coop page URL as the URL of its data.
export function dataUrl(url) {
  const m = /^https:\/\/source\.coop\/(.+)$/.exec(url.trim());
  return (m ? "https://data.source.coop/" + m[1] : url.trim()).replace(/\/+$/, "");
}

async function exists(url) {
  try {
    const r = await fetch(url, { headers: { Range: "bytes=0-0" } });
    await r.body?.cancel();
    return r.ok;
  } catch { return false; }
}

// What kind of virtual store is at `url`, and its directory: null when
// none is. A directory that holds icechunk/, kerchunk/ or flat/ views (as
// raad.virtualize publishes them) opens its Icechunk view, else Kerchunk,
// else flat; `prefer` picks one.
export async function detect(url, prefer = null) {
  const u = dataUrl(url);
  if (/\/arrays\.json$/.test(u)) return { kind: "flat", dir: u.replace(/\/arrays\.json$/, "") };
  if (/\/\.zmetadata$/.test(u)) return { kind: "kerchunk", dir: u.replace(/\/\.zmetadata$/, "") };
  const probes = { icechunk: "repo", kerchunk: ".zmetadata", flat: "arrays.json" };
  for (const [kind, file] of Object.entries(probes)) {
    if (await exists(`${u}/${file}`)) return { kind, dir: u };
  }
  const order = prefer ? [prefer, ...Object.keys(probes).filter((k) => k !== prefer)] : Object.keys(probes);
  for (const kind of order) {
    if (await exists(`${u}/${kind}/${probes[kind]}`)) return { kind, dir: `${u}/${kind}` };
  }
  return null;
}

// Open the virtual store at `url` (see `detect`).
export async function openVirtual(url, prefer = null) {
  const found = await detect(url, prefer);
  if (!found) throw new Error("no Icechunk repo, Kerchunk .zmetadata or byterefs arrays.json at " + url);
  const open = { icechunk: icechunkStore, kerchunk: kerchunkStore, flat: flatStore }[found.kind];
  const inner = await open(found.dir);
  const store = withMultiscales(inner);
  const getJson = async (key) => {
    key = key.replace(/^\/+/, "");
    const b = await store.get(key);
    if (!b) throw new Error(`no ${key} in the ${found.kind} store`);
    return JSON.parse(dec.decode(b));
  };
  return { kind: found.kind, url: found.dir, store, getJson, about: inner.about };
}

// ------------------------------------------------------------ v2 to v3

const DTYPES = { i1: "int8", u1: "uint8", b1: "bool", i2: "int16", u2: "uint16", f2: "float16", i4: "int32",
                 u4: "uint32", f4: "float32", i8: "int64", u8: "uint64", f8: "float64" };

function dataType(numpy) {
  const t = DTYPES[String(numpy).replace(/^[<>|=]/, "")];
  if (!t) throw new Error(`data type ${numpy} is not read`);
  return { name: t, endian: String(numpy)[0] === ">" ? "big" : "little" };
}

// Zarr v3 codecs for a Zarr v2 {compressor, filters} pair.
export function codecsV2(compressor, filters, numpy) {
  const { endian } = dataType(numpy);
  const out = [{ name: "bytes", configuration: { endian } }];
  for (const c of [...(filters || []), ...(compressor ? [compressor] : [])]) {
    const level = c.level ?? 1;
    switch (c.id) {
      case "imagecodecs_delta":
        if ((c.axis ?? -1) !== -1 || (c.dist ?? 1) !== 1) throw new Error(`delta filter ${JSON.stringify(c)} is not read`);
        out.unshift({ name: "HorizontalDeltaCodec" });   // acts on elements, ahead of bytes
        break;
      case "zlib": out.push({ name: "numcodecs.zlib", configuration: { level } }); break;
      case "gzip": out.push({ name: "gzip", configuration: { level } }); break;
      case "zstd": out.push({ name: "zstd", configuration: { level: c.level ?? 0, checksum: false } }); break;
      case "shuffle": out.push({ name: "numcodecs.shuffle", configuration: { elementsize: c.elementsize } }); break;
      default: throw new Error(`Zarr v2 codec ${c.id} is not read`);
    }
  }
  return out;
}

// A Zarr v3 codec list with imagecodecs' delta named as the reader knows it.
export function codecsV3(codecs) {
  return (codecs || []).map((c) => {
    if (c.name !== "imagecodecs_delta") return c;
    const k = c.configuration || {};
    if ((k.axis ?? -1) !== -1 || (k.dist ?? 1) !== 1) throw new Error(`delta codec ${JSON.stringify(c)} is not read`);
    return { name: "HorizontalDeltaCodec" };
  });
}

function arrayDoc({ shape, chunks, numpy, fill, codecs, attributes, dims }) {
  const doc = {
    zarr_format: 3, node_type: "array", shape, data_type: dataType(numpy).name,
    chunk_grid: { name: "regular", configuration: { chunk_shape: chunks } },
    chunk_key_encoding: { name: "default", configuration: { separator: "/" } },
    fill_value: fill ?? 0, codecs, attributes: attributes || {},
  };
  if (dims) doc.dimension_names = dims;
  return doc;
}

// A chunk key ("name/c/1/2") as its array and C-order index, or null.
function chunkOf(key, arrays) {
  const m = /^(.+)\/c\/(\d+(?:\/\d+)*)$/.exec(key);
  if (!m || !arrays.has(m[1])) return null;
  const a = arrays.get(m[1]), ix = m[2].split("/").map(Number);
  if (ix.length !== a.shape.length) return null;
  let i = 0;
  for (let d = 0; d < ix.length; d++) {
    const n = Math.ceil(a.shape[d] / a.chunks[d]);
    if (ix[d] >= n) return null;
    i = i * n + ix[d];
  }
  return { name: m[1], index: i, ix };
}

// The bytes of a chunk at `offset` in `url`.
async function range(url, offset, size) {
  const r = await fetch(url, { headers: { Range: `bytes=${offset}-${offset + size - 1}` } });
  if (r.status !== 206 && r.status !== 200) throw new Error(`HTTP ${r.status} for ${url}`);
  let b = new Uint8Array(await r.arrayBuffer());
  if (r.status === 200) b = b.slice(offset, offset + size);   // the server sent the whole file
  if (b.length !== size) throw new Error(`${url}: ${b.length} bytes at ${offset}, the reference says ${size}`);
  return b;
}

async function parquet() {
  const [h, c] = await Promise.all(HYPARQUET.map((u) => import(u)));
  return { ...h, compressors: c.compressors };
}

// ------------------------------------------------------------- Kerchunk

// fsspec's Parquet references: `.zmetadata` holds the Zarr v2 documents
// and `record_size`; `<array>/refs.<i>.parq` hold `record_size` rows each,
// one a chunk in C order: path, offset, size, raw.
async function kerchunkStore(dir) {
  const zm = await (await fetch(`${dir}/.zmetadata`)).json();
  const record = zm.record_size;
  if (!record) throw new Error(".zmetadata has no record_size: not a Kerchunk Parquet store");
  const doc = (k) => { const v = zm.metadata[k]; return typeof v === "string" ? JSON.parse(v) : v; };
  const arrays = new Map(), docs = new Map();
  for (const k of Object.keys(zm.metadata)) {
    const m = /^(.+)\/\.zarray$/.exec(k);
    if (!m) continue;
    const za = doc(k), attrs = { ...(doc(`${m[1]}/.zattrs`) || {}) };
    const dims = attrs._ARRAY_DIMENSIONS;
    delete attrs._ARRAY_DIMENSIONS;
    if (za.fill_value != null && attrs._FillValue == null) attrs._FillValue = za.fill_value;
    arrays.set(m[1], { shape: za.shape, chunks: za.chunks });
    docs.set(`${m[1]}/zarr.json`, arrayDoc({ shape: za.shape, chunks: za.chunks, numpy: za.dtype, fill: za.fill_value,
      codecs: codecsV2(za.compressor, za.filters, za.dtype), attributes: attrs, dims }));
  }
  docs.set("zarr.json", { zarr_format: 3, node_type: "group", attributes: doc(".zattrs") || {} });
  const pq = parquet(), files = new Map();
  const rows = (name, f) => {
    const key = `${name}/refs.${f}.parq`;
    if (!files.has(key)) {
      files.set(key, pq.then(async ({ parquetReadObjects, asyncBufferFromUrl, compressors }) => {
        const file = await asyncBufferFromUrl({ url: `${dir}/${key}` });
        return parquetReadObjects({ file, compressors, columns: ["path", "offset", "size", "raw"] });
      }));
    }
    return files.get(key);
  };
  return {
    about: `Kerchunk Parquet, ${arrays.size} arrays`,
    arrays: () => [...arrays.keys()],
    async get(key) {
      if (docs.has(key)) return asBytes(docs.get(key));
      const c = chunkOf(key, arrays);
      if (!c) return null;
      const r = (await rows(c.name, Math.floor(c.index / record)))[c.index % record];
      if (!r) return null;
      if (r.raw) return r.raw instanceof Uint8Array ? r.raw : enc.encode(r.raw);
      if (!r.path) return null;
      return range(new URL(r.path, dir + "/").href, Number(r.offset), Number(r.size));
    },
  };
}

// ------------------------------------------------------ byterefs (flat)

// A byterefs/0.1 (or mdim-refs/0.2) table: arrays.json describes the
// arrays and the remap rules, refs_<array>.parquet has a row per chunk
// (dim_0.., present, path, offset, size, data).
async function flatStore(dir) {
  const meta = await (await fetch(`${dir}/arrays.json`)).json();
  if (!/^(byterefs|mdim-refs)\//.test(String(meta.format_version))) {
    throw new Error(`not a byterefs table: ${meta.format_version}`);
  }
  const target = meta.meta?.default_target ?? meta.remap?.[0]?.target;
  const rules = (meta.remap || []).filter((r) => r.target === target).sort((a, b) => b.prefix.length - a.prefix.length);
  const resolve = (p) => {
    for (const r of rules) if (p.startsWith(r.prefix)) { p = r.replacement + p.slice(r.prefix.length); break; }
    p = p.replace(/^\/vsicurl\//, "");
    return new URL(p, dir + "/").href;
  };
  const arrays = new Map(), docs = new Map();
  for (const row of meta.arrays) {
    if (row.storage !== "referenced") continue;
    const attrs = { ...(row.attrs || {}) };
    const fill = row.fill == null ? null : Number(row.fill);
    arrays.set(row.array, { shape: row.shape, chunks: row.chunks });
    docs.set(`${row.array}/zarr.json`, arrayDoc({ shape: row.shape, chunks: row.chunks, numpy: row.dtype, fill,
      codecs: codecsV2(row.codec?.compressor, row.codec?.filters, row.dtype), attributes: attrs, dims: row.dims }));
  }
  docs.set("zarr.json", { zarr_format: 3, node_type: "group", attributes: meta.meta || {} });
  const pq = parquet(), tables = new Map();
  const table = (name) => {
    if (!tables.has(name)) {
      tables.set(name, pq.then(async ({ parquetReadObjects, asyncBufferFromUrl, compressors }) => {
        const file = await asyncBufferFromUrl({ url: `${dir}/refs_${name}.parquet` });
        const rows = await parquetReadObjects({ file, compressors });
        const n = arrays.get(name).shape.length, byKey = new Map();
        for (const r of rows) byKey.set(Array.from({ length: n }, (_, d) => Number(r[`dim_${d}`])).join("/"), r);
        return byKey;
      }));
    }
    return tables.get(name);
  };
  return {
    about: `${meta.format_version} table, ${arrays.size} arrays`,
    arrays: () => [...arrays.keys()],
    async get(key) {
      if (docs.has(key)) return asBytes(docs.get(key));
      const c = chunkOf(key, arrays);
      if (!c) return null;
      const r = (await table(c.name)).get(c.ix.join("/"));
      if (!r || !Number(r.present)) return null;
      if (r.offset == null) return r.data ? (r.data instanceof Uint8Array ? r.data : enc.encode(r.data)) : null;
      return range(resolve(typeof r.path === "string" ? r.path : dec.decode(r.path)), Number(r.offset), Number(r.size));
    },
  };
}

// ------------------------------------------------------------- Icechunk

// An Icechunk repository read with Earthmover's icechunk-js browser build
// (wasm): fetch storage for the repository, and its HTTP virtual-chunk
// fetcher for chunks that are byte ranges of other files. Virtual chunks
// are read only from the repository's own origin, which is authorised
// here; a repository whose chunks are elsewhere needs those prefixes too.
async function icechunkStore(dir) {
  const ic = await import(`${ICECHUNK}/web.mjs`);
  const { createFetchStorage } = ic;
  const { createHttpVirtualChunkFetcher } = await import(`${ICECHUNK}/http-virtual-chunks.mjs`);
  const origin = new URL(dir).origin + "/";
  const repo = await ic.Repository.open(createFetchStorage(dir), undefined, { [origin]: null });
  await repo.setHttpVirtualChunkFetcher(createHttpVirtualChunkFetcher());
  const session = await repo.readonlySession({ branch: "main" });
  const st = session.store;
  const keys = await st.list();
  const names = keys.filter((k) => /\/zarr\.json$/.test(k)).map((k) => k.replace(/\/zarr\.json$/, ""));
  const docs = new Map();
  return {
    about: `Icechunk, branch main, ${names.length} nodes`,
    arrays: () => names,
    async get(key) {
      if (/(^|\/)zarr\.json$/.test(key)) {
        if (!docs.has(key)) {
          docs.set(key, st.get(key).then((b) => {
            if (!b) return null;
            const doc = JSON.parse(dec.decode(b));
            if (doc.node_type === "array") doc.codecs = codecsV3(doc.codecs);
            return doc;
          }));
        }
        const doc = await docs.get(key);
        return doc ? asBytes(doc) : null;
      }
      return st.get(key);
    },
  };
}

// --------------------------------------------------------- multiscales

// The arrays' documents, then a `multiscales` layout over the array with
// the most overviews: itself and each `overview_of` it, by cell size.
async function overviewLayout(inner) {
  const metas = [];
  for (const name of inner.arrays()) {
    const b = await inner.get(`${name}/zarr.json`);
    if (!b) continue;
    const doc = JSON.parse(dec.decode(b));
    if (doc.node_type === "array" && Array.isArray(doc.attributes?.["spatial:transform"])) metas.push({ name, doc });
  }
  if (!metas.length) return null;
  const over = (m) => metas.filter((o) => o.doc.attributes.overview_of === m.name);
  const bases = metas.filter((m) => !m.doc.attributes.overview_of);
  const base = (bases.length ? bases : metas).reduce((a, b) => (over(b).length > over(a).length ? b : a));
  const cell = (m) => { const t = m.doc.attributes["spatial:transform"]; return Math.abs(t[0] * t[4] - t[1] * t[3]); };
  const levels = [base, ...over(base)].sort((a, b) => cell(a) - cell(b));
  return { layout: levels.map((m) => ({ asset: m.name })), arrays: metas.map((m) => m.name) };
}

function withMultiscales(inner) {
  let root = null;
  return {
    ...inner,
    async get(key) {
      if (key !== "zarr.json") return inner.get(key);
      if (!root) {
        root = (async () => {
          const b = await inner.get("zarr.json");
          const doc = b ? JSON.parse(dec.decode(b)) : { zarr_format: 3, node_type: "group", attributes: {} };
          if (doc.node_type === "group" && !doc.attributes?.multiscales) {
            const ms = await overviewLayout(inner);
            if (ms) doc.attributes = { ...(doc.attributes || {}), multiscales: { layout: ms.layout } };
          }
          return doc;
        })();
      }
      return asBytes(await root);
    },
  };
}
