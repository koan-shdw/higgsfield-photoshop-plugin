#!/usr/bin/env node
// Draws the plugin's icons (a plain two-sparkle glyph) as PNG files. Run: node scripts/make-icons.cjs
// The glyph is original to this project; it is deliberately not Higgsfield's or Adobe's logo.

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const OUT = path.join(__dirname, "..", "plugin", "icons");
const SAMPLES = 6; // per axis, for smooth edges

function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}

function png(size, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// A four-point sparkle: the set where sqrt|x| + sqrt|y| <= sqrt(r).
function inSparkle(x, y, cx, cy, r) {
  return Math.sqrt(Math.abs(x - cx)) + Math.sqrt(Math.abs(y - cy)) <= Math.sqrt(r);
}

function draw(size, [red, green, blue]) {
  const rgba = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let hits = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const x = (px + (sx + 0.5) / SAMPLES) / size;
          const y = (py + (sy + 0.5) / SAMPLES) / size;
          if (inSparkle(x, y, 0.42, 0.58, 0.4) || inSparkle(x, y, 0.8, 0.2, 0.18)) hits++;
        }
      }
      const offset = (py * size + px) * 4;
      rgba[offset] = red;
      rgba[offset + 1] = green;
      rgba[offset + 2] = blue;
      rgba[offset + 3] = Math.round((hits / (SAMPLES * SAMPLES)) * 255);
    }
  }
  return png(size, rgba);
}

const LIGHT_GLYPH = [230, 230, 230]; // shown on dark themes
const DARK_GLYPH = [60, 60, 60]; // shown on light themes

fs.mkdirSync(OUT, { recursive: true });
const files = {
  "dark@1x.png": draw(23, LIGHT_GLYPH),
  "dark@2x.png": draw(46, LIGHT_GLYPH),
  "light@1x.png": draw(23, DARK_GLYPH),
  "light@2x.png": draw(46, DARK_GLYPH),
  "plugin-dark@1x.png": draw(48, LIGHT_GLYPH),
  "plugin-dark@2x.png": draw(96, LIGHT_GLYPH),
  "plugin-light@1x.png": draw(48, DARK_GLYPH),
  "plugin-light@2x.png": draw(96, DARK_GLYPH),
};
for (const [name, data] of Object.entries(files)) {
  fs.writeFileSync(path.join(OUT, name), data);
  console.log(name, data.length, "bytes");
}
