#!/usr/bin/env node
// Packs the plugin folder into an installable .ccx file (a zip archive) in dist/.
// No dependencies: node scripts/package.cjs

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const SOURCE = path.join(__dirname, "..", "plugin");
const DIST = path.join(__dirname, "..", "dist");

function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function listFiles(folder, prefix) {
  const out = [];
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(folder, entry.name);
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(full, relative));
    else out.push({ full, relative });
  }
  return out.sort((a, b) => a.relative.localeCompare(b.relative));
}

function zip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  // A fixed timestamp keeps the archive identical for identical sources.
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  for (const file of files) {
    const data = fs.readFileSync(file.full);
    const packed = zlib.deflateRawSync(data, { level: 9 });
    const name = Buffer.from(file.relative, "utf8");
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, packed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + packed.length;
  }

  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const manifest = JSON.parse(fs.readFileSync(path.join(SOURCE, "manifest.json"), "utf8"));
const files = listFiles(SOURCE, "");
const target = path.join(DIST, `higgsfield-photoshop-plugin-${manifest.version}.ccx`);
fs.mkdirSync(DIST, { recursive: true });
fs.writeFileSync(target, zip(files));
console.log(`${path.relative(process.cwd(), target)}  (${files.length} files, ${fs.statSync(target).size} bytes)`);
