// Pure maths for deciding what part of the canvas to send and where the result goes back.
// Rectangles are { left, top, right, bottom } in document pixels.

function rectWidth(rect) {
  return rect.right - rect.left;
}

function rectHeight(rect) {
  return rect.bottom - rect.top;
}

/** "16:9" -> 1.777…; returns null for "auto" and anything unreadable. */
function parseRatio(label) {
  const match = /^\s*(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)\s*$/.exec(String(label));
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return width > 0 && height > 0 ? width / height : null;
}

/** The label from `labels` whose shape is closest to width:height. */
function nearestRatio(width, height, labels) {
  const target = Math.log(width / height);
  let best = null;
  let bestDistance = Infinity;
  for (const label of labels || []) {
    const ratio = parseRatio(label);
    if (!ratio) continue;
    const distance = Math.abs(Math.log(ratio) - target);
    if (distance < bestDistance) {
      best = label;
      bestDistance = distance;
    }
  }
  return best;
}

function clampRect(rect, bounds) {
  return {
    left: Math.max(bounds.left, Math.min(rect.left, bounds.right)),
    top: Math.max(bounds.top, Math.min(rect.top, bounds.bottom)),
    right: Math.max(bounds.left, Math.min(rect.right, bounds.right)),
    bottom: Math.max(bounds.top, Math.min(rect.bottom, bounds.bottom)),
  };
}

function roundRect(rect) {
  return {
    left: Math.round(rect.left),
    top: Math.round(rect.top),
    right: Math.round(rect.right),
    bottom: Math.round(rect.bottom),
  };
}

/** Slides a rectangle back inside the bounds without changing its size. */
function shiftInside(rect, bounds) {
  let { left, top, right, bottom } = rect;
  if (left < bounds.left) {
    right += bounds.left - left;
    left = bounds.left;
  }
  if (right > bounds.right) {
    left -= right - bounds.right;
    right = bounds.right;
  }
  if (top < bounds.top) {
    bottom += bounds.top - top;
    top = bounds.top;
  }
  if (bottom > bounds.bottom) {
    top -= bottom - bounds.bottom;
    bottom = bounds.bottom;
  }
  return { left, top, right, bottom };
}

/**
 * The smallest rectangle of the given shape that contains `rect`, centred on it,
 * then moved inside `bounds`. If that shape cannot fit in the bounds at this size,
 * the largest rectangle of that shape that fits is used instead, kept as close to
 * `rect` as possible.
 */
function growToRatio(rect, ratio, bounds) {
  const boundsWidth = rectWidth(bounds);
  const boundsHeight = rectHeight(bounds);
  let width = rectWidth(rect);
  let height = rectHeight(rect);
  if (width / height < ratio) width = height * ratio;
  else height = width / ratio;

  if (width > boundsWidth || height > boundsHeight) {
    const scale = Math.min(boundsWidth / width, boundsHeight / height);
    width *= scale;
    height *= scale;
  }

  const centreX = (rect.left + rect.right) / 2;
  const centreY = (rect.top + rect.bottom) / 2;
  const placed = {
    left: centreX - width / 2,
    top: centreY - height / 2,
    right: centreX + width / 2,
    bottom: centreY + height / 2,
  };
  return shiftInside(placed, bounds);
}

/**
 * Chooses the area of the document to send to the model.
 *
 * With a selection, some surrounding pixels are included so the model understands the scene,
 * and the area is shaped to an aspect ratio the model supports so the result maps back
 * onto the canvas with one uniform scale.
 *
 * @param {object} input
 * @param {{width:number,height:number}} input.document
 * @param {{left:number,top:number,right:number,bottom:number}|null} input.selection
 * @param {string[]} input.ratios        aspect ratios the model accepts ("auto" entries are ignored)
 * @param {string|null} [input.forcedRatio]  a ratio the user picked, or null for automatic
 * @param {number} [input.padding]       context around a selection, as a fraction of its longer side
 * @returns {{box:object, ratioLabel:string|null, exact:boolean}}
 */
function planCapture(input) {
  const bounds = { left: 0, top: 0, right: input.document.width, bottom: input.document.height };
  const padding = input.padding === undefined ? 0.25 : input.padding;
  const labels = (input.ratios || []).filter((label) => parseRatio(label));

  let region = bounds;
  if (input.selection) {
    const selection = clampRect(input.selection, bounds);
    const pad = Math.max(32, Math.max(rectWidth(selection), rectHeight(selection)) * padding);
    region = clampRect(
      {
        left: selection.left - pad,
        top: selection.top - pad,
        right: selection.right + pad,
        bottom: selection.bottom + pad,
      },
      bounds
    );
  }

  const forced = input.forcedRatio && parseRatio(input.forcedRatio) ? input.forcedRatio : null;
  const ratioLabel = forced || nearestRatio(rectWidth(region), rectHeight(region), labels);
  if (!ratioLabel) return { box: roundRect(region), ratioLabel: null, exact: false };

  const ratio = parseRatio(ratioLabel);
  let box = roundRect(growToRatio(region, ratio, bounds));
  // The box must still contain the whole selection; if shaping it cut the selection off
  // (a selection wider than the ratio allows inside this document), fall back to the region.
  if (input.selection) {
    const selection = roundRect(clampRect(input.selection, bounds));
    const containsSelection =
      box.left <= selection.left && box.top <= selection.top && box.right >= selection.right && box.bottom >= selection.bottom;
    if (!containsSelection) box = roundRect(region);
  }
  const exact = Math.abs(rectWidth(box) / rectHeight(box) / ratio - 1) < 0.01;
  return { box, ratioLabel, exact };
}

/** Pixel size to capture at, so the longer side is at most `maxSide`. */
function captureSize(box, maxSide) {
  const width = rectWidth(box);
  const height = rectHeight(box);
  const scale = Math.min(1, maxSide / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * How to move a freshly placed layer onto the target box.
 * The layer is scaled by one factor (so nothing is stretched) until it covers the box,
 * then centred on it.
 *
 * @param {object} layer   current layer bounds
 * @param {object} box     where it should sit
 * @returns {{scalePercent:number, dx:number, dy:number}}  scale about the layer centre, then translate
 */
function planPlacement(layer, box) {
  const scale = Math.max(rectWidth(box) / rectWidth(layer), rectHeight(box) / rectHeight(layer));
  const layerCentreX = (layer.left + layer.right) / 2;
  const layerCentreY = (layer.top + layer.bottom) / 2;
  const boxCentreX = (box.left + box.right) / 2;
  const boxCentreY = (box.top + box.bottom) / 2;
  return { scalePercent: scale * 100, dx: boxCentreX - layerCentreX, dy: boxCentreY - layerCentreY };
}

/** Mask edge softness for a selection of this size, in pixels. */
function featherFor(selection) {
  const shorter = Math.min(rectWidth(selection), rectHeight(selection));
  return Math.max(1, Math.min(24, Math.round(shorter * 0.015)));
}

module.exports = {
  rectWidth,
  rectHeight,
  parseRatio,
  nearestRatio,
  clampRect,
  roundRect,
  growToRatio,
  planCapture,
  captureSize,
  planPlacement,
  featherFor,
};
