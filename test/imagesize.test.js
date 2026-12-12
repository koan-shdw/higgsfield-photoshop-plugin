const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const { imageSize, fitInside } = require("../plugin/src/imagesize.js");

function png(width, height) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    return Buffer.concat([length, Buffer.from(type), data, Buffer.alloc(4)]);
  };
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", header),
      chunk("IDAT", zlib.deflateSync(Buffer.alloc(1))),
      chunk("IEND", Buffer.alloc(0)),
    ])
  );
}

function jpeg(width, height) {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.from("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  // A quantisation table segment before the frame header, as real files have.
  const dqt = Buffer.concat([Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00]), Buffer.alloc(64, 1)]);
  const sof = Buffer.from([0xff, 0xc2, 0x00, 0x11, 8, height >> 8, height & 255, width >> 8, width & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return new Uint8Array(Buffer.concat([Buffer.from([0xff, 0xd8]), app0, dqt, sof, Buffer.from([0xff, 0xd9])]));
}

function webpExtended(width, height) {
  const bytes = Buffer.alloc(30);
  bytes.write("RIFF", 0);
  bytes.write("WEBP", 8);
  bytes.write("VP8X", 12);
  bytes.writeUIntLE(width - 1, 24, 3);
  bytes.writeUIntLE(height - 1, 27, 3);
  return new Uint8Array(bytes);
}

test("imageSize reads PNG, JPEG and WebP headers", () => {
  assert.deepEqual(imageSize(png(1024, 768)), { width: 1024, height: 768 });
  assert.deepEqual(imageSize(jpeg(4000, 3000)), { width: 4000, height: 3000 });
  assert.deepEqual(imageSize(webpExtended(2048, 1152)), { width: 2048, height: 1152 });
});

test("imageSize returns null for anything else", () => {
  assert.equal(imageSize(new Uint8Array([1, 2, 3, 4])), null);
  assert.equal(imageSize(new Uint8Array(64)), null);
});

test("fitInside keeps the shape and centres the picture", () => {
  assert.deepEqual(fitInside({ width: 2000, height: 1000 }, 52), { width: 52, height: 26, left: 0, top: 13 });
  assert.deepEqual(fitInside({ width: 500, height: 1000 }, 52), { width: 26, height: 52, left: 13, top: 0 });
  assert.deepEqual(fitInside(null, 52), { width: 52, height: 52, left: 0, top: 0 });
});
