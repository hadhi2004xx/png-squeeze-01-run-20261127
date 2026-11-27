// png-squeeze-01 entry: a lossless PNG re-encoder that squeezes screenshots.
//
// Strategy (from the competition RULES + the PNG spec, written fresh here):
//   1. decode the stored RGBA input exactly (any PNG filter, any colour type);
//   2. shrink the sample space per image: palette (<=256 colours), grey,
//      grey+alpha, or RGB/RGBA with a tRNS key when one transparent value
//      covers every transparent pixel (transparent pixels keep their colour);
//   3. pick filters per row (fixed, minimum-sum, fewest-pairs, brute force by
//      real deflate cost against the preceding 32 KiB);
//   4. compress the filtered bytes with zlib level 9, or with the custom
//      lazy-matching deflate below when it wins (verified by re-inflation);
//   5. write only IHDR / PLTE / tRNS / IDAT / IEND, bit depth 8, no interlace.
//
// Determinism: no clock, no environment, no randomness; the work is a fixed
// function of the input bytes. Node 22 stdlib only, no dependencies.
import { inflateSync, deflateSync, constants as zlibConstants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------- CRC-32

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------- PNG codec

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode any bit-depth-8, non-interlaced PNG of colour type 0/2/3/4/6 into RGBA.
// Returns null when the file is not such a PNG.
function decodePng(bytes) {
  if (bytes.length < 8) return null;
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended || at + 12 > bytes.length) return null;
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return null;
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return null;
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null || len !== 13) return null;
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || header.interlace !== 0 || !Object.hasOwn(CHANNELS, header.colourType)) return null;
    } else if (type === 'PLTE') {
      if (palette !== null || header === null || header.colourType !== 3 || len === 0 || len % 3 !== 0 || len > 768) return null;
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null || header === null) return null;
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null || len > palette.length / 3) return null;
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) return null;
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) return null;
      } else return null;
      trns = data;
    } else if (type === 'IDAT') {
      if (header === null) return null;
      idat.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) return null;
      ended = true;
    } else return null;
  }
  if (!ended || header === null || idat.length === 0) return null;
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch {
    return null;
  }
  if (raw.length !== expected) return null;
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return null;
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return null;
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

function chunkOf(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function pngOf(chunks) {
  let size = 8;
  for (const c of chunks) size += c.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  let at = 8;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ---------------------------------------------------------------- analysis

// What the image holds: opaque?, grey (R=G=B on every pixel, transparent
// ones included)?, and its colours when at most 256 (counted by RGBA word).
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value (grey sample or RGB triple) the image may
// key by tRNS instead of an alpha channel: every non-opaque pixel is exactly
// that value at alpha 0, and no opaque pixel uses the value. Null otherwise.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// A palette's entries: transparent ones first (by alpha, so tRNS stays short),
// then by `order` ('count': most used first; 'luminance': darkest first).
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- filters

// Row `cur` filtered by `type` into out (PNG filter 0..4, bpp = bytes a pixel).
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// Sum of a filtered row's bytes read as signed (-128..127), absolute.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Distinct neighbouring-byte-pair count of a row (stamp array, no clearing).
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

// Filter every row of `samples` by `choice` into a fresh raw buffer:
// a fixed type 0..4, or 'minsum' (least signed sum), 'pairs' (fewest distinct
// byte pairs), or 'brute' (each of the five filters compressed by zlib at
// level 4 after the 32 KiB written before it, the smallest kept). Ties keep
// the lower filter type.
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'pairs') cost = pairsOf(trial[t], seen, ++stamp);
      else {
        const opts = { level: BRUTE_LEVEL, memLevel: 9 };
        if (before.length > 0) opts.dictionary = before;
        cost = deflateSync(trial[t], opts).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------- forms

// The forms an image can take, each with the filter choices it is tried with.
// A palette (<=256 colours) holds the image in a third of the bytes of RGB or
// less, so a palette image's RGB/RGBA form is not tried; a grey image takes
// grey (type 0), grey+alpha (type 4), or a tRNS key when one transparent
// value covers every transparent pixel; otherwise RGB (type 2) or RGBA (6).
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum', 'brute']],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
const SCREEN = { level: 6, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY };
const FINAL = { level: 9, memLevel: 9, strategy: zlibConstants.Z_DEFAULT_STRATEGY };

// Compress filtered bytes: the custom lazy-matching deflate when it wins
// (and verifies by re-inflation), else zlib level 9. `rowBytes` is the
// filtered row size, which the block-split grids align to.
function compressRaw(raw, rowBytes) {
  const z = deflateSync(raw, FINAL);
  if (raw.length < 4096) return { bytes: z, method: 'zlib9' };
  const opt = deflateOptimal(raw, rowBytes);
  if (opt !== null && opt.length < z.length) return { bytes: opt, method: 'optimal' };
  return { bytes: z, method: 'zlib9' };
}

// The PNG of an image of `form` whose IDAT holds the zlib stream `idat`.
function pngOfForm(width, height, form, idat) {
  const chunks = [chunkOf('IHDR', ihdrOf(width, height, form.colourType))];
  if (form.plte !== null) chunks.push(chunkOf('PLTE', form.plte));
  if (form.trns !== null) chunks.push(chunkOf('tRNS', form.trns));
  chunks.push(chunkOf('IDAT', idat));
  chunks.push(chunkOf('IEND', new Uint8Array(0)));
  return pngOf(chunks);
}

// Encode one RGBA image: screen every form + filter choice at zlib level 6,
// take the best two candidates, compress each at level 9, keep the smaller
// file (PLTE/tRNS chunk bytes included in the comparison).
function encodeImage(rgba, width, height) {
  const forms = formsOf(rgba);
  const ranked = [];
  for (const form of forms) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const bytes = deflateSync(data, SCREEN).length + chunks;
      ranked.push({ form, choice, data, bytes });
    }
  }
  ranked.sort((a, b) => a.bytes - b.bytes);
  let best = null;
  for (const cand of ranked.slice(0, 2)) {
    const comp = compressRaw(cand.data, width * cand.form.bpp + 1);
    const total = comp.bytes.length + chunkBytes(cand.form);
    if (best === null || total < best.total) best = { form: cand.form, total, idat: comp.bytes, method: comp.method, choice: cand.choice };
  }
  return pngOfForm(width, height, best.form, best.idat);
}

// ---------------------------------------------------------------- optimal deflate (pass 2)
//
// A lazy-matching DEFLATE writer in pure JS: hash-chain LZ77 match search
// with the classic lazy step, block splitting over a few split grids,
// dynamic or fixed Huffman per block, whichever is smaller. The stream is
// verified by re-inflation before it is used; on any mismatch the caller
// keeps zlib-9.

// RFC 1951 length / distance code tables.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_CODE = new Uint8Array(259);
const LEN_EXT = new Uint8Array(259);
{
  for (let c = 0; c < 29; c++) {
    const base = LEN_BASE[c];
    const next = c === 28 ? 259 : LEN_BASE[c + 1];
    for (let l = base; l < next; l++) {
      LEN_CODE[l] = c;
      LEN_EXT[l] = LEN_EXTRA[c];
    }
  }
}
const DIST_CODE = new Uint8Array(32769);
const DIST_EXT = new Uint8Array(32769);
{
  for (let c = 0; c < 30; c++) {
    const base = DIST_BASE[c];
    const next = c === 29 ? 32769 : DIST_BASE[c + 1];
    for (let d = base; d < next; d++) {
      DIST_CODE[d] = c;
      DIST_EXT[d] = DIST_EXTRA[c];
    }
  }
}

const LAZY_CHAIN = 512;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

// Lazy matching parse (zlib-style): the longest match at each position the
// parse visits, with the classic lazy step (a longer match at the next
// position wins over the current one, emitting a literal instead). Hash
// chains over 3-byte sequences, capped steps; each input position is
// inserted into the chains exactly once, so match finding costs O(symbols),
// not O(bytes). Returns the symbol sequence { lit (0 = match, else
// literal+1), len, dist }.
function lazyParse(data) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const seqLit = [];
  const seqLen = [];
  const seqDist = [];
  let nextInsert = 0;
  const insert = (pos) => {
    if (pos > n - 3) return;
    const h = (((data[pos] << 10) ^ (data[pos + 1] << 5) ^ data[pos + 2]) & HASH_MASK);
    prev[pos] = head[h];
    head[h] = pos;
  };
  const ensureInserted = (pos) => {
    while (nextInsert <= pos && nextInsert <= n - 3) {
      insert(nextInsert);
      nextInsert++;
    }
  };
  // Longest match at i over the positions already inserted (all < i).
  // Starts from prev[i]: this position itself was just inserted, so head
  // points at i and must not be read as a match (distance 0 is invalid).
  const longestAt = (i) => {
    if (i > n - 3) return [0, 0];
    let cand = prev[i];
    let bestLen = 0;
    let bestDist = 0;
    const maxDist = i > 32768 ? 32768 : i;
    let steps = 0;
    while (cand >= 0 && steps < LAZY_CHAIN) {
      const dist = i - cand;
      if (dist > maxDist) break;
      if (data[cand] === data[i] && data[cand + 1] === data[i + 1] && data[cand + 2] === data[i + 2]) {
        let l = 3;
        const maxL = Math.min(258, n - i);
        while (l < maxL && data[cand + l] === data[i + l]) l++;
        if (l > bestLen || (l === bestLen && dist < bestDist)) {
          bestLen = l;
          bestDist = dist;
          if (l >= 258) break;
        }
      }
      cand = prev[cand];
      steps++;
    }
    return [bestLen, bestDist];
  };
  let i = 0;
  let prevLen = 0;
  let prevDist = 0;
  let havePrev = false;
  while (i < n) {
    ensureInserted(i);
    let curLen;
    let curDist;
    if (havePrev) {
      curLen = prevLen;
      curDist = prevDist;
    } else [curLen, curDist] = longestAt(i);
    havePrev = false;
    if (curLen >= 3) {
      ensureInserted(i + 1);
      const [nl, nd] = longestAt(i + 1);
      if (nl > curLen) {
        seqLit.push(data[i] + 1);
        seqLen.push(0);
        seqDist.push(0);
        prevLen = nl;
        prevDist = nd;
        havePrev = true;
        i++;
        continue;
      }
    }
    if (curLen >= 3) {
      seqLit.push(0);
      seqLen.push(curLen);
      seqDist.push(curDist);
      i += curLen;
    } else {
      seqLit.push(data[i] + 1);
      seqLen.push(0);
      seqDist.push(0);
      i++;
    }
  }
  return { lit: Uint16Array.from(seqLit), len: Uint16Array.from(seqLen), dist: Uint16Array.from(seqDist) };
}

// Count literal/length and distance symbol frequencies of a parse.
function countFreq(seq) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (let i = 0; i < seq.lit.length; i++) {
    if (seq.len[i] === 0) litFreq[seq.lit[i] - 1]++;
    else {
      litFreq[257 + LEN_CODE[seq.len[i]]]++;
      distFreq[DIST_CODE[seq.dist[i]]]++;
    }
  }
  litFreq[256]++; // end of block
  return { litFreq, distFreq };
}

// ---------------------------------------------------------------- Huffman

// Build code lengths for `freq` (Uint32Array) with a 15-bit limit. Plain
// Huffman via a heap; if any length exceeds 15, flatten the frequencies
// (halve, floor 1) and rebuild: a flatter distribution always terminates in
// a balanced tree (depth <= 9 for 288 symbols), and the result is a valid
// complete prefix code, only slightly less optimal than a true
// length-limited Huffman.
function huffmanLengths(freq, maxBits = 15) {
  const n = freq.length;
  for (let scale = 0; ; scale++) {
    const f = scale === 0 ? freq : Uint32Array.from(freq, (v) => (v === 0 ? 0 : Math.max(1, v >> scale)));
    const lengths = huffmanLengthsUnlimited(f);
    let max = 0;
    for (let i = 0; i < n; i++) if (lengths[i] > max) max = lengths[i];
    if (max <= maxBits || scale >= 30) return lengths;
  }
}

// Unlimited Huffman code lengths from frequencies (0 = unused symbol).
function huffmanLengthsUnlimited(freq) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  // Heap of [freq, id] with ties broken by id for determinism.
  const heap = [];
  const push = (item) => {
    heap.push(item);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] < heap[i][0] || (heap[p][0] === heap[i][0] && heap[p][1] <= heap[i][1])) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && (heap[l][0] < heap[m][0] || (heap[l][0] === heap[m][0] && heap[l][1] < heap[m][1]))) m = l;
        if (r < heap.length && (heap[r][0] < heap[m][0] || (heap[r][0] === heap[m][0] && heap[r][1] < heap[m][1]))) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  let used = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) {
    push([freq[i], i]);
    used++;
  }
  if (used === 0) return lengths;
  if (used === 1) {
    for (let i = 0; i < n; i++) if (freq[i] > 0) lengths[i] = 1;
    return lengths;
  }
  // Tree nodes: leaves are symbols, internal nodes are [left, right] pairs.
  const children = new Map();
  let nextId = n;
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    children.set(nextId, [a[1], b[1]]);
    push([a[0] + b[0], nextId]);
    nextId++;
  }
  const root = heap[0][1];
  const walk = (id, depth) => {
    if (id < n) {
      lengths[id] = depth;
      return;
    }
    const [l, r] = children.get(id);
    walk(l, depth + 1);
    walk(r, depth + 1);
  };
  walk(root, 0);
  return lengths;
}

// Canonical Huffman codes from lengths: { codes: Uint32Array, lens: Uint8Array }.
function canonicalCodes(lengths) {
  const n = lengths.length;
  let max = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > max) max = lengths[i];
  const blCount = new Uint32Array(max + 1);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const nextCode = new Uint32Array(max + 1);
  let code = 0;
  for (let b = 1; b <= max; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l !== 0) codes[i] = nextCode[l]++;
  }
  return { codes, lens: lengths };
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

// Fixed Huffman tables (RFC 1951).
const FIXED_LIT = (() => {
  const lens = new Uint8Array(288);
  for (let i = 0; i < 144; i++) lens[i] = 8;
  for (let i = 144; i < 256; i++) lens[i] = 9;
  for (let i = 256; i < 280; i++) lens[i] = 7;
  for (let i = 280; i < 288; i++) lens[i] = 8;
  return canonicalCodes(lens);
})();
const FIXED_DIST = (() => {
  const lens = new Uint8Array(30).fill(5);
  return canonicalCodes(lens);
})();

// ---------------------------------------------------------------- bit writer

class BitWriter {
  constructor() {
    this.bytes = [];
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  // Append `count` bits of `value`, least-significant bit first.
  writeBits(value, count) {
    this.bitBuf |= (value & ((1 << count) - 1)) << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  // Append a Huffman code: its bits go most-significant first.
  writeCode(code, len) {
    this.writeBits(reverseBits(code, len), len);
  }
  finish() {
    if (this.bitCnt > 0) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
    return Uint8Array.from(this.bytes);
  }
}

// The order the code-length code's lengths are stored in (RFC 1951).
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Encode one block's symbol sequence with dynamic Huffman. `last` marks the
// final block.
function writeDynamicBlock(w, seq, last) {
  const { litFreq, distFreq } = countFreq(seq);
  const litLens = huffmanLengths(litFreq);
  const distLens = huffmanLengths(distFreq);
  let hlit = 286;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const seqLens = [];
  for (let i = 0; i < hlit; i++) seqLens.push(litLens[i]);
  for (let i = 0; i < hdist; i++) seqLens.push(distLens[i]);
  // Run-length encode the code-length sequence (codes 16/17/18).
  const clItems = []; // [symbol, extraBits, extraValue]
  {
    let i = 0;
    while (i < seqLens.length) {
      const v = seqLens[i];
      let run = 1;
      while (i + run < seqLens.length && seqLens[i + run] === v) run++;
      if (v === 0) {
        let r = run;
        while (r >= 11) {
          const take = Math.min(r, 138);
          clItems.push([18, 7, take - 11]);
          r -= take;
        }
        if (r >= 3) {
          clItems.push([17, 3, r - 3]);
          r = 0;
        }
        while (r-- > 0) clItems.push([0, 0, 0]);
      } else {
        clItems.push([v, 0, 0]);
        let r = run - 1;
        while (r >= 3) {
          const take = Math.min(r, 6);
          clItems.push([16, 2, take - 3]);
          r -= take;
        }
        while (r-- > 0) clItems.push([v, 0, 0]);
      }
      i += run;
    }
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of clItems) clFreq[s]++;
  // The code-length code's own lengths are stored in 3 bits each: its
  // Huffman code is limited to 7 bits (a longer one would be truncated).
  const clLens = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  const clCodes = canonicalCodes(clLens);
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);
  w.writeBits(last ? 1 : 0, 1);
  w.writeBits(2, 2); // BTYPE = 10, dynamic
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.writeBits(clLens[CL_ORDER[k]], 3);
  for (const [s, eb, ev] of clItems) {
    w.writeCode(clCodes.codes[s], clCodes.lens[s]);
    if (eb > 0) w.writeBits(ev, eb);
  }
  writeSequence(w, seq, litCodes, distCodes);
}

// Encode one block's symbol sequence with fixed Huffman.
function writeFixedBlock(w, seq, last) {
  w.writeBits(last ? 1 : 0, 1);
  w.writeBits(1, 2); // BTYPE = 01, fixed
  writeSequence(w, seq, FIXED_LIT, FIXED_DIST);
}

// The literals/matches of `seq` under the given Huffman codes, then end block.
function writeSequence(w, seq, litCodes, distCodes) {
  for (let i = 0; i < seq.lit.length; i++) {
    if (seq.len[i] === 0) {
      const s = seq.lit[i] - 1;
      w.writeCode(litCodes.codes[s], litCodes.lens[s]);
    } else {
      const len = seq.len[i];
      const lc = LEN_CODE[len];
      w.writeCode(litCodes.codes[257 + lc], litCodes.lens[257 + lc]);
      if (LEN_EXTRA[lc] > 0) w.writeBits(len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dist = seq.dist[i];
      const dc = DIST_CODE[dist];
      w.writeCode(distCodes.codes[dc], distCodes.lens[dc]);
      if (DIST_EXTRA[dc] > 0) w.writeBits(dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.writeCode(litCodes.codes[256], litCodes.lens[256]);
}

// Adler-32 (zlib's checksum).
function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// The bit cost of encoding a sequence with fixed Huffman (3 header bits +
// symbols at fixed lengths + the 7-bit end block), without writing it.
function fixedBlockBits(seq) {
  let bits = 3 + 7;
  for (let i = 0; i < seq.lit.length; i++) {
    if (seq.len[i] === 0) bits += FIXED_LIT.lens[seq.lit[i] - 1];
    else {
      const lc = LEN_CODE[seq.len[i]];
      bits += FIXED_LIT.lens[257 + lc] + LEN_EXTRA[lc];
      const dc = DIST_CODE[seq.dist[i]];
      bits += 5 + DIST_EXTRA[dc];
    }
  }
  return bits;
}

// Encode a parsed sequence as one deflate block (dynamic or fixed, smaller
// wins) into `w`, `last` marking the final block.
function writeBlock(w, seq, last) {
  const fixedBits = fixedBlockBits(seq);
  // Checkpoint the writer, encode dynamic straight into it, and roll back
  // to fixed when fixed is smaller. (Appending a finished BitWriter's bytes
  // would also append its end padding, misaligning the next block.)
  const saveLen = w.bytes.length;
  const saveBuf = w.bitBuf;
  const saveCnt = w.bitCnt;
  writeDynamicBlock(w, seq, last);
  const dynBits = (w.bytes.length - saveLen) * 8 + (w.bitCnt - saveCnt);
  if (dynBits <= fixedBits) return;
  w.bytes.length = saveLen;
  w.bitBuf = saveBuf;
  w.bitCnt = saveCnt;
  writeFixedBlock(w, seq, last);
}

// Split a parsed sequence into blocks at the given raw offsets (sorted), and
// encode each block; returns the deflate body bytes (no zlib wrapper).
function encodeSplit(seq, splitOffsets) {
  // Symbol start offsets in raw space.
  const starts = new Int32Array(seq.lit.length + 1);
  for (let i = 0; i < seq.lit.length; i++) starts[i + 1] = starts[i] + (seq.len[i] === 0 ? 1 : seq.len[i]);
  const w = new BitWriter();
  let from = 0;
  const bounds = [...splitOffsets, seq.lit.length];
  for (let b = 0; b < bounds.length; b++) {
    // Find the first symbol starting at or after this split offset.
    const target = b < splitOffsets.length ? splitOffsets[b] : Infinity;
    let to = seq.lit.length;
    if (target !== Infinity) {
      // Binary search in starts.
      let lo = from;
      let hi = seq.lit.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (starts[mid] < target) lo = mid + 1;
        else hi = mid;
      }
      to = lo;
    }
    if (to <= from) continue;
    const sub = {
      lit: seq.lit.subarray(from, to),
      len: seq.len.subarray(from, to),
      dist: seq.dist.subarray(from, to),
    };
    writeBlock(w, sub, b === bounds.length - 1);
    from = to;
  }
  if (from === 0) {
    // Degenerate empty sequence: one empty fixed block.
    writeFixedBlock(w, seq, true);
  }
  return w.finish();
}

// The custom lazy-matching deflate of `raw` as a zlib stream, or null when
// the stream does not verify (caller falls back to zlib level 9).
// `rowBytes` is the filtered row size (stride + 1): split grids align to it.
function deflateOptimal(raw, rowBytes) {
  const seq = lazyParse(raw);
  // Candidate split grids: none, and cuts every 32 / 64 / 128 rows.
  const totalRows = Math.floor(raw.length / rowBytes);
  const grids = [[]];
  for (const every of [32, 64, 128]) {
    const cuts = [];
    for (let r = every; r < totalRows; r += every) cuts.push(r * rowBytes);
    if (cuts.length > 0) grids.push(cuts);
  }
  let best = null;
  for (const grid of grids) {
    const body = encodeSplit(seq, grid);
    if (best === null || body.length < best.length) best = body;
  }
  const out = new Uint8Array(2 + best.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(best, 2);
  new DataView(out.buffer).setUint32(2 + best.length, adler32(raw));
  try {
    const back = inflateSync(out);
    if (back.length !== raw.length) return null;
    for (let i = 0; i < raw.length; i++) if (back[i] !== raw[i]) return null;
  } catch {
    return null;
  }
  return out;
}

// ---------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const img = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (img === null) throw new Error(`cannot decode /input/${id}/image.png`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(img.rgba, img.width, img.height));
}
