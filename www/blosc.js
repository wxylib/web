// Blosc 1 frames (numcodecs' Blosc codec) with the LZ4 compressor and byte
// shuffle or none, as the Copernicus Marine ARCO Zarr stores write them.
// After js/blosc.js in mdsumner/nuyina-underway's map page, with an LZ4
// block decoder of its own so the page loads no compression library.
//
// Frame: 16-byte header (version, versionlz, flags, typesize, nbytes,
// blocksize, cbytes), then unless it is a plain copy one start offset per
// block; a block is typesize streams (or one, flag 0x10) of [int32 size,
// data], a stream stored raw when its size equals its decoded length.

const LZ4 = 1;

// An LZ4 block (no frame) into exactly n bytes.
export function lz4Block(src, n) {
  const out = new Uint8Array(n);
  let i = 0, o = 0;
  while (i < src.length) {
    const token = src[i++];
    let lit = token >> 4;
    if (lit === 15) { let b; do { b = src[i++]; lit += b; } while (b === 255); }
    out.set(src.subarray(i, i + lit), o);
    i += lit; o += lit;
    if (i >= src.length) break;
    const off = src[i] | (src[i + 1] << 8);
    i += 2;
    let len = token & 15;
    if (len === 15) { let b; do { b = src[i++]; len += b; } while (b === 255); }
    len += 4;
    let from = o - off;
    if (off === 0 || from < 0) throw new Error('lz4: bad offset');
    for (const end = o + len; o < end;) out[o++] = out[from++];
  }
  if (o !== n) throw new Error(`lz4: ${o} bytes, expected ${n}`);
  return out;
}

export function bloscDecode(src) {
  const u = src instanceof Uint8Array ? src : new Uint8Array(src);
  const dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
  const flags = u[2], typesize = u[3];
  const nbytes = dv.getUint32(4, true), blocksize = dv.getUint32(8, true);
  const out = new Uint8Array(nbytes);
  if (flags & 0x2) { out.set(u.subarray(16, 16 + nbytes)); return out; }
  if (flags & 0x4) throw new Error('blosc: bit shuffle is not supported');
  const codec = flags >> 5;
  if (codec !== LZ4) throw new Error(`blosc: compressor ${codec} is not supported (LZ4 only)`);
  const shuffle = (flags & 0x1) && typesize > 1;
  const dontSplit = (flags & 0x10) !== 0;
  const nblocks = Math.ceil(nbytes / blocksize);
  const tmp = shuffle ? new Uint8Array(blocksize) : null;
  for (let b = 0; b < nblocks; b++) {
    const bsize = b === nblocks - 1 ? nbytes - b * blocksize : blocksize;
    let p = dv.getUint32(16 + 4 * b, true);
    const dest = shuffle ? tmp : out.subarray(b * blocksize, b * blocksize + bsize);
    const nsplits = !dontSplit && typesize <= 16 && bsize / typesize >= 128 ? typesize : 1;
    const neblock = bsize / nsplits;
    for (let s = 0; s < nsplits; s++) {
      const csize = dv.getUint32(p, true);
      p += 4;
      const part = u.subarray(p, p + csize);
      if (csize === neblock) dest.set(part, s * neblock);
      else dest.set(lz4Block(part, neblock), s * neblock);
      p += csize;
    }
    if (shuffle) {
      // byte j of element i was stored at j * n + i; a remainder is unshuffled
      const n = Math.floor(bsize / typesize), o = b * blocksize;
      for (let j = 0; j < typesize; j++) {
        const base = j * n;
        for (let i = 0; i < n; i++) out[o + i * typesize + j] = tmp[base + i];
      }
      for (let k = n * typesize; k < bsize; k++) out[o + k] = tmp[k];
    }
  }
  return out;
}
