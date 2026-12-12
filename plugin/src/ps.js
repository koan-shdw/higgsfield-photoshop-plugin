// Everything that touches Photoshop: reading pixels and selections, and putting results back.

const { app, core, action, imaging, constants } = require("photoshop");
const uxp = require("uxp");
const { base64Decode } = require("./sha256.js");
const { rectWidth, rectHeight, planPlacement } = require("./geometry.js");

const fs = uxp.storage.localFileSystem;
const SRGB = "sRGB IEC61966-2.1";

function modal(name, work) {
  return core.executeAsModal(work, { commandName: name });
}

function plainBounds(bounds) {
  if (!bounds) return null;
  const rect = {
    left: Number(bounds.left),
    top: Number(bounds.top),
    right: Number(bounds.right),
    bottom: Number(bounds.bottom),
  };
  if (![rect.left, rect.top, rect.right, rect.bottom].every(Number.isFinite)) return null;
  return rect.right > rect.left && rect.bottom > rect.top ? rect : null;
}

function findDocument(documentId) {
  return app.documents.find((document) => document.id === documentId) || null;
}

/** The active document's size and selection, or null when nothing is open. */
function describeActiveDocument() {
  const document = app.activeDocument;
  if (!document) return null;
  let selection = null;
  try {
    selection = plainBounds(document.selection && document.selection.bounds);
  } catch (error) {
    selection = null;
  }
  return {
    id: document.id,
    name: document.name,
    width: Math.round(Number(document.width)),
    height: Math.round(Number(document.height)),
    selection,
  };
}

/** Average-downsamples chunky 8-bit pixels. Used only when Photoshop cannot scale for us. */
function shrink(source, width, height, components, targetWidth, targetHeight) {
  const out = new Uint8Array(targetWidth * targetHeight * components);
  const xRatio = width / targetWidth;
  const yRatio = height / targetHeight;
  for (let y = 0; y < targetHeight; y++) {
    const y0 = Math.floor(y * yRatio);
    const y1 = Math.max(y0 + 1, Math.min(height, Math.floor((y + 1) * yRatio)));
    for (let x = 0; x < targetWidth; x++) {
      const x0 = Math.floor(x * xRatio);
      const x1 = Math.max(x0 + 1, Math.min(width, Math.floor((x + 1) * xRatio)));
      const count = (x1 - x0) * (y1 - y0);
      for (let c = 0; c < components; c++) {
        let sum = 0;
        for (let sy = y0; sy < y1; sy++) {
          const row = sy * width;
          for (let sx = x0; sx < x1; sx++) sum += source[(row + sx) * components + c];
        }
        out[(y * targetWidth + x) * components + c] = Math.round(sum / count);
      }
    }
  }
  return out;
}

/**
 * Copies a block of chunky pixels into a larger canvas. Photoshop trims empty areas from what it
 * returns, so a requested region can come back smaller than asked for.
 */
function pasteInto(canvas, canvasWidth, canvasHeight, components, block, blockWidth, blockHeight, offsetX, offsetY) {
  for (let y = 0; y < blockHeight; y++) {
    const targetY = y + offsetY;
    if (targetY < 0 || targetY >= canvasHeight) continue;
    const startX = Math.max(0, -offsetX);
    const endX = Math.min(blockWidth, canvasWidth - offsetX);
    if (endX <= startX) continue;
    const from = (y * blockWidth + startX) * components;
    const to = (targetY * canvasWidth + startX + offsetX) * components;
    canvas.set(block.subarray(from, from + (endX - startX) * components), to);
  }
}

async function encodeJpeg(imageData) {
  const base64 = await imaging.encodeImageData({ imageData, base64: true });
  return { base64, bytes: base64Decode(base64) };
}

/**
 * Reads a region of the document (or of one layer) as an sRGB JPEG, with transparency shown as white.
 * Must run inside a modal scope.
 * @returns {Promise<{base64:string, bytes:Uint8Array, width:number, height:number}|null>} null when the region is empty
 */
async function readRegionAsJpeg(options) {
  const { documentId, layerId, box, size } = options;
  const request = {
    documentID: documentId,
    sourceBounds: box,
    colorSpace: "RGB",
    colorProfile: SRGB,
    componentSize: 8,
    applyAlpha: true,
  };
  if (layerId !== undefined) request.layerID = layerId;

  let scaled;
  try {
    scaled = await imaging.getPixels({ ...request, targetSize: { width: size.width, height: size.height } });
  } catch (error) {
    return null; // nothing but transparency in this region
  }

  // Photoshop reports the bounds it really used, in the coordinates of the cache level it read from.
  const factor = Math.pow(2, scaled.level || 0);
  const used = plainBounds(scaled.sourceBounds);
  const tolerance = factor + 1;
  const complete =
    used &&
    Math.abs(used.left * factor - box.left) <= tolerance &&
    Math.abs(used.top * factor - box.top) <= tolerance &&
    Math.abs(used.right * factor - box.right) <= tolerance &&
    Math.abs(used.bottom * factor - box.bottom) <= tolerance;

  if (complete) {
    try {
      const jpeg = await encodeJpeg(scaled.imageData);
      return { ...jpeg, width: scaled.imageData.width, height: scaled.imageData.height };
    } finally {
      scaled.imageData.dispose();
    }
  }
  scaled.imageData.dispose();

  // Part of the region is empty. Read what exists at full size and lay it on a white canvas.
  const full = await imaging.getPixels(request);
  let composed;
  try {
    const found = plainBounds(full.sourceBounds);
    if (!found) return null;
    const boxWidth = rectWidth(box);
    const boxHeight = rectHeight(box);
    const components = full.imageData.components;
    const pixels = await full.imageData.getData({ chunky: true });
    let canvas = new Uint8Array(boxWidth * boxHeight * 3).fill(255);
    let block = pixels;
    if (components !== 3) {
      // Defensive: with applyAlpha the data should already be RGB.
      block = new Uint8Array(full.imageData.width * full.imageData.height * 3);
      for (let i = 0, o = 0; i < pixels.length; i += components, o += 3) {
        block[o] = pixels[i];
        block[o + 1] = pixels[components >= 3 ? i + 1 : i];
        block[o + 2] = pixels[components >= 3 ? i + 2 : i];
      }
    }
    pasteInto(canvas, boxWidth, boxHeight, 3, block, full.imageData.width, full.imageData.height, found.left - box.left, found.top - box.top);
    if (size.width !== boxWidth || size.height !== boxHeight) {
      canvas = shrink(canvas, boxWidth, boxHeight, 3, size.width, size.height);
    }
    composed = await imaging.createImageDataFromBuffer(canvas, {
      width: size.width,
      height: size.height,
      components: 3,
      colorSpace: "RGB",
      colorProfile: SRGB,
    });
  } finally {
    full.imageData.dispose();
  }
  try {
    const jpeg = await encodeJpeg(composed);
    return { ...jpeg, width: size.width, height: size.height };
  } finally {
    composed.dispose();
  }
}

/**
 * The selection inside `box` as 8-bit coverage (255 = fully selected), at document resolution.
 * Must run inside a modal scope.
 */
async function readSelectionMask(documentId, box) {
  const width = rectWidth(box);
  const height = rectHeight(box);
  const mask = new Uint8Array(width * height);
  let result;
  try {
    result = await imaging.getSelection({ documentID: documentId, sourceBounds: box });
  } catch (error) {
    return null;
  }
  try {
    const found = plainBounds(result.sourceBounds) || box;
    const data = await result.imageData.getData({ chunky: true });
    const components = result.imageData.components || 1;
    let block = data;
    if (components !== 1) {
      block = new Uint8Array(result.imageData.width * result.imageData.height);
      for (let i = 0, o = 0; o < block.length; i += components, o++) block[o] = data[i];
    }
    pasteInto(mask, width, height, 1, block, result.imageData.width, result.imageData.height, found.left - box.left, found.top - box.top);
  } finally {
    result.imageData.dispose();
  }
  return { data: mask, width, height };
}

/**
 * Captures what a generation needs from the active document in one go:
 * the picture of `box` and, when there is a selection, its mask.
 */
async function captureForGeneration(options) {
  const { documentId, box, size, withSelection } = options;
  return modal("Reading the canvas for Higgsfield", async () => {
    const image = await readRegionAsJpeg({ documentId, box, size });
    const mask = withSelection ? await readSelectionMask(documentId, box) : null;
    return { image, mask };
  });
}

/** The active layer as a JPEG, for use as a reference image. */
async function captureActiveLayer(maxSide) {
  const document = app.activeDocument;
  if (!document) throw new Error("Open a document first.");
  const layer = document.activeLayers[0];
  if (!layer) throw new Error("Select a layer first.");
  const bounds = plainBounds(layer.boundsNoEffects) || plainBounds(layer.bounds);
  if (!bounds) throw new Error("That layer has no pixels to use.");
  const box = {
    left: Math.max(0, Math.floor(bounds.left)),
    top: Math.max(0, Math.floor(bounds.top)),
    right: Math.min(Math.round(Number(document.width)), Math.ceil(bounds.right)),
    bottom: Math.min(Math.round(Number(document.height)), Math.ceil(bounds.bottom)),
  };
  if (box.right <= box.left || box.bottom <= box.top) throw new Error("That layer is outside the canvas.");
  const scale = Math.min(1, maxSide / Math.max(rectWidth(box), rectHeight(box)));
  const size = {
    width: Math.max(1, Math.round(rectWidth(box) * scale)),
    height: Math.max(1, Math.round(rectHeight(box) * scale)),
  };
  const image = await modal("Reading the layer for Higgsfield", () =>
    readRegionAsJpeg({ documentId: document.id, layerId: layer.id, box, size })
  );
  if (!image) throw new Error("That layer has no pixels to use.");
  return { ...image, name: layer.name };
}

/** The foreground colour as "#RRGGBB". */
function foregroundHex() {
  const hex = app.foregroundColor.rgb.hexValue;
  return `#${String(hex).toUpperCase()}`;
}

async function writeTempFile(name, bytes) {
  const folder = await fs.getTemporaryFolder();
  const file = await folder.createFile(name, { overwrite: true });
  const buffer = bytes instanceof Uint8Array ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) : bytes;
  await file.write(buffer, { format: uxp.storage.formats.binary });
  return file;
}

async function removeQuietly(file) {
  try {
    await file.delete();
  } catch (error) {
    // A leftover temp file is harmless; the system clears the folder.
  }
}

async function addSelectionMask(documentId, layerId, box, mask, feather) {
  const maskData = await imaging.createImageDataFromBuffer(mask.data, {
    width: mask.width,
    height: mask.height,
    components: 1,
    chunky: false,
    colorSpace: "Grayscale",
    colorProfile: "Gray Gamma 2.2",
  });
  try {
    // Start from a mask that hides everything, so only the selected pixels of the result show.
    await action.batchPlay(
      [
        {
          _obj: "make",
          new: { _class: "channel" },
          at: { _ref: "channel", _enum: "channel", _value: "mask" },
          using: { _enum: "userMaskEnabled", _value: "hideAll" },
          _options: { dialogOptions: "dontDisplay" },
        },
      ],
      {}
    );
    await imaging.putLayerMask({
      documentID: documentId,
      layerID: layerId,
      kind: "user",
      imageData: maskData,
      replace: false,
      targetBounds: { left: box.left, top: box.top },
    });
  } finally {
    maskData.dispose();
  }

  if (feather > 0) {
    await action.batchPlay(
      [
        {
          _obj: "set",
          _target: [{ _ref: "layer", _id: layerId }],
          to: { _obj: "layer", userMaskFeather: { _unit: "pixelsUnit", _value: feather } },
          _options: { dialogOptions: "dontDisplay" },
        },
      ],
      {}
    );
  }

  // Leave the picture, not the mask, as the thing the user paints on next.
  try {
    await action.batchPlay(
      [{ _obj: "select", _target: [{ _ref: "channel", _enum: "channel", _value: "RGB" }], makeVisible: false }],
      {}
    );
  } catch (error) {
    // Not an RGB document; the mask stays targeted, which is only a minor inconvenience.
  }
}

/** The document's current selection, kept so it can be put back after Photoshop clears it. */
async function snapshotSelection(documentId) {
  try {
    const result = await imaging.getSelection({ documentID: documentId });
    const bounds = plainBounds(result.sourceBounds);
    if (!bounds) {
      result.imageData.dispose();
      return null;
    }
    return { imageData: result.imageData, bounds };
  } catch (error) {
    return null; // nothing selected
  }
}

async function restoreSelection(documentId, snapshot) {
  if (!snapshot) return;
  try {
    await imaging.putSelection({
      documentID: documentId,
      imageData: snapshot.imageData,
      replace: true,
      targetBounds: { left: snapshot.bounds.left, top: snapshot.bounds.top },
    });
  } catch (error) {
    // Losing the marching ants is a nuisance, not a failure of the placement.
  } finally {
    snapshot.imageData.dispose();
  }
}

/**
 * Places result images into a document as Smart Objects, sized onto `box` and, when a
 * selection mask was captured, masked to it. Everything is one step in the History panel.
 *
 * @param {object} options
 * @param {number} options.documentId
 * @param {Array<{bytes:Uint8Array, extension:string}>} options.images
 * @param {{left:number,top:number,right:number,bottom:number}} options.box
 * @param {{data:Uint8Array,width:number,height:number}|null} options.mask
 * @param {number} options.feather
 * @param {string} options.name
 */
async function placeResults(options) {
  const { documentId, images, box, mask, feather, name } = options;
  const document = findDocument(documentId);
  if (!document) throw new Error("The document this was made for is no longer open.");

  await modal("Placing the Higgsfield result", async (context) => {
    if (app.activeDocument.id !== documentId) app.activeDocument = document;
    const suspension = await context.hostControl.suspendHistory({
      documentID: documentId,
      name: images.length > 1 ? "Higgsfield results" : "Higgsfield result",
    });
    // Placing a file and adding a mask both drop the selection; keep whatever is selected now.
    const selection = await snapshotSelection(documentId);
    try {
      for (let index = 0; index < images.length; index++) {
        const image = images[index];
        const file = await writeTempFile(`higgsfield-${Date.now()}-${index}.${image.extension}`, image.bytes);
        try {
          const token = fs.createSessionToken(file);
          await action.batchPlay(
            [
              {
                _obj: "placeEvent",
                null: { _path: token, _kind: "local" },
                freeTransformCenterState: { _enum: "quadCenterState", _value: "QCSAverage" },
                offset: {
                  _obj: "offset",
                  horizontal: { _unit: "pixelsUnit", _value: 0 },
                  vertical: { _unit: "pixelsUnit", _value: 0 },
                },
                _options: { dialogOptions: "dontDisplay" },
              },
            ],
            {}
          );
        } finally {
          await removeQuietly(file);
        }

        const layer = document.activeLayers[0];
        if (!layer) throw new Error("Photoshop did not place the image.");
        const placed = plainBounds(layer.bounds);
        if (placed) {
          const { scalePercent } = planPlacement(placed, box);
          if (Math.abs(scalePercent - 100) > 0.01) {
            await layer.scale(scalePercent, scalePercent, constants.AnchorPosition.MIDDLECENTER);
          }
          const scaled = plainBounds(layer.bounds) || placed;
          const dx = (box.left + box.right) / 2 - (scaled.left + scaled.right) / 2;
          const dy = (box.top + box.bottom) / 2 - (scaled.top + scaled.bottom) / 2;
          if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) await layer.translate(dx, dy);
        }
        layer.name = images.length > 1 ? `${name} (${index + 1}/${images.length})` : name;
        if (mask) await addSelectionMask(documentId, layer.id, box, mask, feather);
      }
    } finally {
      await restoreSelection(documentId, selection);
      await context.hostControl.resumeHistory(suspension);
    }
  });
}

/** Opens result images as new documents, for when nothing was open to place them into. */
async function openAsDocuments(images) {
  await modal("Opening the Higgsfield result", async () => {
    for (let index = 0; index < images.length; index++) {
      const image = images[index];
      const file = await writeTempFile(`higgsfield-${Date.now()}-${index}.${image.extension}`, image.bytes);
      await app.open(file);
    }
  });
}

/** Lets the user pick image files; returns their bytes. */
async function pickImageFiles() {
  const picked = await fs.getFileForOpening({ allowMultiple: true, types: ["png", "jpg", "jpeg", "webp"] });
  const files = Array.isArray(picked) ? picked : picked ? [picked] : [];
  const out = [];
  for (const file of files) {
    const buffer = await file.read({ format: uxp.storage.formats.binary });
    out.push({ name: file.name, bytes: new Uint8Array(buffer) });
  }
  return out;
}

/** Asks where to save a file and writes it. Returns false if the user cancelled. */
async function saveFileAs(suggestedName, bytes) {
  const extension = suggestedName.split(".").pop();
  const file = await fs.getFileForSaving(suggestedName, { types: [extension] });
  if (!file) return false;
  const buffer = bytes instanceof Uint8Array ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) : bytes;
  await file.write(buffer, { format: uxp.storage.formats.binary });
  return true;
}

module.exports = {
  describeActiveDocument,
  findDocument,
  captureForGeneration,
  captureActiveLayer,
  foregroundHex,
  placeResults,
  openAsDocuments,
  pickImageFiles,
  saveFileAs,
};
