// Tests of the pure parts of www/refstore.js: Zarr v2 codecs as v3, the
// imagecodecs delta renamed, source.coop page URLs as data URLs.
// Run: node scripts/refstore-test.mjs
import assert from "node:assert/strict";
import { codecsV2, codecsV3, dataUrl } from "../www/refstore.js";

// a TIFF tile with DEFLATE and predictor 2, as Kerchunk and byterefs write it
const delta = { id: "imagecodecs_delta", axis: -1, dist: 1, dtype: "<i2", shape: [512, 512] };
assert.deepEqual(codecsV2({ id: "zlib", level: 1 }, [delta], "<i2"), [
  { name: "HorizontalDeltaCodec" },
  { name: "bytes", configuration: { endian: "little" } },
  { name: "numcodecs.zlib", configuration: { level: 1 } },
]);
assert.deepEqual(codecsV2(null, null, ">f8"), [{ name: "bytes", configuration: { endian: "big" } }]);
assert.deepEqual(codecsV2({ id: "zstd", level: 3 }, [], "<f4")[1],
  { name: "zstd", configuration: { level: 3, checksum: false } });
assert.throws(() => codecsV2({ id: "lz4" }, [], "<i2"), /lz4/);
assert.throws(() => codecsV2(null, [{ ...delta, axis: 0 }], "<i2"), /delta/);

// Icechunk's own zarr.json names the codec as imagecodecs does
assert.deepEqual(codecsV3([
  { name: "imagecodecs_delta", configuration: { axis: -1, dist: 1 } },
  { name: "bytes", configuration: { endian: "little" } },
]), [{ name: "HorizontalDeltaCodec" }, { name: "bytes", configuration: { endian: "little" } }]);
assert.throws(() => codecsV3([{ name: "imagecodecs_delta", configuration: { axis: 0 } }]), /delta/);

assert.equal(dataUrl("https://source.coop/ausantarctic/gebco/virtual/gebco-2026/"),
  "https://data.source.coop/ausantarctic/gebco/virtual/gebco-2026");
assert.equal(dataUrl("https://example.org/a.zarr"), "https://example.org/a.zarr");

console.log("refstore: ok");
