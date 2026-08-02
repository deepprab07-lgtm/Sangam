/**
 * Draw the application icon, and write build/icon.ico.
 *
 *   node apps/desktop/scripts/make-icon.mjs
 *
 * A GENERATOR rather than a committed binary, for the reason Doc 04 gives the
 * whole asset manifest: the budget is zero and every mark in this product is
 * drawable. A .ico is opaque to review — nobody can see in a diff that the red
 * drifted — whereas this file is the drawing, and re-running it is the proof.
 *
 * THE MARK. Sangam means confluence, so it is two strokes meeting and leaving
 * as one. It has to survive 16px on a taskbar, which rules out anything with
 * interior detail: at that size it is three thick red bars on near-black, and
 * that is deliberately all it is.
 *
 * COLOURS are Doc 04's tokens, not approximations: bg #0E0F12, red #E5484D,
 * deep red #C8102E for the stem so the join reads at small sizes.
 *
 * No dependencies. PNG is encoded here with node:zlib, and the .ico is a
 * directory of PNG payloads — which Windows has accepted since Vista and which
 * avoids hand-rolling BMP with its bottom-up rows and AND mask.
 */

import { deflateSync } from 'node:zlib';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));
const OUT = join(APP_DIR, 'build', 'icon.ico');
const SIZES = [16, 24, 32, 48, 64, 128, 256];

const BG = [0x0e, 0x0f, 0x12];
const RED = [0xe5, 0x48, 0x4d];
const RED_DEEP = [0xc8, 0x10, 0x2e];

/** Distance from point p to segment ab, all in unit coordinates. */
function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

/**
 * Optical sizing: how much to fatten the strokes at a given pixel size.
 *
 * A stroke that is elegant at 256 is three grey pixels at 16, and the first
 * render of this icon proved it — the mark was there and unreadable. Real icon
 * families hint each size rather than scaling one drawing, so this does too.
 * Deliberately a small table of measured choices, not a formula: the values
 * were picked by rendering each size and looking at it.
 */
function strokeBoost(size) {
  if (size <= 16) return 1.55;
  if (size <= 24) return 1.4;
  if (size <= 32) return 1.28;
  if (size <= 48) return 1.15;
  return 1;
}

/** The confluence: two strokes in, one out. */
function sample(x, y, boost) {
  // Two arms converging on the join, then a single stem leaving it.
  const JOIN_X = 0.5;
  const JOIN_Y = 0.585;
  const ARM_W = 0.085 * boost;
  const STEM_W = 0.105 * boost;
  const dLeft = distToSegment(x, y, 0.265, 0.235, JOIN_X, JOIN_Y);
  const dRight = distToSegment(x, y, 0.735, 0.235, JOIN_X, JOIN_Y);
  const dStem = distToSegment(x, y, JOIN_X, JOIN_Y, JOIN_X, 0.79);
  const arms = Math.min(dLeft, dRight) <= ARM_W / 2;
  const stem = dStem <= STEM_W / 2;
  return { arms, stem };
}

function renderRgba(size) {
  const SS = 4; // supersample factor; the arms are diagonal and alias badly
  const px = Buffer.alloc(size * size * 4);
  const radius = 0.185;
  const boost = strokeBoost(size);
  // The two-tone join is a 256px idea. Below 48 the deep red just reads as a
  // dirty patch, so the whole mark becomes one colour and stays legible.
  const stemColour = size >= 48 ? RED_DEEP : RED;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let inSq = 0;
      let armHits = 0;
      let stemHits = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const ux = (x + (sx + 0.5) / SS) / size;
          const uy = (y + (sy + 0.5) / SS) / size;
          // Rounded-box signed distance. The trailing `- radius` is the whole
          // rounding: without it this is the distance to a plain square and the
          // corners come out sharp, which is what the first render showed.
          const qx = Math.abs(ux - 0.5) - (0.5 - radius);
          const qy = Math.abs(uy - 0.5) - (0.5 - radius);
          const d =
            Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
          if (d > 0) continue;
          inSq++;
          const s = sample(ux, uy, boost);
          if (s.stem) stemHits++;
          else if (s.arms) armHits++;
        }
      }
      const total = SS * SS;
      const o = (y * size + x) * 4;
      if (inSq === 0) {
        px[o] = 0; px[o + 1] = 0; px[o + 2] = 0; px[o + 3] = 0;
        continue;
      }
      // Composite mark over background, then apply the square's own coverage
      // as alpha so the corners stay soft instead of stair-stepping.
      const aArm = armHits / total;
      const aStem = stemHits / total;
      const aMark = Math.min(1, aArm + aStem);
      const markColour = aStem >= aArm ? stemColour : RED;
      for (let c = 0; c < 3; c++) {
        px[o + c] = Math.round(BG[c] * (1 - aMark) + markColour[c] * aMark);
      }
      px[o + 3] = Math.round(255 * (inSq / total));
    }
  }
  return px;
}

/* ---------------------------------------------------------------- PNG ---- */

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  const crcInput = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  out.writeUInt32BE(crc32(crcInput), 8 + data.length);
  return out;
}

function encodePng(size, rgba) {
  const stride = size * 4;
  // One filter byte (0 = None) per scanline.
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------------------------------------------------------------- ICO ---- */

function encodeIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // 1 = icon
  header.writeUInt16LE(entries.length, 4);
  const dir = Buffer.alloc(16 * entries.length);
  let offset = 6 + dir.length;
  entries.forEach((e, i) => {
    const b = i * 16;
    dir[b] = e.size >= 256 ? 0 : e.size; // 0 means 256
    dir[b + 1] = e.size >= 256 ? 0 : e.size;
    dir[b + 2] = 0; // palette
    dir[b + 3] = 0;
    dir.writeUInt16LE(1, b + 4); // colour planes
    dir.writeUInt16LE(32, b + 6); // bits per pixel
    dir.writeUInt32LE(e.png.length, b + 8);
    dir.writeUInt32LE(offset, b + 12);
    offset += e.png.length;
  });
  return Buffer.concat([header, dir, ...entries.map((e) => e.png)]);
}

const entries = SIZES.map((size) => ({ size, png: encodePng(size, renderRgba(size)) }));
await mkdir(dirname(OUT), { recursive: true });
await writeFile(OUT, encodeIco(entries));
// A PNG beside it, so the drawing can be LOOKED AT without an icon viewer.
await writeFile(join(dirname(OUT), 'icon-256.png'), entries[entries.length - 1].png);
console.log(`icon: ${OUT} (${SIZES.join(', ')} px, ${entries.reduce((n, e) => n + e.png.length, 0)} bytes)`);
