import assert from "node:assert/strict";
import sharp from "sharp";

const base = process.env.GIF_TEST_BASE_URL ?? "http://localhost:3000";
const original = { size: 0, delay: 0, loop: null, backgroundMode: "original", backgroundColor: "#ffffff" };

async function json(url, options) {
  const response = await fetch(new URL(url, base), options);
  assert.equal(response.status, 200, `${url}: ${response.status}`);
  return response.json();
}

const home = await fetch(base);
assert.equal(home.status, 200, "home route");
const catalog = await json("/api/gifs");
assert.ok(catalog.items.length > 0, "add a GIF to the archive before running the API regression");
const targetFile = process.env.GIF_TEST_FILE ?? "light.gif";
const item = catalog.items.find((entry) => entry.fileName === targetFile) ?? catalog.items[0];
if (process.env.GIF_TEST_FILE) assert.equal(item.fileName, targetFile, "requested regression GIF must be present");
const analysis = await json(`/api/gifs/analyze/${item.id}`);
assert.ok(analysis.source.width > 0);
const source = analysis.colors.find((slot) => slot.isStroke) ?? analysis.colors[0];
assert.ok(source, "source palette");
const edit = { colors: [{ source: source.hex, target: "#ffc738" }], stroke: "regular" };
const headers = { "Content-Type": "application/json" };

const poster = await fetch(new URL(`/api/gifs/poster/${item.id}?size=78`, base));
assert.equal(poster.status, 200);
assert.match(poster.headers.get("content-type"), /image\/png/);
const posterInfo = await sharp(Buffer.from(await poster.arrayBuffer())).metadata();
assert.ok(posterInfo.width <= 78 && posterInfo.height <= 78);

const preview = await json(`/api/gifs/preview/${item.id}?size=150`, { method: "POST", headers, body: JSON.stringify(edit) });
const download = await fetch(new URL(`/api/gifs/variant/${item.id}`, base), {
  method: "POST", headers, body: JSON.stringify({ ...edit, export: original }),
});
assert.equal(download.status, 200);
assert.match(download.headers.get("content-type"), /image\/gif/);
assert.match(download.headers.get("content-disposition"), /attachment/);
const output = Buffer.from(await download.arrayBuffer());
const metadata = await sharp(output, { animated: true }).metadata();
assert.equal(metadata.width, analysis.source.width);
assert.equal(metadata.pageHeight ?? metadata.height, analysis.source.height);
assert.equal(metadata.pages ?? 1, analysis.source.frames);
const expected = await sharp(output, { animated: true, limitInputPixels: false })
  .resize({ width: 150, height: 150, fit: "inside", withoutEnlargement: true })
  .ensureAlpha().raw().toBuffer();
assert.deepEqual(Buffer.from(preview.data, "base64"), expected);
assert.equal(preview.pages, analysis.source.frames);

const inputResponse = await fetch(new URL(item.src, base));
assert.equal(inputResponse.status, 200);
const input = Buffer.from(await inputResponse.arrayBuffer());
const noOp = await fetch(new URL(`/api/gifs/variant/${item.id}`, base), {
  method: "POST", headers, body: JSON.stringify({ colors: [], stroke: "regular", export: original }),
});
assert.equal(noOp.status, 200);
assert.deepEqual(Buffer.from(await noOp.arrayBuffer()), input);
assert.equal((await fetch(new URL("/api/gifs/preview/nonexistent", base))).status, 404);
console.log(JSON.stringify({ api: "passed", base, file: item.fileName, width: metadata.width, height: metadata.pageHeight ?? metadata.height, frames: preview.pages, bytes: output.length, previewMatchesExport: true, noOpByteIdentical: true }));
