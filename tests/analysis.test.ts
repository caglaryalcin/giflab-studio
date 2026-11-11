import assert from "node:assert/strict";
import { test } from "node:test";
import { isGifColorAnalysis, loadGifColorAnalysis } from "@/lib/gif-analysis";
import type { GifColorAnalysis } from "@/types";

const analysis: GifColorAnalysis = {
  itemId: "reimported", stroke: "regular",
  colors: [{ id: "color-1", hex: "#4b5563", count: 100, percentage: 1, luminance: 84, isStroke: true }],
  source: { width: 1000, height: 1000, frames: 121, duration: 2420, loop: 0 },
};

test("analysis validation rejects legacy/incomplete payloads instead of applying a broken editor state", () => {
  assert.equal(isGifColorAnalysis({ ...analysis, source: undefined }), false);
  assert.equal(isGifColorAnalysis({ ...analysis, source: {} }), false);
  assert.equal(isGifColorAnalysis({ ...analysis, source: { ...analysis.source, frames: 0 } }), false);
  assert.equal(isGifColorAnalysis(analysis), true);
});

test("a stale analysis response is retried fresh without dropping valid colors", async () => {
  let requests = 0;
  const result = await loadGifColorAnalysis("/analysis", analysis.itemId, new AbortController().signal, async (_url, options) => {
    assert.equal(options?.cache, "no-store");
    requests += 1;
    return Response.json(requests === 1 ? { ...analysis, source: undefined } : analysis);
  });
  assert.deepEqual(result, analysis);
  assert.equal(requests, 2);
});

test("an initial file-copy/analysis failure recovers automatically on the next request", async () => {
  let requests = 0;
  const result = await loadGifColorAnalysis("/analysis", analysis.itemId, new AbortController().signal, async () => {
    requests += 1;
    return requests === 1 ? Response.json({ error: "Color analysis unavailable" }, { status: 422 }) : Response.json(analysis);
  });
  assert.deepEqual(result.colors, analysis.colors);
  assert.equal(requests, 2);
});

test("persistent failures report an error; a subsequent retry can succeed", async () => {
  let requests = 0;
  await assert.rejects(loadGifColorAnalysis("/analysis", analysis.itemId, new AbortController().signal, async () => {
    requests += 1;
    return new Response("", { status: 422 });
  }), /Color analysis failed/);
  assert.equal(requests, 2);
  assert.deepEqual(await loadGifColorAnalysis("/analysis", analysis.itemId, new AbortController().signal, async () => Response.json(analysis)), analysis);
});

test("a response for another GIF cannot be applied to the selected GIF", async () => {
  await assert.rejects(loadGifColorAnalysis("/analysis", "different", new AbortController().signal, async () => Response.json(analysis)), /incomplete data/);
});

test("aborted requests cannot apply or cache a late analysis response", async () => {
  const controller = new AbortController();
  let requests = 0;
  await assert.rejects(loadGifColorAnalysis("/analysis", analysis.itemId, controller.signal, async () => {
    requests += 1;
    controller.abort();
    return Response.json(analysis);
  }), { name: "AbortError" });
  assert.equal(requests, 1);
});

test("a genuinely transparent GIF has valid source metadata even when no visible colors exist", () => {
  assert.equal(isGifColorAnalysis({ ...analysis, colors: [] }), true);
});
