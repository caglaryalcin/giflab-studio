import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { analyzeGif, createEditedGif, createEditedGifPreview, createGifPoster, createGifPreview } from "@/lib/gif-variant";
import { readGifStructure, recolorGifPalette } from "@/lib/gif-palette";
import type { GifExportSettings, GifPreviewFrameData } from "@/types";
import { archiveItem, makeFixture, testRoot } from "./fixtures";

const originalSettings: GifExportSettings = { size: 0, delay: 0, loop: null, backgroundColor: "#ffffff", backgroundMode: "original" };

async function expectedPreview(input: Buffer, size: number) {
  return sharp(input, { animated: true, limitInputPixels: false })
    .resize({ width: size, height: size, fit: "inside", withoutEnlargement: true })
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
}

function assertPreview(preview: GifPreviewFrameData, expected: Buffer) {
  assert.deepEqual(Buffer.from(preview.data, "base64"), expected, "preview must be rendered from the actual edited GIF before resizing");
}

test("analysis detects separate yellow/orange colors and reports original dimensions/timing", async () => {
  const item = await makeFixture();
  const analysis = await analyzeGif(item);
  assert.ok(analysis.colors.some((color) => color.hex === "#ffc738"));
  assert.ok(analysis.colors.some((color) => /^#f[0-9][0-6][0-9a-f]0[0-9a-f]$/.test(color.hex)), "orange and yellow must be separate slots");
  const pixels = await sharp(item.absolutePath, { animated: true }).ensureAlpha().raw().toBuffer();
  const actualColors = new Set<string>();
  for (let index = 0; index < pixels.length; index += 4) {
    if (pixels[index + 3] > 0) actualColors.add(`#${pixels.subarray(index, index + 3).toString("hex")}`);
  }
  for (const slot of analysis.colors) assert.ok(actualColors.has(slot.hex), "swatches must be actual source colors, never averages");
  assert.deepEqual(analysis.source, { width: 96, height: 64, frames: 6, duration: 270, loop: 3 });
});

test("no-op export is byte-identical, including source transparency, local palettes, timing and loop", async () => {
  const item = await makeFixture();
  const input = await readFile(item.absolutePath);
  assert.deepEqual(await createEditedGif(item, { colors: [], stroke: "regular", export: originalSettings }), input);
});

test("color-only export preserves compressed frames and every alpha pixel at original resolution", async () => {
  const item = await makeFixture();
  const analysis = await analyzeGif(item);
  const source = analysis.colors.find((slot) => slot.isStroke);
  assert.ok(source);
  const input = await readFile(item.absolutePath);
  const output = await createEditedGif(item, { colors: [{ source: source.hex, target: "#ffc738" }], stroke: "regular", export: originalSettings });
  assert.equal(output.length, input.length);
  assert.deepEqual(readGifStructure(output), readGifStructure(input));
  const before = await sharp(input, { animated: true }).ensureAlpha().raw().toBuffer();
  const after = await sharp(output, { animated: true }).ensureAlpha().raw().toBuffer();
  let changed = 0;
  for (let index = 0; index < before.length; index += 4) {
    assert.equal(after[index + 3], before[index + 3], `alpha at pixel ${index / 4}`);
    if (before[index + 3] > 0 && !after.subarray(index, index + 3).equals(before.subarray(index, index + 3))) changed += 1;
    if (before[index] === 255 && before[index + 1] === 255 && before[index + 2] === 255 && before[index + 3] === 255) {
      assert.deepEqual([...after.subarray(index, index + 4)], [255, 255, 255, 255], "opaque white artwork must stay opaque white");
    }
  }
  assert.ok(changed > 100);
});

test("preview and export are pixel-identical after the same resize, across all animation frames", async () => {
  const item = await makeFixture();
  const analysis = await analyzeGif(item);
  const source = analysis.colors.find((slot) => slot.isStroke);
  assert.ok(source);
  const request = { colors: [{ source: source.hex, target: "#ffc738" }], stroke: "regular" as const };
  const output = await createEditedGif(item, request);
  const preview = await createEditedGifPreview(item, request, 48);
  const expected = await expectedPreview(output, 48);
  assertPreview(preview, expected.data);
  assert.equal(preview.pages, 6);
  assert.deepEqual(preview.delay, [20, 30, 40, 50, 60, 70]);
  assert.equal(preview.width, 48);
  assert.equal(preview.pageHeight, 32);
});

test("unedited preview preserves all frames and cannot be contaminated by a previous edit", async () => {
  const item = await makeFixture();
  const input = await readFile(item.absolutePath);
  const original = await createGifPreview(item, 48);
  await createEditedGifPreview(item, { colors: [{ source: "#111330", target: "#ff0000" }], stroke: "regular" }, 48);
  const reset = await createGifPreview(item, 48);
  assert.deepEqual(reset, original);
  assertPreview(reset, (await expectedPreview(input, 48)).data);
});

test("solid background composites transparency while preserving opaque white artwork", async () => {
  const item = await makeFixture();
  const input = await readFile(item.absolutePath);
  const output = await createEditedGif(item, { colors: [], stroke: "regular", export: { ...originalSettings, backgroundMode: "solid", backgroundColor: "#00ff00" } });
  const before = await sharp(input, { page: 0 }).ensureAlpha().raw().toBuffer();
  const after = await sharp(output, { page: 0 }).ensureAlpha().raw().toBuffer();
  let whitePixels = 0;
  for (let index = 0; index < before.length; index += 4) {
    assert.equal(after[index + 3], 255);
    if (before[index + 3] === 0) assert.deepEqual([...after.subarray(index, index + 3)], [0, 255, 0]);
    if (before.subarray(index, index + 4).equals(Buffer.from([255, 255, 255, 255]))) {
      whitePixels += 1;
      assert.deepEqual([...after.subarray(index, index + 4)], [255, 255, 255, 255]);
    }
  }
  assert.ok(whitePixels > 10);
});

test("explicit size, duration and stroke options still produce a valid animated GIF", async () => {
  const item = await makeFixture();
  for (const stroke of ["light", "bold"] as const) {
    const output = await createEditedGif(item, { colors: [], stroke, export: { ...originalSettings, size: 128, delay: 540, loop: true } });
    const metadata = await sharp(output, { animated: true }).metadata();
    assert.equal(metadata.width, 128);
    assert.equal(metadata.pageHeight, 128);
    assert.equal(metadata.pages, 6);
    assert.equal(metadata.loop, 0);
    assert.equal(metadata.delay?.reduce((sum, delay) => sum + delay, 0), 540);
  }
});

test("archive GIFs can be replaced and deleted after poster/preview generation while the process stays running", async () => {
  const item = await makeFixture();
  const input = await readFile(item.absolutePath);
  const firstPoster = await createGifPoster(item, 48);
  await createGifPreview(item, 48);
  const moved = `${item.absolutePath}.moved`;
  await rename(item.absolutePath, moved);
  const replacement = recolorGifPalette(input, ({ r, g, b }) => ({ r: 255 - r, g: 255 - g, b: 255 - b }));
  await writeFile(item.absolutePath, replacement);
  await unlink(moved);
  const updated = await archiveItem(item.absolutePath);
  assert.notDeepEqual(await createGifPoster(updated, 48), firstPoster, "replacement must produce a new thumbnail");
  await createGifPreview(updated, 48);
  await unlink(updated.absolutePath);
});

test("an exported GIF can be re-imported, analyzed, recolored and exported again", async () => {
  const item = await makeFixture();
  const original = await analyzeGif(item);
  const stroke = original.colors.find((slot) => slot.isStroke);
  assert.ok(stroke);
  const output = await createEditedGif(item, { colors: [{ source: stroke.hex, target: "#4b5563" }], stroke: "regular", export: originalSettings });
  const file = path.join(testRoot, `reimported-${randomUUID()}.gif`);
  await writeFile(file, output);
  const reimported = await archiveItem(file);
  const analysis = await analyzeGif(reimported);
  assert.ok(analysis.colors.some((slot) => slot.hex === "#4b5563"));
  assert.deepEqual(analysis.source, original.source);
  const request = { colors: [{ source: "#4b5563", target: "#ff00ff" }], stroke: "regular" as const };
  const secondExport = await createEditedGif(reimported, { ...request, export: originalSettings });
  assert.notDeepEqual(secondExport, output);
  assert.deepEqual(readGifStructure(secondExport), readGifStructure(output));
  assertPreview(await createEditedGifPreview(reimported, request, 48), (await expectedPreview(secondExport, 48)).data);
});

test("opaque white artwork is detected as an editable color", async () => {
  const file = path.join(testRoot, `white-${randomUUID()}.gif`);
  await writeFile(file, await sharp({ create: { width: 16, height: 16, channels: 4, background: "white" } }).gif().toBuffer());
  const item = await archiveItem(file);
  const analysis = await analyzeGif(item);
  assert.ok(analysis.colors.some((slot) => slot.hex === "#ffffff"));
  const output = await createEditedGif(item, { colors: [{ source: "#ffffff", target: "#ff0000" }], stroke: "regular" });
  assert.deepEqual([...(await sharp(output).ensureAlpha().raw().toBuffer()).subarray(0, 4)], [255, 0, 0, 255]);
});

const reimportFile = path.resolve(process.env.GIF_REIMPORT_REGRESSION_FILE ?? "public/gif-archive/light-edited-regular(2).gif");
test("reported re-imported GIF has a palette and supports another lossless color export", { skip: !existsSync(reimportFile) }, async () => {
  const item = await archiveItem(reimportFile);
  const analysis = await analyzeGif(item);
  assert.ok(analysis.colors.length > 0);
  const input = await readFile(reimportFile);
  const output = await createEditedGif(item, { colors: [{ source: analysis.colors[0].hex, target: "#ffc738" }], stroke: "regular", export: originalSettings });
  assert.deepEqual(readGifStructure(output), readGifStructure(input));
  assert.notDeepEqual(output, input);
});

const realFile = path.resolve(process.env.GIF_REGRESSION_FILE ?? "public/gif-archive/light.gif");
test("reported light.gif regression: native resolution, all 121 frames and resized export/preview match", { skip: !existsSync(realFile), timeout: 120000 }, async () => {
  const item = await archiveItem(realFile);
  const input = await readFile(realFile);
  const analysis = await analyzeGif(item);
  const source = analysis.colors.find((slot) => slot.isStroke);
  assert.ok(source);
  const request = { colors: [{ source: source.hex, target: "#ffc738" }], stroke: "regular" as const };
  const output = await createEditedGif(item, { ...request, export: originalSettings });
  assert.equal(output.length, input.length);
  const original = readGifStructure(input);
  const edited = readGifStructure(output);
  assert.deepEqual(edited, original);
  const inputRest = Buffer.from(input);
  const outputRest = Buffer.from(output);
  for (const table of original.tables) {
    inputRest.fill(0, table.offset, table.offset + table.length);
    outputRest.fill(0, table.offset, table.offset + table.length);
  }
  assert.deepEqual(outputRest, inputRest, "LZW frame payloads, disposal and transparency controls must remain byte-identical");
  const preview = await createEditedGifPreview(item, request, 150);
  assert.equal(preview.pages, original.frames.length);
  assertPreview(preview, (await expectedPreview(output, 150)).data);
  await writeFile(path.join(testRoot, "light-recolored.gif"), output);
  const comparison = await sharp({ create: { width: 800, height: 400, channels: 4, background: "white" } }).composite([
    { input: await sharp(input, { page: 20 }).resize(400, 400).png().toBuffer(), left: 0, top: 0 },
    { input: await sharp(output, { page: 20 }).resize(400, 400).png().toBuffer(), left: 400, top: 0 },
  ]).png().toBuffer();
  await writeFile(path.join(testRoot, "light-comparison.png"), comparison);
  console.log(JSON.stringify({ realGif: { width: original.width, height: original.height, frames: original.frames.length, bytes: output.length, paletteOnly: true } }));
});
