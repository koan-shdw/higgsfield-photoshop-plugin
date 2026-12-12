// Reads the pixel size of a PNG, JPEG or WebP from its header bytes.
// Photoshop's plugin runtime cannot decode images in script, and the panel only needs the size.

function be16(bytes, offset) {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function be32(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function le24(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
}

function tag(bytes, offset) {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

function pngSize(bytes) {
  if (bytes.length < 24 || be32(bytes, 0) !== 0x89504e47 || tag(bytes, 12) !== "IHDR") return null;
  return { width: be32(bytes, 16), height: be32(bytes, 20) };
}

function jpegSize(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      offset++; // padding
      continue;
    }
    // Start-of-frame markers carry the size; C4, C8 and CC are other things in that range.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: be16(bytes, offset + 7), height: be16(bytes, offset + 5) };
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      offset += 2; // markers without a length
      continue;
    }
    offset += 2 + be16(bytes, offset + 2);
  }
  return null;
}

function webpSize(bytes) {
  if (bytes.length < 30 || tag(bytes, 0) !== "RIFF" || tag(bytes, 8) !== "WEBP") return null;
  const kind = tag(bytes, 12);
  if (kind === "VP8X") return { width: le24(bytes, 24) + 1, height: le24(bytes, 27) + 1 };
  if (kind === "VP8 ") {
    return { width: (bytes[26] | (bytes[27] << 8)) & 0x3fff, height: (bytes[28] | (bytes[29] << 8)) & 0x3fff };
  }
  if (kind === "VP8L") {
    return {
      width: 1 + (bytes[21] | ((bytes[22] & 0x3f) << 8)),
      height: 1 + ((bytes[22] >> 6) | (bytes[23] << 2) | ((bytes[24] & 0x0f) << 10)),
    };
  }
  return null;
}

/** @returns {{width:number,height:number}|null} */
function imageSize(bytes) {
  const size = pngSize(bytes) || jpegSize(bytes) || webpSize(bytes);
  return size && size.width > 0 && size.height > 0 ? size : null;
}

/** Fits a width x height picture inside a square tile, centred. */
function fitInside(size, tile) {
  if (!size) return { width: tile, height: tile, left: 0, top: 0 };
  const scale = Math.min(tile / size.width, tile / size.height);
  const width = Math.max(1, Math.round(size.width * scale));
  const height = Math.max(1, Math.round(size.height * scale));
  return { width, height, left: Math.round((tile - width) / 2), top: Math.round((tile - height) / 2) };
}

module.exports = { imageSize, fitInside };
