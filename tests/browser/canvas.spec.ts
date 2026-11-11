import { chromium, firefox, expect, test } from "@playwright/test";
import puppeteer from "puppeteer-core";
import { existsSync } from "node:fs";
import path from "node:path";
import { analyzeGif, createEditedGifPreview } from "@/lib/gif-variant";
import { archiveItem, makeFixture } from "../fixtures";

type FrameInput = { data: string; width: number; height: number; pages: number };

function drawFrames({ data, width, height, pages }: FrameInput) {
  const binary = atob(data);
  const frameLength = width * height * 4;
  const source = Uint8ClampedArray.from(binary, (char) => char.charCodeAt(0));
  const canvas = document.querySelector("canvas")!;
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { alpha: true, desynchronized: false, colorSpace: "srgb" })!;
  context.globalCompositeOperation = "copy";
  const staging = document.createElement("canvas");
  staging.width = width;
  staging.height = height;
  const stagingContext = staging.getContext("2d", { colorSpace: "srgb" })!;
  const image = stagingContext.createImageData(width, height);
  let alphaErrors = 0;
  let maxColorError = 0;
  let totalColorError = 0;
  let channels = 0;
  // Include jumps and the loop boundary to expose stale pixels/disposal bugs.
  for (const frame of [0, Math.min(20, pages - 1), pages - 1, 0]) {
    image.data.set(source.subarray(frame * frameLength, (frame + 1) * frameLength));
    stagingContext.putImageData(image, 0, 0);
    context.drawImage(staging, 0, 0);
    const actual = context.getImageData(0, 0, width, height).data;
    for (let index = 0; index < frameLength; index += 4) {
      if (actual[index + 3] !== image.data[index + 3]) alphaErrors += 1;
      if (image.data[index + 3] < 64) continue;
      for (let channel = 0; channel < 3; channel += 1) {
        const error = Math.abs(actual[index + channel] - image.data[index + channel]);
        maxColorError = Math.max(maxColorError, error);
        totalColorError += error;
        channels += 1;
      }
    }
  }
  return { alphaErrors, maxColorError, meanColorError: totalColorError / Math.max(1, channels) };
}

async function createRenderer(browserName: string) {
  const nativeFirefox = process.env.FIREFOX_EXECUTABLE_PATH ?? (process.platform === "win32"
    ? path.join(process.env.ProgramFiles ?? "C:/Program Files", "Mozilla Firefox", "firefox.exe")
    : process.platform === "darwin" ? "/Applications/Firefox.app/Contents/MacOS/firefox" : "/usr/bin/firefox");
  if (browserName === "firefox") {
    const browser = await puppeteer.launch({ browser: "firefox", headless: true, executablePath: existsSync(nativeFirefox) ? nativeFirefox : firefox.executablePath() });
    const page = await browser.newPage();
    await page.setContent("<canvas id='preview'></canvas>");
    return { render: (input: FrameInput) => page.evaluate(drawFrames, input), close: () => browser.close(), version: await browser.version() };
  }
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.setContent("<canvas id='preview'></canvas>");
  return { render: (input: FrameInput) => page.evaluate(drawFrames, input), close: () => browser.close(), version: browser.version() };
}

// Isolated renderer tests: they do not automate the user's UI acceptance.
for (const fixture of ["synthetic", "light.gif"]) {
  test(fixture + ": browser canvas preserves recolored pixels, transparency and complete-frame replacement", async ({ browserName }) => {
    const realFile = path.resolve(process.env.GIF_REGRESSION_FILE ?? "public/gif-archive/light.gif");
    test.skip(fixture === "light.gif" && !existsSync(realFile), "local regression asset not present");
    const item = fixture === "synthetic" ? await makeFixture() : await archiveItem(realFile);
    const analysis = await analyzeGif(item);
    const source = analysis.colors.find((slot) => slot.isStroke);
    expect(source).toBeTruthy();
    const preview = await createEditedGifPreview(item, {
      colors: [{ source: source!.hex, target: "#ffc738" }], stroke: "regular",
    }, 150);
    const renderer = await createRenderer(browserName);
    try {
      console.log("Renderer: " + renderer.version);
      const result = await renderer.render({ data: preview.data, width: preview.width, height: preview.pageHeight, pages: preview.pages });
      expect(result.alphaErrors).toBe(0);
      // Premultiplied RGBA round trips can differ by up to two channel levels.
      expect(result.maxColorError).toBeLessThanOrEqual(3);
      expect(result.meanColorError).toBeLessThan(0.2);
    } finally {
      await renderer.close();
    }
  });
}
