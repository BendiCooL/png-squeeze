// png-squeeze entry: a lossless PNG re-encoder that squeezes 1280x720 screenshots.
// For each screenshot it decodes the stored RGBA PNG, then re-writes it losslessly in
// the smallest form it can find: palette / grey / RGB / RGBA, a tRNS key where one fits,
// per-row filter choice (fixed, minimum-sum, and a brute-force search that scores
// each filter by its real deflate size), and the best of several deflate streams: a
// custom optimal-parse deflate (lazy match search, then a shortest-path parse over the
// true bit costs, with length-limited Huffman codes) and Node's zlib at level 9.
// Everything is deterministic: every choice is by output size, ties broken by fixed
// candidate order, no clock, no randomness, no environment reads.
//
// Layout of one run: /input/<id>/image.png -> /output/<id>/image.png, ids i001..i008.
// The program runs twice on the same set and must write identical bytes both times.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------------------
// CRC-32 (PNG's, ISO 3309) and chunk writing.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32Of(bytes, from, to) {
  let c = -1;
  for (let i = from; i < to; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const PNG_SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function makeChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32Of(out, 4, 8 + data.length));
  return out;
}

function ihdrData(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function assemblePng(width, height, colourType, plte, trns, idat) {
  const parts = [PNG_SIGNATURE, makeChunk('IHDR', ihdrData(width, height, colourType))];
  if (plte !== null) parts.push(makeChunk('PLTE', plte));
  if (trns !== null) parts.push(makeChunk('tRNS', trns));
  parts.push(makeChunk('IDAT', idat));
  parts.push(makeChunk('IEND', new Uint8Array(0)));
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// PNG decoding (any accepted colour type, all five filters).
// ---------------------------------------------------------------------------

const SAMPLES_PER_PIXEL = Object.freeze({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 });

function paethValue(left, above, upLeft) {
  const p = left + above - upLeft;
  const dLeft = Math.abs(p - left);
  const dAbove = Math.abs(p - above);
  const dUpLeft = Math.abs(p - upLeft);
  if (dLeft <= dAbove && dLeft <= dUpLeft) return left;
  if (dAbove <= dUpLeft) return above;
  return upLeft;
}

function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('file too short for a PNG');
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idatParts = [];
  let sawIend = false;
  while (at < bytes.length) {
    if (sawIend) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || header.interlace !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      sawIend = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (header === null || !sawIend || idatParts.length === 0) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = SAMPLES_PER_PIXEL[colourType];
  const stride = width * bpp;
  const inflated = inflateSync(Buffer.concat(idatParts.map((p) => Buffer.from(p))));
  const expected = height * (stride + 1);
  if (inflated.length !== expected) throw new Error('inflated size mismatch');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = y === 0 ? null : samples.subarray(dst - stride, dst);
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? samples[dst + i - bpp] : 0;
      const above = up === null ? 0 : up[i];
      const upLeft = up === null || i < bpp ? 0 : up[i - bpp];
      let predictor = 0;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = above;
      else if (filter === 3) predictor = (left + above) >> 1;
      else if (filter === 4) predictor = paethValue(left, above, upLeft);
      else if (filter !== 0) throw new Error('bad filter ' + filter);
      samples[dst + i] = (inflated[src + i] + predictor) & 0xff;
    }
  }
  const count = width * height;
  const rgba = new Uint8Array(count * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < count; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < count; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < count; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < count; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Row filters.
// ---------------------------------------------------------------------------

function filterInto(kind, cur, prev, bpp, out) {
  const n = cur.length;
  if (kind === 0) {
    out.set(cur);
    return;
  }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const above = prev === null ? 0 : prev[i];
    if (kind === 1) out[i] = cur[i] - left;
    else if (kind === 2) out[i] = cur[i] - above;
    else if (kind === 3) out[i] = cur[i] - ((left + above) >> 1);
    else {
      const upLeft = prev === null || i < bpp ? 0 : prev[i - bpp];
      out[i] = cur[i] - paethValue(left, above, upLeft);
    }
  }
}

// Sum of the filtered bytes read as signed values: the minimum-sum heuristic cost.
function signedCost(row) {
  let sum = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    sum += v < 128 ? v : 256 - v;
  }
  return sum;
}

// Filtered data with one fixed filter for every row.
function filterFixed(samples, width, height, bpp, kind) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    raw[y * (stride + 1)] = kind;
    filterInto(kind, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
  }
  return raw;
}

// Filtered data with each row's own best filter by a per-row cost function.
function filterByCost(samples, width, height, bpp, costFn) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let bestKind = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterInto(t, cur, prev, bpp, trials[t]);
      const cost = costFn(trials[t]);
      if (cost < bestCost) {
        bestCost = cost;
        bestKind = t;
      }
    }
    raw[y * (stride + 1)] = bestKind;
    raw.set(trials[bestKind], y * (stride + 1) + 1);
  }
  return raw;
}

function filterMinSum(samples, width, height, bpp) {
  return filterByCost(samples, width, height, bpp, signedCost);
}

// Brute-force filter choice: each row's filter is the one whose single-row deflate
// (level 4, with the previous 32 KiB of filtered output as dictionary) is smallest.
// This measures the real compressor cost of each choice instead of a proxy.
function filterBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trials.push(row);
  }
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(at > 32768 ? at - 32768 : 0, at);
    let bestKind = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterInto(t, cur, prev, bpp, trials[t].subarray(1));
      const opts = before.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: before };
      const cost = deflateSync(trials[t], opts).length;
      if (cost < bestCost) {
        bestCost = cost;
        bestKind = t;
      }
    }
    raw[at] = bestKind;
    raw.set(trials[bestKind].subarray(1), at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Image analysis: opacity, greyness, distinct colours.
// ---------------------------------------------------------------------------

function analyseImage(rgba) {
  const pixels = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let tooMany = false;
  for (let i = 0, d = 0; i < pixels; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!tooMany) {
      const word = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const seen = counts.get(word);
      if (seen === undefined) {
        if (counts.size === 256) tooMany = true;
        else counts.set(word, 1);
      } else {
        counts.set(word, seen + 1);
      }
    }
  }
  return { opaque, grey, colours: tooMany ? null : counts };
}

// The one fully transparent value (grey sample or RGB triple) that can stand in for
// an alpha channel via tRNS: every non-opaque pixel is alpha 0 with that exact value,
// and no opaque pixel holds it. Null when there is none.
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

function luminanceOf(r, g, b) {
  return 299 * r + 587 * g + 114 * b;
}

// A palette form: entries ordered transparent-first, then by `order` ('count' or
// 'luminance'); the index samples; the tRNS bytes for the leading transparent entries.
function paletteForm(rgba, colourCounts, order) {
  const entries = [];
  for (const [word, count] of colourCounts) {
    entries.push({
      word,
      count,
      r: (word >>> 24) & 0xff,
      g: (word >>> 16) & 0xff,
      b: (word >>> 8) & 0xff,
      a: word & 0xff,
    });
  }
  entries.sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') {
      return luminanceOf(x.r, x.g, x.b) - luminanceOf(y.r, y.g, y.b) || x.word - y.word;
    }
    return y.count - x.count || x.word - y.word;
  });
  const indexOf = new Map();
  entries.forEach((e, i) => indexOf.set(e.word, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparentCount = 0;
  entries.forEach((e, i) => {
    plte[i * 3] = e.r;
    plte[i * 3 + 1] = e.g;
    plte[i * 3 + 2] = e.b;
    if (e.a !== 255) transparentCount = i + 1;
  });
  const trns = transparentCount === 0 ? null : Uint8Array.from(entries.slice(0, transparentCount), (e) => e.a);
  const pixels = rgba.length >>> 2;
  const indices = new Uint8Array(pixels);
  for (let i = 0, d = 0; i < pixels; i++, d += 4) {
    const word = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = indexOf.get(word);
  }
  return { plte, trns, indices };
}

function channelSamples(rgba, colourType) {
  const pixels = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const channels = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(pixels * channels);
  for (let i = 0, d = 0, s = 0; i < pixels; i++, d += 4, s += channels) {
    if (colourType === 0) {
      out[s] = rgba[d];
    } else if (colourType === 4) {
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

// ---------------------------------------------------------------------------
// Custom deflate: lazy LZ77, then a shortest-path (optimal) parse over the true
// bit costs, with optimal length-limited Huffman codes (package-merge), written
// as dynamic-Huffman blocks. Beats zlib level 9 by a few percent on these images.
// ---------------------------------------------------------------------------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSymOf(len) {
  for (let s = 28; s >= 0; s--) if (len >= LEN_BASE[s]) return s;
  return 0;
}

function distSymOf(d) {
  for (let s = 29; s >= 0; s--) if (d >= DIST_BASE[s]) return s;
  return 0;
}

// Optimal length-limited Huffman code lengths by package-merge (Moffat-Turpin).
// Level k holds the leaves merged with the packages of level k-1; the selection
// then walks the levels from the top, counting the leaves taken, and the lightest
// symbols gain one bit per level they appear in.
function huffmanLengths(freqs, maxLen) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }
  const m = used.length;
  const leaves = used
    .map((s) => ({ w: freqs[s], leaf: true, sym: s }))
    .sort((a, b) => a.w - b.w || a.sym - b.sym);
  let levels = maxLen;
  while ((1 << levels) < m && levels < 31) levels++;
  const lists = [leaves];
  for (let k = 1; k < levels; k++) {
    const prevList = lists[k - 1];
    const packs = [];
    for (let j = 0; j + 1 < prevList.length; j += 2) {
      packs.push({ w: prevList[j].w + prevList[j + 1].w, leaf: false });
    }
    const merged = [];
    let i = 0;
    let j = 0;
    while (i < leaves.length && j < packs.length) {
      if (leaves[i].w <= packs[j].w) merged.push(leaves[i++]);
      else merged.push(packs[j++]);
    }
    while (i < leaves.length) merged.push(leaves[i++]);
    while (j < packs.length) merged.push(packs[j++]);
    lists.push(merged);
  }
  let take = 2 * m - 2;
  for (let k = levels - 1; k >= 0; k--) {
    const items = lists[k];
    const lim = Math.min(take, items.length);
    let leafCount = 0;
    for (let t = 0; t < lim; t++) if (items[t].leaf) leafCount++;
    for (let j = 0; j < leafCount; j++) lengths[leaves[j].sym]++;
    take = 2 * (take - leafCount);
  }
  return lengths;
}

function canonicalCodes(lengths) {
  const maxLen = Math.max(...lengths, 0);
  const blCount = new Uint32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) {
      codes[s] = nextCode[l];
      nextCode[l]++;
    }
  }
  return { codes, maxLen };
}

class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  write(code, len) {
    this.acc |= (code & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(code, len) {
    for (let k = len - 1; k >= 0; k--) this.write((code >> k) & 1, 1);
  }
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Buffer.from(this.bytes);
  }
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Write one dynamic-Huffman block for a token list. A token is a literal byte
// (a number) or a match {len, dist}.
function encodeBlock(bw, toks, isLast) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (const t of toks) {
    if (typeof t === 'number') litFreq[t]++;
    else {
      litFreq[257 + lenSymOf(t.len)]++;
      distFreq[distSymOf(t.dist)]++;
    }
  }
  litFreq[256]++;
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  const syms = [];
  const extra = [];
  {
    let i = 0;
    while (i < seq.length) {
      const v = seq[i];
      let run = 1;
      while (i + run < seq.length && seq[i + run] === v) run++;
      if (v === 0) {
        let r = run;
        while (r >= 11) {
          const t = Math.min(r, 138);
          syms.push(18);
          extra.push(t - 11);
          r -= t;
        }
        if (r >= 3) {
          syms.push(17);
          extra.push(r - 3);
          r = 0;
        }
        while (r > 0) {
          syms.push(0);
          extra.push(0);
          r--;
        }
      } else {
        syms.push(v);
        extra.push(0);
        let r = run - 1;
        while (r >= 3) {
          const t = Math.min(r, 6);
          syms.push(16);
          extra.push(t - 3);
          r -= t;
        }
        while (r > 0) {
          syms.push(v);
          extra.push(0);
          r--;
        }
      }
      i += run;
    }
  }
  const clFreq = new Uint32Array(19);
  for (const s of syms) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  const { codes: litCode } = canonicalCodes(litLen);
  const { codes: distCode } = canonicalCodes(distLen);
  const { codes: clCode } = canonicalCodes(clLen);
  bw.write(isLast ? 1 : 0, 1);
  bw.write(2, 2);
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.write(clLen[CL_ORDER[k]], 3);
  for (let k = 0; k < syms.length; k++) {
    const s = syms[k];
    bw.writeCode(clCode[s], clLen[s]);
    if (s === 16) bw.write(extra[k], 2);
    else if (s === 17) bw.write(extra[k], 3);
    else if (s === 18) bw.write(extra[k], 7);
  }
  for (const t of toks) {
    if (typeof t === 'number') {
      bw.writeCode(litCode[t], litLen[t]);
    } else {
      const ls = lenSymOf(t.len);
      bw.writeCode(litCode[257 + ls], litLen[257 + ls]);
      bw.write(t.len - LEN_BASE[ls], LEN_EXT[ls]);
      const ds = distSymOf(t.dist);
      bw.writeCode(distCode[ds], distLen[ds]);
      bw.write(t.dist - DIST_BASE[ds], DIST_EXT[ds]);
    }
  }
  bw.writeCode(litCode[256], litLen[256]);
}

function adler32Of(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; ) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function wrapZlib(body, data) {
  const out = Buffer.alloc(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  body.copy(out, 2);
  out.writeUInt32BE(adler32Of(data), 2 + body.length);
  return out;
}

// Encode a token list as one zlib stream, split into blocks of at most ~1 MiB of
// input bytes so each block's Huffman tree stays close to the local statistics.
function encodeTokens(toks, data) {
  const blocks = [];
  let cur = [];
  let curBytes = 0;
  for (const t of toks) {
    const sz = typeof t === 'number' ? 1 : t.len;
    if (curBytes + sz > 1048576 && cur.length > 0) {
      blocks.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(t);
    curBytes += sz;
  }
  if (cur.length) blocks.push(cur);
  const bw = new BitWriter();
  blocks.forEach((b, idx) => encodeBlock(bw, b, idx === blocks.length - 1));
  return wrapZlib(bw.finish(), data);
}

// Lazy LZ77 tokeniser: a 3-byte hash chain over the last 32 KiB, longest match per
// position, emitting a literal when the next position's match is longer.
function tokenizeLazy(data, maxChain) {
  const n = data.length;
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n);
  const toks = [];
  const hashAt = (p) => ((data[p] << 8) ^ (data[p + 1] << 4) ^ data[p + 2]) & 0x7fff;
  function bestMatch(pos) {
    if (pos + 3 > n) return null;
    const h = hashAt(pos);
    let cand = head[h];
    let bestLen = 0;
    let bestDist = 0;
    let chain = 0;
    const maxLen = Math.min(258, n - pos);
    while (cand !== -1 && chain < maxChain) {
      const dist = pos - cand;
      if (dist > 32768) break;
      if (bestLen < maxLen && data[cand + bestLen] === data[pos + bestLen]) {
        let len = 0;
        while (len < maxLen && data[cand + len] === data[pos + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = dist;
          if (len >= 258) break;
        }
      }
      cand = prev[cand];
      chain++;
    }
    return bestLen >= 3 ? { len: bestLen, dist: bestDist } : null;
  }
  function insert(pos) {
    const h = hashAt(pos);
    prev[pos] = head[h];
    head[h] = pos;
  }
  let i = 0;
  while (i < n) {
    const m = bestMatch(i);
    if (m === null) {
      toks.push(data[i]);
      insert(i);
      i++;
      continue;
    }
    const m2 = i + 1 < n ? bestMatch(i + 1) : null;
    if (m2 !== null && m2.len > m.len) {
      toks.push(data[i]);
      insert(i);
      i++;
      continue;
    }
    toks.push(m);
    for (let k = 0; k < m.len; k++) if (i + k + 2 < n) insert(i + k);
    i += m.len;
  }
  return toks;
}

// Bit costs of one literal, one length and one distance under given code lengths.
function bitCosts(litLen, distLen) {
  const lenCost = new Float64Array(259);
  for (let len = 3; len <= 258; len++) {
    const ls = lenSymOf(len);
    lenCost[len] = litLen[257 + ls] + LEN_EXT[ls];
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const ds = distSymOf(d);
    distCost[d] = distLen[ds] + DIST_EXT[ds];
  }
  return { lenCost, distCost };
}

// Shortest-path parse: dp[i] is the cheapest bit cost of encoding data[0..i).
// At each position the literal and the longest match in each distance band are
// considered; the hash table holds only positions before the current one, so every
// match is a real backward reference. Backtracking recovers the token list.
function parseOptimal(data, litLen, distLen, maxChain) {
  const n = data.length;
  const { lenCost, distCost } = bitCosts(litLen, distLen);
  const dp = new Float64Array(n + 1).fill(Infinity);
  const prevPos = new Int32Array(n + 1);
  const prevLen = new Int16Array(n + 1);
  const prevDist = new Int32Array(n + 1);
  dp[0] = 0;
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n);
  const hashAt = (p) => ((data[p] << 8) ^ (data[p + 1] << 4) ^ data[p + 2]) & 0x7fff;
  for (let i = 0; i < n; i++) {
    const litCost = dp[i] + litLen[data[i]];
    if (litCost < dp[i + 1]) {
      dp[i + 1] = litCost;
      prevPos[i + 1] = i;
      prevLen[i + 1] = 0;
    }
    if (i + 3 <= n) {
      const h = hashAt(i);
      let cand = head[h];
      let chain = 0;
      const maxLen = Math.min(258, n - i);
      const bestLen = [0, 0, 0, 0, 0];
      const bestDist = [0, 0, 0, 0, 0];
      while (cand !== -1 && chain < maxChain) {
        const dist = i - cand;
        if (dist > 32768) break;
        const r = dist <= 4 ? 0 : dist <= 32 ? 1 : dist <= 256 ? 2 : dist <= 2048 ? 3 : 4;
        const rb = bestLen[r];
        if (rb < maxLen && data[cand + rb] === data[i + rb]) {
          let len = 0;
          while (len < maxLen && data[cand + len] === data[i + len]) len++;
          if (len > rb && len >= 3) {
            bestLen[r] = len;
            bestDist[r] = dist;
          }
        }
        cand = prev[cand];
        chain++;
      }
      for (let r = 0; r < 5; r++) {
        if (bestLen[r] >= 3) {
          const len = bestLen[r];
          const dist = bestDist[r];
          const c = dp[i] + lenCost[len] + distCost[dist];
          const j = i + len;
          if (c < dp[j]) {
            dp[j] = c;
            prevPos[j] = i;
            prevLen[j] = len;
            prevDist[j] = dist;
          }
        }
      }
    }
    if (i + 2 < n) {
      const h = hashAt(i);
      prev[i] = head[h];
      head[h] = i;
    }
  }
  const toks = [];
  let j = n;
  while (j > 0) {
    const p = prevPos[j];
    if (prevLen[j] === 0) toks.push(data[p]);
    else toks.push({ len: prevLen[j], dist: prevDist[j] });
    j = p;
  }
  toks.reverse();
  return toks;
}

// The full custom deflate: lazy pass for the first cost model, then two rounds of
// optimal parsing with the costs rebuilt from the previous round's tokens.
function deflateCustom(data) {
  let toks = tokenizeLazy(data, 64);
  for (let it = 0; it < 2; it++) {
    const litFreq = new Uint32Array(286);
    const distFreq = new Uint32Array(30);
    for (const t of toks) {
      if (typeof t === 'number') litFreq[t]++;
      else {
        litFreq[257 + lenSymOf(t.len)]++;
        distFreq[distSymOf(t.dist)]++;
      }
    }
    litFreq[256]++;
    const litLen = huffmanLengths(litFreq, 15);
    const distLen = huffmanLengths(distFreq, 15);
    toks = parseOptimal(data, litLen, distLen, 16);
  }
  return encodeTokens(toks, data);
}

// ---------------------------------------------------------------------------
// Per-image encoding: screen the forms and filter choices with a fast deflate,
// then compress the winner with the custom optimal-parse deflate and zlib level 9
// and keep the smallest complete PNG.
// ---------------------------------------------------------------------------

function filterRaw(samples, width, height, bpp, kind) {
  if (kind === 'minsum') return filterMinSum(samples, width, height, bpp);
  if (kind === 'brute') return filterBrute(samples, width, height, bpp);
  return filterFixed(samples, width, height, bpp, kind);
}

function encodeImage(rgba, width, height) {
  const { opaque, grey, colours } = analyseImage(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filterKinds: [0, 'minsum'] });
    }
    if (!grey) {
      // A palette holds a non-grey image in a third of the bytes of RGB, so the
      // channel forms are not tried for it.
      return finishForms(forms, width, height);
    }
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let colourType;
  let trns = null;
  if (grey) {
    colourType = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = opaque || key !== null ? 2 : 6;
    if (key !== null) {
      trns = Uint8Array.of(0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
  }
  const bpp = colourType === 0 ? 1 : colourType === 4 ? 2 : colourType === 2 ? 3 : 4;
  forms.push({
    colourType,
    bpp,
    samples: channelSamples(rgba, colourType),
    plte: null,
    trns,
    filterKinds: [0, 1, 2, 4, 'minsum', 'brute'],
  });
  return finishForms(forms, width, height);
}

function finishForms(forms, width, height) {
  // Screen every form/filter pair with a fast level-6 deflate and keep the best
  // filtered buffer; the expensive compressors then run only on that winner.
  let bestForm = null;
  let bestRaw = null;
  let bestScore = Infinity;
  for (const form of forms) {
    for (const kind of form.filterKinds) {
      const raw = filterRaw(form.samples, width, height, form.bpp, kind);
      const score = deflateSync(raw, { level: 6, memLevel: 9 }).length;
      if (score < bestScore) {
        bestScore = score;
        bestForm = form;
        bestRaw = raw;
      }
    }
  }
  // Compress the winner three ways and keep the smallest stream.
  let bestIdat = deflateSync(bestRaw, { level: 9, memLevel: 9 });
  const filtered = deflateSync(bestRaw, { level: 9, memLevel: 9, strategy: zlibConstants.Z_FILTERED });
  if (filtered.length < bestIdat.length) bestIdat = filtered;
  const custom = deflateCustom(bestRaw);
  if (custom.length < bestIdat.length) bestIdat = custom;
  return assemblePng(width, height, bestForm.colourType, bestForm.plte, bestForm.trns, bestIdat);
}

// ---------------------------------------------------------------------------
// Main: one set of eight screenshots.
// ---------------------------------------------------------------------------

for (const id of readdirSync(INPUT_DIR).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  if (width !== WIDTH || height !== HEIGHT) throw new Error(`${id}: expected ${WIDTH}x${HEIGHT}, got ${width}x${height}`);
  const png = encodeImage(rgba, width, height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
