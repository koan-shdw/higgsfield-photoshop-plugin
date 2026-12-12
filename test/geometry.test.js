const test = require("node:test");
const assert = require("node:assert/strict");
const {
  parseRatio,
  nearestRatio,
  planCapture,
  captureSize,
  planPlacement,
  featherFor,
  rectWidth,
  rectHeight,
} = require("../plugin/src/geometry.js");

const RATIOS = ["auto", "1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9"];

test("parseRatio reads ratios and rejects words", () => {
  assert.equal(parseRatio("16:9"), 16 / 9);
  assert.equal(parseRatio("1:1"), 1);
  assert.equal(parseRatio("auto"), null);
  assert.equal(parseRatio("match_first_image"), null);
});

test("nearestRatio picks the closest shape and ignores non-ratios", () => {
  assert.equal(nearestRatio(1920, 1080, RATIOS), "16:9");
  assert.equal(nearestRatio(1000, 1010, RATIOS), "1:1");
  assert.equal(nearestRatio(1000, 1500, RATIOS), "2:3");
  assert.equal(nearestRatio(100, 100, ["auto"]), null);
});

test("a whole canvas that already has a supported shape is sent as is", () => {
  const plan = planCapture({ document: { width: 1920, height: 1080 }, selection: null, ratios: RATIOS });
  assert.deepEqual(plan.box, { left: 0, top: 0, right: 1920, bottom: 1080 });
  assert.equal(plan.ratioLabel, "16:9");
  assert.equal(plan.exact, true);
});

test("a canvas with an odd shape sends the largest supported shape inside it", () => {
  const plan = planCapture({ document: { width: 1000, height: 700 }, selection: null, ratios: RATIOS });
  assert.equal(plan.ratioLabel, "3:2");
  assert.equal(plan.exact, true);
  assert.ok(plan.box.left >= 0 && plan.box.right <= 1000 && plan.box.top >= 0 && plan.box.bottom <= 700);
});

test("a selection gets context around it, in a supported shape, inside the document", () => {
  const selection = { left: 400, top: 300, right: 600, bottom: 400 };
  const plan = planCapture({ document: { width: 2000, height: 1500 }, selection, ratios: RATIOS });
  const { box } = plan;
  assert.ok(box.left <= selection.left - 32 && box.right >= selection.right + 32);
  assert.ok(box.top <= selection.top - 32 && box.bottom >= selection.bottom + 32);
  assert.ok(box.left >= 0 && box.top >= 0 && box.right <= 2000 && box.bottom <= 1500);
  assert.equal(plan.exact, true);
  assert.ok(Math.abs(rectWidth(box) / rectHeight(box) - parseRatio(plan.ratioLabel)) < 0.01);
});

test("a selection in a corner keeps its shape by sliding the box inside the document", () => {
  const selection = { left: 0, top: 0, right: 100, bottom: 100 };
  const plan = planCapture({ document: { width: 1000, height: 1000 }, selection, ratios: RATIOS });
  assert.equal(plan.box.left, 0);
  assert.equal(plan.box.top, 0);
  assert.equal(plan.ratioLabel, "1:1");
  assert.equal(plan.exact, true);
});

test("the box always contains the whole selection, even when the shape cannot fit", () => {
  // A selection as wide as a very wide document: no supported ratio contains it exactly.
  const selection = { left: 0, top: 40, right: 4000, bottom: 60 };
  const plan = planCapture({ document: { width: 4000, height: 100 }, selection, ratios: RATIOS });
  assert.ok(plan.box.left <= selection.left && plan.box.right >= selection.right);
  assert.ok(plan.box.top <= selection.top && plan.box.bottom >= selection.bottom);
  assert.equal(plan.exact, false);
});

test("a forced ratio wins over the automatic choice", () => {
  const plan = planCapture({
    document: { width: 1920, height: 1080 },
    selection: null,
    ratios: RATIOS,
    forcedRatio: "1:1",
  });
  assert.equal(plan.ratioLabel, "1:1");
  assert.equal(rectWidth(plan.box), rectHeight(plan.box));
  assert.equal(rectHeight(plan.box), 1080);
});

test("a model without ratios still gets a box", () => {
  const plan = planCapture({ document: { width: 800, height: 600 }, selection: null, ratios: [] });
  assert.deepEqual(plan.box, { left: 0, top: 0, right: 800, bottom: 600 });
  assert.equal(plan.ratioLabel, null);
});

test("captureSize shrinks only what is too large", () => {
  assert.deepEqual(captureSize({ left: 0, top: 0, right: 4000, bottom: 2000 }, 2048), { width: 2048, height: 1024 });
  assert.deepEqual(captureSize({ left: 10, top: 10, right: 510, bottom: 310 }, 2048), { width: 500, height: 300 });
});

test("planPlacement covers the box with one scale and centres on it", () => {
  // A 1024x1024 result placed at the canvas centre must land on a 500x500 box.
  const layer = { left: 488, top: 238, right: 1512, bottom: 1262 };
  const box = { left: 100, top: 200, right: 600, bottom: 700 };
  const plan = planPlacement(layer, box);
  assert.ok(Math.abs(plan.scalePercent - (500 / 1024) * 100) < 1e-9);
  assert.equal(plan.dx, 350 - 1000);
  assert.equal(plan.dy, 450 - 750);
});

test("planPlacement never leaves part of the box uncovered", () => {
  const plan = planPlacement({ left: 0, top: 0, right: 1000, bottom: 1000 }, { left: 0, top: 0, right: 800, bottom: 400 });
  assert.equal(plan.scalePercent, 80);
});

test("featherFor stays within sensible limits", () => {
  assert.equal(featherFor({ left: 0, top: 0, right: 20, bottom: 20 }), 1);
  assert.equal(featherFor({ left: 0, top: 0, right: 400, bottom: 800 }), 6);
  assert.equal(featherFor({ left: 0, top: 0, right: 9000, bottom: 9000 }), 24);
});
