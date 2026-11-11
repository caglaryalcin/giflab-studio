import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/gifs/route";
import { startGifIndexJob } from "@/lib/gif-index-status";
import type { GifCatalogResponse } from "@/types";

const testRoot = path.resolve(".local/tests");
const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
let archiveRoot: string;

beforeEach(async () => {
  archiveRoot = path.join(testRoot, `catalog-${randomUUID()}`);
  await mkdir(archiveRoot, { recursive: true });
  process.env.GIF_ARCHIVE_DIR = archiveRoot;
  process.env.GIF_CACHE_DIR = path.join(testRoot, "catalog-cache");
  process.env.GIF_POSTER_PREWARM = "0";
});

async function catalog(refresh = false) {
  const response = await GET(new NextRequest(`http://localhost/api/gifs${refresh ? "?refresh=1" : ""}`));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  return await response.json() as GifCatalogResponse;
}

test("one refresh returns newly added GIFs after indexing instead of the stale cached catalog", async () => {
  assert.equal((await catalog()).total, 0);
  await writeFile(path.join(archiveRoot, "new.gif"), gif);
  const refreshed = await catalog(true);
  assert.equal(refreshed.total, 1);
  assert.equal(refreshed.items[0].fileName, "new.gif");
  assert.equal((await catalog()).total, 1, "a second refresh must not be necessary");
});

test("a single refresh also removes deleted GIFs from the catalog", async () => {
  const file = path.join(archiveRoot, "removed.gif");
  await writeFile(file, gif);
  assert.equal((await catalog()).total, 1);
  await unlink(file);
  assert.equal((await catalog(true)).total, 0);
});

test("overlapping refresh requests both wait for the shared scan and receive current results", async () => {
  await catalog();
  await mkdir(path.join(archiveRoot, "nested"));
  await writeFile(path.join(archiveRoot, "first.gif"), gif);
  await writeFile(path.join(archiveRoot, "nested/second.gif"), gif);
  const responses = await Promise.all([catalog(true), catalog(true)]);
  for (const response of responses) {
    assert.equal(response.total, 2);
    assert.deepEqual(response.items.map((item) => item.fileName).sort(), ["first.gif", "second.gif"]);
  }
});

test("a failed scan returns an error instead of a successful stale catalog", async () => {
  await catalog();
  const job = startGifIndexJob(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    throw new Error("Regression scan failure");
  });
  const response = await GET(new NextRequest("http://localhost/api/gifs?refresh=1"));
  await job.promise;
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "Regression scan failure" });
});
