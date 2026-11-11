import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createColorReplacer } from "@/lib/gif-color";
import { readGifStructure, recolorGifPalette, setGifTiming } from "@/lib/gif-palette";
import { makeFixture } from "./fixtures";

const slots = [{ hex: "#111330" }, { hex: "#ebe6ef" }, { hex: "#ffc738" }, { hex: "#f24c00" }];

test("identity mapping preserves every RGB channel", () => {
  const replace = createColorReplacer(slots, new Map());
  for (const pixel of [{ r: 17, g: 19, b: 48 }, { r: 255, g: 255, b: 255 }, { r: 105, g: 101, b: 117 }]) {
    assert.deepEqual(replace(pixel), pixel);
  }
});

test("source colors map exactly to the chosen target, including black and white", () => {
  for (const target of [{ r: 255, g: 199, b: 56 }, { r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 }]) {
    const replace = createColorReplacer(slots, new Map([["#111330", target]]));
    assert.deepEqual(replace({ r: 17, g: 19, b: 48 }), target);
    assert.deepEqual(replace({ r: 235, g: 230, b: 239 }), { r: 235, g: 230, b: 239 });
    assert.deepEqual(replace({ r: 255, g: 199, b: 56 }), { r: 255, g: 199, b: 56 });
  }
});

test("antialiased mixtures keep coverage without recoloring an unchanged fill", () => {
  const replace = createColorReplacer(slots.slice(0, 2), new Map([["#111330", { r: 255, g: 199, b: 56 }]]));
  const result = replace({ r: 126, g: 125, b: 144 });
  assert.ok(Math.abs(result.r - 245) <= 1);
  assert.ok(Math.abs(result.g - 215) <= 1);
  assert.ok(Math.abs(result.b - 148) <= 1);
  assert.deepEqual(replace({ r: 255, g: 255, b: 255 }), { r: 255, g: 255, b: 255 });
});

test("invalid and truncated GIF data is rejected", () => {
  assert.throws(() => readGifStructure(Buffer.from("not a GIF")));
  assert.throws(() => readGifStructure(Buffer.from("GIF89a1234567")));
});

test("recoloring changes only color tables; compressed frames and control blocks stay byte-identical", async () => {
  const item = await makeFixture();
  const input = await readFile(item.absolutePath);
  const structure = readGifStructure(input);
  const output = recolorGifPalette(input, ({ r, g, b }) => ({ r: 255 - r, g, b }));
  assert.notDeepEqual(input, output);
  const originalRest = Buffer.from(input);
  const editedRest = Buffer.from(output);
  for (const table of structure.tables) {
    originalRest.fill(0, table.offset, table.offset + table.length);
    editedRest.fill(0, table.offset, table.offset + table.length);
  }
  assert.deepEqual(editedRest, originalRest);
  assert.deepEqual(readGifStructure(output), structure);
});

test("local frame palettes are recolored too", async () => {
  const item = await makeFixture();
  const input = await readFile(item.absolutePath);
  const original = readGifStructure(input);
  const offset = original.frames[0].offset;
  const table = original.tables[0];
  const header = Buffer.from(input.subarray(0, offset + 10));
  header[offset + 9] = 0x80 | (input[10] & 7);
  const withLocal = Buffer.concat([header, input.subarray(table.offset, table.offset + table.length), input.subarray(offset + 10)]);
  const structure = readGifStructure(withLocal);
  assert.equal(structure.tables.length, original.tables.length + 1);
  const output = recolorGifPalette(withLocal, () => ({ r: 4, g: 5, b: 6 }));
  for (const palette of structure.tables) {
    for (let index = palette.offset; index < palette.offset + palette.length; index += 3) {
      assert.deepEqual([...output.subarray(index, index + 3)], [4, 5, 6]);
    }
  }
});

test("default timing is byte-identical; explicit duration changes preserve every frame", async () => {
  const input = await readFile((await makeFixture()).absolutePath);
  assert.deepEqual(setGifTiming(input, 0, null), input);
  const original = readGifStructure(input);
  const changed = readGifStructure(setGifTiming(input, 540, null));
  assert.equal(changed.frames.length, original.frames.length);
  assert.equal(changed.frames.reduce((sum, frame) => sum + frame.delay, 0), 540);
  assert.equal(changed.loop, original.loop);
});

test("loop changes preserve animation data and disabling looping plays once", async () => {
  const input = await readFile((await makeFixture()).absolutePath);
  const infinite = setGifTiming(input, 0, true);
  assert.equal(readGifStructure(infinite).loop, 0);
  const once = setGifTiming(input, 0, false);
  assert.equal(readGifStructure(once).loop, null);
  const restored = setGifTiming(once, 0, true);
  assert.equal(readGifStructure(restored).loop, 0);
  assert.equal(readGifStructure(restored).frames.length, 6);
});
