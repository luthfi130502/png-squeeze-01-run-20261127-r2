// png-squeeze r2 — fast lossless PNG re-encoder.
//
// Reads /input/i001..i008/image.png (stored RGBA screenshots, 1280x720),
// writes the smallest PNG it can find quickly to /output/<id>/image.png.
// Node 22 stdlib only. Deterministic: no randomness, no clock-dependent
// choices anywhere in the encoding (the clock is only used for stderr
// timing logs), so two runs write the same bytes.
//
// Speed plan: one decode pass, one analysis pass, then a small fixed set
// of filter-scheme candidates per form (adaptive min-sum, fixed Paeth,
// fixed Sub where it can win). Candidates are ranked by a cheap level-6
// deflate and only the winner (plus a close runner-up) is re-deflated at
// level 9. Palette for <=256 colours, grey tried alongside palette for
// grey images, tRNS key when a single transparent value allows dropping
// the alpha channel. No exhaustive sweeps.

import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const WIDTH = 1280;
const HEIGHT = 720;
const IDS = ['i001', 'i002', 'i003', 'i004', 'i005', 'i006', 'i007', 'i008'];
const START = Date.now();

// ---- CRC32 (PNG polynomial 0xEDB88320), table built at startup ----
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdr(width: number, height: number, bitDepth: number, colorType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = bitDepth;
  d[9] = colorType;
  d[10] = 0; // compression
  d[11] = 0; // filter
  d[12] = 0; // interlace
  return pngChunk('IHDR', d);
}

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// ---- PNG decode: input is a stored RGBA (type 6, 8-bit) PNG ----
function decodePng(bytes: Uint8Array): Uint8Array {
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat: Uint8Array[] = [];
  while (pos + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + pos, 4);
    const len = view.getUint32(0);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, 13);
      width = v.getUint32(0);
      height = v.getUint32(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (colorType !== 6 || bitDepth !== 8 || width !== WIDTH || height !== HEIGHT) {
    throw new Error(`unexpected input PNG: ${width}x${height} depth=${bitDepth} type=${colorType}`);
  }
  const raw = inflateSync(Buffer.concat(idat as unknown as Buffer[]));
  const stride = WIDTH * 4;
  const rgba = new Uint8Array(WIDTH * HEIGHT * 4);
  let src = 0;
  for (let y = 0; y < HEIGHT; y++) {
    const f = raw[src++];
    const row = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? rgba.subarray((y - 1) * stride, y * stride) : null;
    const srow = raw.subarray(src, src + stride);
    src += stride;
    if (f === 0) {
      row.set(srow);
    } else if (f === 1) {
      for (let i = 0; i < stride; i++) {
        const left = i >= 4 ? row[i - 4] : 0;
        row[i] = (srow[i] + left) & 0xff;
      }
    } else if (f === 2) {
      for (let i = 0; i < stride; i++) {
        const up = prev !== null ? prev[i] : 0;
        row[i] = (srow[i] + up) & 0xff;
      }
    } else if (f === 3) {
      for (let i = 0; i < stride; i++) {
        const left = i >= 4 ? row[i - 4] : 0;
        const up = prev !== null ? prev[i] : 0;
        row[i] = (srow[i] + ((left + up) >> 1)) & 0xff;
      }
    } else if (f === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? row[i - 4] : 0;
        const b = prev !== null ? prev[i] : 0;
        const c = i >= 4 && prev !== null ? prev[i - 4] : 0;
        row[i] = (srow[i] + paethPredict(a, b, c)) & 0xff;
      }
    } else {
      throw new Error(`bad filter type ${f} on row ${y}`);
    }
  }
  return rgba;
}

function paethPredict(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// ---- Analysis: one pass over the pixels ----
interface Analysis {
  opaque: boolean;
  grey: boolean;
  // Distinct colours when <= 256, else null. Each entry: packed RGBA key,
  // count, first-seen order.
  colours: { key: number; r: number; g: number; b: number; a: number; count: number; order: number }[] | null;
  // Single transparent value (RGB or grey) usable as a tRNS key, or null.
  // -1 means "no transparent pixel seen yet".
  tkeyRgb: number; // -1 none, else 0xRRGGBB (or grey value when grey)
  tkeyOk: boolean;
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  const counts = new Map<number, number>();
  const order: number[] = [];
  let opaque = true;
  let grey = true;
  let many = false;
  let tkeyRgb = -1;
  let tkeyOk = true;
  let partialAlpha = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) {
      opaque = false;
      if (a !== 0) partialAlpha = true;
      else {
        const v = (r << 16) | (g << 8) | b;
        if (tkeyRgb === -1) tkeyRgb = v;
        else if (tkeyRgb !== v) tkeyOk = false;
      }
    }
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = (((r << 24) | (g << 16) | (b << 8) | a) >>> 0) as number;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) {
          many = true;
        } else {
          counts.set(key, 1);
          order.push(key);
        }
      } else {
        counts.set(key, k + 1);
      }
    }
  }
  // A tRNS key is only usable when every non-opaque pixel is fully
  // transparent with the same value, and no opaque pixel shares it.
  if (tkeyRgb === -1 || partialAlpha || !tkeyOk) tkeyRgb = -1;
  if (tkeyRgb !== -1) {
    for (let d = 0; d < rgba.length; d += 4) {
      if (rgba[d + 3] !== 255) continue;
      const v = (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
      if (v === tkeyRgb) {
        tkeyRgb = -1;
        break;
      }
    }
  }
  let colours: Analysis['colours'] = null;
  if (!many) {
    colours = order.map((key, idx) => ({
      key,
      r: (key >>> 24) & 0xff,
      g: (key >>> 16) & 0xff,
      b: (key >>> 8) & 0xff,
      a: key & 0xff,
      count: counts.get(key) as number,
      order: idx,
    }));
  }
  return { opaque, grey, colours, tkeyRgb, tkeyOk: tkeyRgb !== -1 };
}

// ---- Adaptive per-row filtering ----
// For each row, try None / Sub / Up / Paeth and keep the one with the
// smallest sum of absolute signed byte values. Identical-to-previous rows
// short-circuit to Up (all zeros). Scratch buffers are reused.
function filterData(data: Uint8Array, width: number, height: number, bpp: number): Uint8Array {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  const sNone = new Uint8Array(stride);
  const sSub = new Uint8Array(stride);
  const sUp = new Uint8Array(stride);
  const sPaeth = new Uint8Array(stride);
  let op = 0;
  let prev: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const row = data.subarray(y * stride, (y + 1) * stride);
    if (prev !== null) {
      let same = true;
      for (let i = 0; i < stride; i++) {
        if (row[i] !== prev[i]) {
          same = false;
          break;
        }
      }
      if (same) {
        out[op++] = 2;
        out.fill(0, op, op + stride);
        op += stride;
        prev = row;
        continue;
      }
    }
    let sumNone = 0;
    let sumSub = 0;
    let sumUp = 0;
    let sumPaeth = 0;
    for (let i = 0; i < stride; i++) {
      const v = row[i];
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev !== null ? prev[i] : 0;
      const upLeft = i >= bpp && prev !== null ? prev[i - bpp] : 0;
      const fNone = v;
      const fSub = (v - left) & 0xff;
      const fUp = (v - up) & 0xff;
      const fPaeth = (v - paethPredict(left, up, upLeft)) & 0xff;
      sNone[i] = fNone;
      sSub[i] = fSub;
      sUp[i] = fUp;
      sPaeth[i] = fPaeth;
      sumNone += fNone >= 128 ? 256 - fNone : fNone;
      sumSub += fSub >= 128 ? 256 - fSub : fSub;
      sumUp += fUp >= 128 ? 256 - fUp : fUp;
      sumPaeth += fPaeth >= 128 ? 256 - fPaeth : fPaeth;
    }
    let best = 0;
    let bestSum = sumNone;
    let bestBuf = sNone;
    if (sumSub < bestSum) {
      best = 1;
      bestSum = sumSub;
      bestBuf = sSub;
    }
    if (sumUp < bestSum) {
      best = 2;
      bestSum = sumUp;
      bestBuf = sUp;
    }
    if (sumPaeth < bestSum) {
      best = 4;
      bestSum = sumPaeth;
      bestBuf = sPaeth;
    }
    out[op++] = best;
    out.set(bestBuf, op);
    op += stride;
    prev = row;
  }
  return out;
}

// ---- Form builders: turn RGBA into the chosen colour type's raw bytes ----

function buildPalette(rgba: Uint8Array, colours: NonNullable<Analysis['colours']>): { data: Uint8Array; plte: Uint8Array; trns: Uint8Array | null } {
  // Transparent entries first (keeps tRNS short), then by count desc,
  // ties broken by first-seen order so the result is deterministic.
  const sorted = [...colours].sort((x, y) => {
    const tx = x.a < 255 ? 0 : 1;
    const ty = y.a < 255 ? 0 : 1;
    if (tx !== ty) return tx - ty;
    if (y.count !== x.count) return y.count - x.count;
    return x.order - y.order;
  });
  const indexOf = new Map<number, number>();
  const plte = new Uint8Array(sorted.length * 3);
  let lastAlpha = -1;
  for (let i = 0; i < sorted.length; i++) {
    const c = sorted[i];
    indexOf.set(c.key, i);
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a < 255) lastAlpha = i;
  }
  let trns: Uint8Array | null = null;
  if (lastAlpha >= 0) {
    trns = new Uint8Array(lastAlpha + 1);
    for (let i = 0; i <= lastAlpha; i++) trns[i] = sorted[i].a;
  }
  const n = rgba.length >>> 2;
  const data = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = (((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0) as number;
    data[i] = indexOf.get(key) as number;
  }
  return { data, plte, trns };
}

function buildGrey(rgba: Uint8Array, withAlpha: boolean): Uint8Array {
  const n = rgba.length >>> 2;
  if (withAlpha) {
    const data = new Uint8Array(n * 2);
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      data[i * 2] = rgba[d];
      data[i * 2 + 1] = rgba[d + 3];
    }
    return data;
  }
  const data = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) data[i] = rgba[d];
  return data;
}

function buildRgb(rgba: Uint8Array, withAlpha: boolean): Uint8Array {
  const n = rgba.length >>> 2;
  if (withAlpha) return rgba.slice();
  const data = new Uint8Array(n * 3);
  for (let i = 0, d = 0, o = 0; i < n; i++, d += 4, o += 3) {
    data[o] = rgba[d];
    data[o + 1] = rgba[d + 1];
    data[o + 2] = rgba[d + 2];
  }
  return data;
}

// ---- Fixed-filter pass: every row the same filter type ----
function filterFixed(data: Uint8Array, width: number, height: number, bpp: number, filterType: number): Uint8Array {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  let op = 0;
  let prev: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const row = data.subarray(y * stride, (y + 1) * stride);
    out[op++] = filterType;
    const dst = out.subarray(op, op + stride);
    if (filterType === 0) {
      dst.set(row);
    } else if (filterType === 1) {
      for (let i = 0; i < stride; i++) dst[i] = (row[i] - (i >= bpp ? row[i - bpp] : 0)) & 0xff;
    } else if (filterType === 2) {
      for (let i = 0; i < stride; i++) dst[i] = (row[i] - (prev !== null ? prev[i] : 0)) & 0xff;
    } else if (filterType === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? row[i - bpp] : 0;
        const b = prev !== null ? prev[i] : 0;
        const c = i >= bpp && prev !== null ? prev[i - bpp] : 0;
        dst[i] = (row[i] - paethPredict(a, b, c)) & 0xff;
      }
    }
    op += stride;
    prev = row;
  }
  return out;
}

// Assemble one PNG from one filtered stream and its chunks.
function assemble(filtered: Uint8Array, colorType: number, plte: Uint8Array | null, trns: Uint8Array | null, level: number): Uint8Array {
  const idat = deflateSync(filtered, { level, memLevel: 9 });
  const parts: Uint8Array[] = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr(WIDTH, HEIGHT, 8, colorType)];
  if (plte !== null) parts.push(pngChunk('PLTE', plte));
  if (trns !== null) parts.push(pngChunk('tRNS', trns));
  parts.push(pngChunk('IDAT', idat));
  parts.push(pngChunk('IEND', new Uint8Array(0)));
  return concat(parts);
}

interface Candidate {
  filtered: Uint8Array;
  colorType: number;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}

// One filtered candidate per scheme for a form.
function encodeForm(raw: Uint8Array, bpp: number, colorType: number, plte: Uint8Array | null, trns: Uint8Array | null, schemes: number[]): Candidate[] {
  return schemes.map((scheme) => ({
    filtered: scheme === -1 ? filterData(raw, WIDTH, HEIGHT, bpp) : filterFixed(raw, WIDTH, HEIGHT, bpp, scheme),
    colorType,
    plte,
    trns,
  }));
}

// ---- Encode one image ----
// Two-stage selection, fixed candidate set (deterministic, no
// wall-clock decisions): rank every candidate by its level-6 size
// (level 6 orders candidates the same as level 9 on this data, at a
// fifth of the deflate cost), then re-deflate the winner at level 9 —
// plus the runner-up when the level-6 margin is under 1%, in case the
// order flips at level 9.
function encodePng(rgba: Uint8Array): Uint8Array {
  const a = analyse(rgba);
  const candidates: Candidate[] = [];

  if (a.colours !== null) {
    const p = buildPalette(rgba, a.colours);
    candidates.push(...encodeForm(p.data, 1, 3, p.plte, p.trns, [-1, 4]));
  }
  if (a.grey) {
    // A grey image with few colours is often smaller as grey than as a
    // palette: palette indices scramble smooth ramps, grey bytes filter
    // cleanly. Try the grey form too and keep the smaller.
    if (a.opaque) {
      candidates.push(...encodeForm(buildGrey(rgba, false), 1, 0, null, null, [-1, 4]));
    } else if (a.tkeyOk) {
      const trns = new Uint8Array(2);
      trns[1] = a.tkeyRgb & 0xff;
      candidates.push(...encodeForm(buildGrey(rgba, false), 1, 0, null, trns, [-1, 4]));
    } else {
      candidates.push(...encodeForm(buildGrey(rgba, true), 2, 4, null, null, [-1, 4]));
    }
  }
  if (candidates.length === 0) {
    if (a.opaque) {
      candidates.push(...encodeForm(buildRgb(rgba, false), 3, 2, null, null, [-1, 4, 1]));
    } else if (a.tkeyOk) {
      const trns = new Uint8Array(6);
      trns[1] = (a.tkeyRgb >>> 16) & 0xff;
      trns[3] = (a.tkeyRgb >>> 8) & 0xff;
      trns[5] = a.tkeyRgb & 0xff;
      candidates.push(...encodeForm(buildRgb(rgba, false), 3, 2, null, trns, [-1, 4, 1]));
    } else {
      candidates.push(...encodeForm(buildRgb(rgba, true), 4, 6, null, null, [-1, 4, 1]));
    }
  }

  const ranked = candidates
    .map((c, i) => ({ c, i, size: assemble(c.filtered, c.colorType, c.plte, c.trns, 6).length }))
    .sort((x, y) => (x.size - y.size) || (x.i - y.i));
  const finalists = ranked.slice(0, ranked.length > 1 && ranked[1].size < ranked[0].size * 1.01 ? 2 : 1);
  let best: Uint8Array | null = null;
  for (const r of finalists) {
    const png = assemble(r.c.filtered, r.c.colorType, r.c.plte, r.c.trns, 9);
    if (best === null || png.length < best.length) best = png;
  }
  return best as Uint8Array;
}

// ---- Main: one run over the whole set ----
for (const id of IDS) {
  const t0 = Date.now();
  const input = readFileSync(join(INPUT_DIR, id, 'image.png'));
  const rgba = decodePng(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
  const png = encodePng(rgba);
  const outDir = join(OUTPUT_DIR, id);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'image.png'), png);
  console.error(`${id}: ${png.length} bytes in ${Date.now() - t0}ms (total ${Date.now() - START}ms)`);
}
console.error(`done in ${Date.now() - START}ms`);
