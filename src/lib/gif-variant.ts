import { readFile } from "node:fs/promises";
import sharp from "sharp";
import type { ArchiveItem } from "@/lib/gif-catalog";
import { getGifCacheFile, writeCacheFile } from "@/lib/gif-cache";
import { colorDistance, createColorReplacer, type Rgb } from "@/lib/gif-color";
import { isGifColorAnalysis } from "@/lib/gif-analysis";
import { readGifStructure, recolorGifPalette, setGifTiming } from "@/lib/gif-palette";
import { findVariant, variantRecipes } from "@/lib/color-variants";
import type {
  GifColorAnalysis,
  GifColorReplacement,
  GifColorSlot,
  GifEditorRequest,
  GifExportSettings,
  GifPreviewFrameData,
  StrokeWeight,
} from "@/types";

// Archive files must remain replaceable/deletable while the studio is running.
sharp.cache({ files: 0 });

export type ExportVariantMode = "original" | "tint" | "hue";

type Hsl = {
  h: number;
  s: number;
  l: number;
};

type DecodedGif = {
  data: Buffer;
  delay?: number[];
  height: number;
  loop?: number;
  pageHeight: number;
  pages: number;
  width: number;
};

type ColorBucket = Rgb & {
  count: number;
};

type InternalColorSlot = GifColorSlot & {
  rgb: Rgb;
};

const analysisTargetPixels = readPositiveIntegerEnv("GIF_ANALYSIS_TARGET_PIXELS", 1400000, 250000);
const analysisCacheLimit = readPositiveIntegerEnv("GIF_ANALYSIS_CACHE_ITEMS", 48, 4);
const previewCacheLimit = readPositiveIntegerEnv("GIF_PREVIEW_CACHE_ITEMS", 12, 2);
const previewFrameLimit = readPositiveIntegerEnv("GIF_PREVIEW_MAX_FRAMES", 0, 0);

const analysisCache = new Map<string, Promise<GifColorAnalysis>>();
const previewCache = new Map<string, Promise<GifPreviewFrameData>>();
const editedPreviewCache = new Map<string, Promise<GifPreviewFrameData>>();

export function analyzeGif(item: ArchiveItem): Promise<GifColorAnalysis> {
  return rememberPromise(
    analysisCache,
    createItemCacheKey(item),
    analysisCacheLimit,
    async () => {
      const cached = await readJsonCache(getAnalysisCachePath(item), isGifColorAnalysis);
      if (cached) return cached;

      const analysis = await analyzeGifUncached(item);
      await writeJsonCache(getAnalysisCachePath(item), analysis);
      return analysis;
    },
  );
}

async function analyzeGifUncached(item: ArchiveItem): Promise<GifColorAnalysis> {
  const input = await readFile(item.absolutePath);
  const structure = readGifStructure(input);
  const sampleCount = Math.min(12, structure.frames.length);
  const samples: Buffer[] = [];
  const framePixels = structure.width * structure.height;
  const stride = Math.max(1, Math.ceil(framePixels * sampleCount / analysisTargetPixels));
  for (let sample = 0; sample < sampleCount; sample += 1) {
    const page = sampleCount === 1 ? 0 : Math.round(sample * (structure.frames.length - 1) / (sampleCount - 1));
    const data = await sharp(input, { page, pages: 1, limitInputPixels: false }).ensureAlpha().raw().toBuffer();
    const sampled = Buffer.alloc(Math.ceil(framePixels / stride) * 4);
    for (let pixel = 0, target = 0; pixel < framePixels; pixel += stride, target += 4) {
      data.copy(sampled, target, pixel * 4, pixel * 4 + 4);
    }
    samples.push(sampled);
  }
  const slots = extractColorSlots(Buffer.concat(samples));
  return createColorAnalysis(item, slots, {
    width: structure.width, height: structure.height, frames: structure.frames.length,
    duration: structure.frames.reduce((total, frame) => total + Math.max(20, frame.delay), 0),
    loop: structure.loop === null || structure.loop === 0 ? structure.loop : structure.loop + 1,
  });
}

function createColorAnalysis(
  item: ArchiveItem,
  slots: InternalColorSlot[],
  source: GifColorAnalysis["source"],
): GifColorAnalysis {
  return {
    itemId: item.id,
    colors: slots.map((slot) => ({
      id: slot.id,
      hex: slot.hex,
      count: slot.count,
      percentage: slot.percentage,
      luminance: slot.luminance,
      isStroke: slot.isStroke,
    })),
    stroke: "regular",
    source,
  };
}

export async function createEditedGif(
  item: ArchiveItem,
  request: GifEditorRequest,
): Promise<Buffer> {
  const input = await readFile(item.absolutePath);
  const analysis = await analyzeGif(item);
  const slots = analysis.colors.map((slot) => ({ ...slot, rgb: hexToRgb(slot.hex) }));
  const replacements = createReplacementMap(Array.isArray(request.colors) ? request.colors : []);
  const stroke = normalizeStroke(request.stroke);
  const exportSettings = normalizeExportSettings(request.export);
  const recolored = replacements.size === 0 ? input : recolorGifPalette(input, createColorReplacer(slots, replacements));

  if (stroke === "regular" && (!exportSettings || (exportSettings.size === 0 && exportSettings.backgroundMode !== "solid"))) {
    return exportSettings ? setGifTiming(recolored, exportSettings.delay, exportSettings.loop) : recolored;
  }

  const decoded = await decodeGifUncached(item, recolored);
  const strokeSlot = stroke !== "regular" ? slots.find((slot) => slot.isStroke) : undefined;
  const original = strokeSlot ? await decodeGifUncached(item, input) : null;
  const strokeMask = strokeSlot && original ? createStrokeMask(original.data, slots, strokeSlot) : null;

  if (strokeMask && strokeSlot) {
    applyStrokeWeight(decoded.data, strokeMask, decoded, stroke);
  }

  if (exportSettings) {
    applyExportBackground(decoded.data, exportSettings);
    const resized = await resizeDecodedGif(decoded, exportSettings);
    applyExportTiming(resized, exportSettings);
    return encodeGif(resized);
  }

  return encodeGif(decoded);
}

export function readGifPreviewSize(request: Request): number | undefined {
  const value = new URL(request.url).searchParams.get("size");
  if (!value) return undefined;
  const size = Number(value);
  return Number.isInteger(size) && size > 0 ? Math.max(16, Math.min(512, size)) : undefined;
}

export function createEditedGifPreview(item: ArchiveItem, request: GifEditorRequest, maxSize = 240): Promise<GifPreviewFrameData> {
  const key = `${createItemCacheKey(item)}:${maxSize}:${JSON.stringify({ colors: request.colors, stroke: request.stroke })}`;
  return rememberPromise(editedPreviewCache, key, 2, async () => {
    const input = await createEditedGif(item, { colors: request.colors, stroke: request.stroke });
    return createPreviewFromInput(item, input, maxSize);
  });
}

export async function createGifPreview(
  item: ArchiveItem,
  maxSize = 240,
): Promise<GifPreviewFrameData> {
  return rememberPromise(
    previewCache,
    `${createItemCacheKey(item)}:${maxSize}`,
    previewCacheLimit,
    async () => {
      const cachePath = getPreviewCachePath(item, maxSize);
      const cached = await readJsonCache(cachePath, isGifPreviewFrameData);
      if (cached) return cached;

      const preview = await createPreviewFromInput(item, item.absolutePath, maxSize);
      await writeJsonCache(cachePath, preview);
      return preview;
    },
  );
}

async function createPreviewFromInput(
  item: ArchiveItem,
  input: string | Buffer,
  maxSize: number,
): Promise<GifPreviewFrameData> {
  const bytes = typeof input === "string" ? await readFile(input) : input;
  const pipeline = sharp(bytes, {
    animated: true,
    limitInputPixels: false,
  });
  const metadata = await pipeline.metadata();
  const { data, info } = await pipeline
    .resize({
      fit: "inside",
      height: maxSize,
      width: maxSize,
      withoutEnlargement: true,
    })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const frameInfo = info as typeof info & {
    pageHeight?: number;
    pages?: number;
  };
  const pages = frameInfo.pages ?? metadata.pages ?? 1;
  const pageHeight = frameInfo.pageHeight ?? Math.max(1, Math.round(info.height / pages));
  const compacted = compactPreviewFrames(
    data,
    info.width,
    pageHeight,
    pages,
    normalizeDelay(metadata.delay, pages),
  );

  return {
    data: compacted.data.toString("base64"),
    delay: compacted.delay,
    itemId: item.id,
    pageHeight,
    pages: compacted.pages,
    width: info.width,
  };
}

export async function createGifPoster(item: ArchiveItem, maxSize = 146): Promise<Buffer> {
  const cachePath = getPosterCachePath(item, maxSize);
  const cached = await readBufferCache(cachePath);
  if (cached) return cached;

  const poster = await sharp(await readFile(item.absolutePath), {
    limitInputPixels: false,
  })
    .resize({
      fit: "inside",
      height: maxSize,
      width: maxSize,
      withoutEnlargement: true,
    })
    .ensureAlpha()
    .png({
      compressionLevel: 8,
      effort: 8,
    })
    .toBuffer();

  await writeBufferCache(cachePath, poster);
  return poster;
}

export async function createGifVariant(
  item: ArchiveItem,
  mode: ExportVariantMode,
  variantId: string,
): Promise<Buffer> {
  if (mode === "original") {
    return readFile(item.absolutePath);
  }

  const variant = findVariant(variantId);
  const analysis = await analyzeGif(item);
  const colors = analysis.colors.map((slot) => ({
    source: slot.hex,
    target: variant.hex,
  }));

  return createEditedGif(item, {
    colors,
    stroke: "regular",
  });
}

export function createEditorFileName(originalFileName: string, stroke: StrokeWeight): string {
  const base = originalFileName.replace(/\.gif$/i, "");
  return `${base}-edited-${stroke}.gif`;
}

async function decodeGifUncached(item: ArchiveItem, buffer?: Buffer): Promise<DecodedGif> {
  const input = sharp(buffer ?? await readFile(item.absolutePath), {
    animated: true,
    limitInputPixels: false,
  }).ensureAlpha();

  return input.metadata().then(async (metadata) => {
    const { data, info } = await input.raw().toBuffer({ resolveWithObject: true });
    const pages = metadata.pages ?? 1;
    const pageHeight = metadata.pageHeight ?? Math.max(1, Math.round(info.height / pages));

    return {
      data,
      delay: metadata.delay,
      height: info.height,
      loop: metadata.loop,
      pageHeight,
      pages,
      width: info.width,
    };
  });
}

function encodeGif(decoded: DecodedGif): Promise<Buffer> {
  return sharp(decoded.data, {
    animated: decoded.pages > 1,
    limitInputPixels: false,
    raw: {
      channels: 4,
      height: decoded.height,
      pageHeight: decoded.pageHeight,
      width: decoded.width,
    },
  })
    .gif({
      colours: 256,
      dither: 0,
      effort: 7,
      interFrameMaxError: 0,
      interPaletteMaxError: 0,
      delay: decoded.delay,
      loop: decoded.loop,
      reuse: false,
    })
    .toBuffer();
}

function normalizeDelay(delay: number[] | undefined, pages: number): number[] {
  return Array.from({ length: pages }, (_, index) => {
    const value = delay?.[index] ?? delay?.[0] ?? 80;
    return Math.max(20, value);
  });
}

function createItemCacheKey(item: ArchiveItem): string {
  return `${item.id}:${item.updatedAt}:${item.bytes}:${item.absolutePath}`;
}

function getAnalysisCachePath(item: ArchiveItem): string {
  return getGifCacheFile(
    "analysis",
    `analysis:v5:${analysisTargetPixels}:${createItemCacheKey(item)}`,
    "json",
  );
}

function getPosterCachePath(item: ArchiveItem, maxSize: number): string {
  return getGifCacheFile("posters", `poster:v1:${maxSize}:${createItemCacheKey(item)}`, "png");
}

function getPreviewCachePath(item: ArchiveItem, maxSize: number): string {
  return getGifCacheFile(
    "previews",
    `preview:v4:${maxSize}:${previewFrameLimit}:${createItemCacheKey(item)}`,
    "json",
  );
}

async function readBufferCache(filePath: string): Promise<Buffer | null> {
  try {
    return await readFile(filePath);
  } catch {
    return null;
  }
}

async function writeBufferCache(filePath: string, data: Buffer): Promise<void> {
  try {
    await writeCacheFile(filePath, data);
  } catch {
    // Processing should still succeed when the cache volume is unavailable.
  }
}

async function readJsonCache<T>(
  filePath: string,
  isValue: (value: unknown) => value is T,
): Promise<T | null> {
  try {
    const value = JSON.parse(await readFile(filePath, "utf8")) as unknown;
    return isValue(value) ? value : null;
  } catch {
    return null;
  }
}

async function writeJsonCache<T>(filePath: string, data: T): Promise<void> {
  try {
    await writeCacheFile(filePath, JSON.stringify(data));
  } catch {
    // Processing should still succeed when the cache volume is unavailable.
  }
}

function isGifPreviewFrameData(value: unknown): value is GifPreviewFrameData {
  const record = toRecord(value);

  return Boolean(
    record &&
      typeof record.data === "string" &&
      Array.isArray(record.delay) &&
      record.delay.every((delay) => typeof delay === "number" && Number.isFinite(delay)) &&
      typeof record.itemId === "string" &&
      typeof record.pageHeight === "number" &&
      Number.isFinite(record.pageHeight) &&
      typeof record.pages === "number" &&
      Number.isFinite(record.pages) &&
      typeof record.width === "number" &&
      Number.isFinite(record.width),
  );
}

function readPositiveIntegerEnv(name: string, fallback: number, min: number): number {
  const value = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(value) ? Math.max(min, value) : fallback;
}

function rememberPromise<T>(
  cache: Map<string, Promise<T>>,
  key: string,
  limit: number,
  factory: () => Promise<T>,
): Promise<T> {
  const cached = cache.get(key);

  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }

  const promise = factory().catch((error: unknown) => {
    if (cache.get(key) === promise) {
      cache.delete(key);
    }

    throw error;
  });

  cache.set(key, promise);
  trimPromiseCache(cache, limit);

  return promise;
}

function trimPromiseCache<T>(cache: Map<string, Promise<T>>, limit: number): void {
  while (cache.size > limit) {
    const oldest = cache.keys().next().value;
    if (!oldest) return;
    cache.delete(oldest);
  }
}

function compactPreviewFrames(
  data: Buffer,
  width: number,
  pageHeight: number,
  pages: number,
  delay: number[],
): { data: Buffer; delay: number[]; pages: number } {
  if (previewFrameLimit === 0 || pages <= previewFrameLimit) {
    return { data, delay, pages };
  }

  const frameStride = Math.ceil(pages / previewFrameLimit);
  const frameLength = width * pageHeight * 4;
  const nextPages = Math.ceil(pages / frameStride);
  const nextData = Buffer.alloc(frameLength * nextPages);
  const nextDelay: number[] = [];

  for (
    let sourceFrame = 0, targetFrame = 0;
    sourceFrame < pages;
    sourceFrame += frameStride, targetFrame += 1
  ) {
    const sourceStart = sourceFrame * frameLength;
    data.copy(nextData, targetFrame * frameLength, sourceStart, sourceStart + frameLength);

    let mergedDelay = 0;
    const frameEnd = Math.min(pages, sourceFrame + frameStride);

    for (let frame = sourceFrame; frame < frameEnd; frame += 1) {
      mergedDelay += delay[frame] ?? delay[0] ?? 80;
    }

    nextDelay.push(Math.max(20, mergedDelay));
  }

  return {
    data: nextData,
    delay: nextDelay,
    pages: nextPages,
  };
}

function normalizeExportSettings(settings: GifExportSettings | undefined): GifExportSettings | null {
  if (!settings) return null;

  const size = Number.isFinite(settings.size) ? Math.round(settings.size) : 0;
  const delay = Number.isFinite(settings.delay) ? Math.round(settings.delay) : 0;
  const backgroundColor = isHexColor(settings.backgroundColor) ? normalizeHex(settings.backgroundColor) : "#ffffff";

  return {
    backgroundColor,
    backgroundMode: settings.backgroundMode === "solid" || settings.backgroundMode === "transparent" ? settings.backgroundMode : "original",
    delay: delay <= 0 ? 0 : Math.max(120, Math.min(120000, delay)),
    loop: typeof settings.loop === "boolean" ? settings.loop : null,
    size: size <= 0 ? 0 : Math.max(64, Math.min(1600, size)),
  };
}

function applyExportBackground(data: Buffer, settings: GifExportSettings): void {
  if (settings.backgroundMode !== "solid") return;
  const background = hexToRgb(settings.backgroundColor);

  for (let index = 0; index < data.length; index += 4) {
    const alpha = data[index + 3];
    data[index] = Math.round((data[index] * alpha + background.r * (255 - alpha)) / 255);
    data[index + 1] = Math.round((data[index + 1] * alpha + background.g * (255 - alpha)) / 255);
    data[index + 2] = Math.round((data[index + 2] * alpha + background.b * (255 - alpha)) / 255);
    data[index + 3] = 255;
  }
}

async function resizeDecodedGif(
  decoded: DecodedGif,
  settings: GifExportSettings,
): Promise<DecodedGif> {
  if (settings.size === 0) return decoded;
  const background = hexToRgb(settings.backgroundColor);
  const { data, info } = await sharp(decoded.data, {
    animated: decoded.pages > 1,
    limitInputPixels: false,
    raw: {
      channels: 4,
      height: decoded.height,
      pageHeight: decoded.pageHeight,
      width: decoded.width,
    },
  })
    .resize({
      background: {
        alpha: settings.backgroundMode === "transparent" ? 0 : 1,
        b: background.b,
        g: background.g,
        r: background.r,
      },
      fit: "contain",
      height: settings.size,
      width: settings.size,
    })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const frameInfo = info as typeof info & {
    pageHeight?: number;
    pages?: number;
  };
  const pages = frameInfo.pages ?? decoded.pages;
  const pageHeight = frameInfo.pageHeight ?? Math.max(1, Math.round(info.height / pages));

  return {
    ...decoded,
    data,
    height: info.height,
    pageHeight,
    pages,
    width: info.width,
  };
}

function applyExportTiming(decoded: DecodedGif, settings: GifExportSettings): void {
  const sourceDelay = normalizeDelay(decoded.delay, decoded.pages);
  const sourceDuration = sourceDelay.reduce((total, delay) => total + delay, 0);
  const targetDuration = Math.max(120, settings.delay);
  const scale = sourceDuration > 0 ? targetDuration / sourceDuration : 1;

  if (settings.delay > 0) decoded.delay = sourceDelay.map((delay) => Math.max(20, Math.round(delay * scale / 10) * 10));
  if (settings.loop !== null) decoded.loop = settings.loop ? 0 : 1;
}

function isBackgroundPixel(pixel: Rgb): boolean {
  const hsl = rgbToHsl(pixel);
  const luminance = getLuminance(pixel.r, pixel.g, pixel.b);

  return luminance > 242 && hsl.s < 0.16;
}

export function createVariantFileName(
  originalFileName: string,
  mode: ExportVariantMode,
  variantId: string,
): string {
  const base = originalFileName.replace(/\.gif$/i, "");
  const suffix = mode === "original" ? "original" : `${mode}-${variantId}`;
  return `${base}-${suffix}.gif`;
}

export function isVariantMode(value: string | null): value is ExportVariantMode {
  return value === "original" || value === "tint" || value === "hue";
}

export function isVariantId(value: string | null): boolean {
  return variantRecipes.some((variant) => variant.id === value);
}

function extractColorSlots(data: Buffer, pixelStride = 1): InternalColorSlot[] {
  const buckets = new Map<string, ColorBucket>();
  const byteStride = Math.max(1, Math.round(pixelStride)) * 4;
  let paintedPixels = 0;

  for (let index = 0; index < data.length; index += byteStride) {
    const alpha = data[index + 3];
    if (alpha < 16) continue;

    const r = data[index];
    const g = data[index + 1];
    const b = data[index + 2];
    paintedPixels += 1;
    const key = rgbToHex({ r, g, b });
    const current = buckets.get(key);

    if (current) {
      current.count += 1;
    } else {
      buckets.set(key, { r, g, b, count: 1 });
    }
  }

  const merged = mergeBuckets([...buckets.values()])
    .filter((bucket) => bucket.count >= Math.max(2, paintedPixels * 0.002))
    .sort((a, b) => b.count - a.count);
  const stroke = merged.find((bucket) => isLikelyStrokeColor(bucket));
  const ordered = (stroke ? [stroke, ...merged.filter((bucket) => bucket !== stroke)] : merged).slice(0, 12);

  return ordered.map((bucket, index) => {
    const rgb = { r: bucket.r, g: bucket.g, b: bucket.b };
    const luminance = getLuminance(rgb.r, rgb.g, rgb.b);

    return {
      id: `color-${index + 1}`,
      hex: rgbToHex(rgb),
      count: bucket.count,
      percentage: paintedPixels === 0 ? 0 : bucket.count / paintedPixels,
      luminance,
      isStroke: index === 0 && isLikelyStrokeColor(bucket),
      rgb,
    };
  });
}

function mergeBuckets(buckets: ColorBucket[]): ColorBucket[] {
  const groups: ColorBucket[] = [];

  for (const bucket of buckets.sort((a, b) => b.count - a.count)) {
    const target = groups.find((group) => colorDistance(group, bucket) < 18);

    if (target) {
      // Keep the most frequent actual RGB value as the swatch. Averaging
      // creates a color which may not occur anywhere in the GIF.
      target.count += bucket.count;
    } else {
      groups.push({ ...bucket });
    }
  }

  return groups;
}

function isLikelyStrokeColor(color: Rgb): boolean {
  const hsl = rgbToHsl(color);
  const luminance = getLuminance(color.r, color.g, color.b);

  return luminance < 82 || isLikelyNeutralStroke(hsl, luminance);
}

function isLikelyNeutralStroke(hsl: Hsl, luminance: number): boolean {
  return hsl.s < 0.26 && luminance < 188;
}

function createStrokeMask(
  data: Buffer,
  slots: InternalColorSlot[],
  strokeSlot: InternalColorSlot,
): Uint8Array {
  const mask = new Uint8Array(data.length / 4);

  for (let index = 0, pixelIndex = 0; index < data.length; index += 4, pixelIndex += 1) {
    const alpha = data[index + 3];
    if (alpha < 8) continue;

    const pixel = {
      r: data[index],
      g: data[index + 1],
      b: data[index + 2],
    };
    const luminance = getLuminance(pixel.r, pixel.g, pixel.b);
    const slot = findNearestSlot(pixel, slots);
    const strokeDistance = colorDistance(pixel, strokeSlot.rgb);
    const isNearestStroke =
      slot?.slot.id === strokeSlot.id && slot.distance <= 74 && strokeDistance <= 92;
    const isCloseStrokeShade =
      strokeDistance <= 58 && luminance < 130;

    if (isNearestStroke || isCloseStrokeShade) {
      mask[pixelIndex] = 1;
    }
  }

  return mask;
}

function applyStrokeWeight(
  data: Buffer,
  strokeMask: Uint8Array,
  decoded: DecodedGif,
  stroke: StrokeWeight,
): void {
  if (stroke === "regular") return;

  for (let pixelIndex = 0; pixelIndex < strokeMask.length; pixelIndex += 1) {
    if (!strokeMask[pixelIndex]) continue;

    const dataIndex = pixelIndex * 4;
    const toned = toneStrokePixel(
      {
        r: data[dataIndex],
        g: data[dataIndex + 1],
        b: data[dataIndex + 2],
      },
      stroke,
    );

    data[dataIndex] = toned.r;
    data[dataIndex + 1] = toned.g;
    data[dataIndex + 2] = toned.b;
  }

  if (stroke === "bold") {
    expandBoldStroke(data, strokeMask, decoded);
  }
}

function toneStrokePixel(pixel: Rgb, stroke: StrokeWeight): Rgb {
  const hsl = rgbToHsl(pixel);
  const luminance = getLuminance(pixel.r, pixel.g, pixel.b);
  const isNeutralDark = hsl.s < 0.22 && luminance < 132;
  const isNeutralStroke = hsl.s < 0.3 && luminance < 210;

  if (stroke === "light") {
    if (isNeutralDark) {
      return mixRgb(pixel, { r: 120, g: 132, b: 160 }, 0.95);
    }

    return hslToRgb({
      h: hsl.h,
      s: clamp(hsl.s * 0.9, 0, 1),
      l: clamp(hsl.l + 0.25, 0.04, 0.96),
    });
  }

  if (isNeutralStroke) {
    return mixRgb(pixel, { r: 0, g: 0, b: 0 }, isNeutralDark ? 1 : 0.76);
  }

  return hslToRgb({
    h: hsl.h,
    s: clamp(hsl.s * 1.16, 0, 1),
    l: clamp(hsl.l - 0.28, 0.02, 0.94),
  });
}

function expandBoldStroke(
  data: Buffer,
  strokeMask: Uint8Array,
  decoded: DecodedGif,
): void {
  const source = Buffer.from(data);
  const { width, pageHeight, pages } = decoded;

  for (let page = 0; page < pages; page += 1) {
    const pageOffset = page * width * pageHeight;

    for (let y = 0; y < pageHeight; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const pixelIndex = pageOffset + y * width + x;
        if (!strokeMask[pixelIndex]) continue;

        const sourceIndex = pixelIndex * 4;
        const strokeColor = {
          r: source[sourceIndex],
          g: source[sourceIndex + 1],
          b: source[sourceIndex + 2],
        };

        for (let dy = -1; dy <= 1; dy += 1) {
          for (let dx = -1; dx <= 1; dx += 1) {
            if (dx === 0 && dy === 0) continue;

            const distance = Math.sqrt(dx * dx + dy * dy);
            if (distance > Math.SQRT2) {
              continue;
            }

            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || nx >= width || ny < 0 || ny >= pageHeight) continue;

            const targetPixelIndex = pageOffset + ny * width + nx;
            if (strokeMask[targetPixelIndex]) continue;

            const targetIndex = targetPixelIndex * 4;
            const targetAlpha = source[targetIndex + 3];
            const targetPixel = {
              r: source[targetIndex],
              g: source[targetIndex + 1],
              b: source[targetIndex + 2],
            };

            if (!canReceiveBoldStroke(targetPixel, targetAlpha)) continue;

            const amount = distance <= 1 ? 0.88 : 0.54;
            const blended = mixRgb(targetPixel, strokeColor, amount);
            data[targetIndex] = blended.r;
            data[targetIndex + 1] = blended.g;
            data[targetIndex + 2] = blended.b;
          }
        }
      }
    }
  }
}

function canReceiveBoldStroke(pixel: Rgb, alpha: number): boolean {
  if (alpha < 64) return false;
  if (isBackgroundPixel(pixel)) return true;

  return true;
}

function mixRgb(source: Rgb, target: Rgb, amount: number): Rgb {
  return {
    r: Math.round(source.r * (1 - amount) + target.r * amount),
    g: Math.round(source.g * (1 - amount) + target.g * amount),
    b: Math.round(source.b * (1 - amount) + target.b * amount),
  };
}

function createReplacementMap(colors: GifColorReplacement[]): Map<string, Rgb> {
  const map = new Map<string, Rgb>();

  for (const color of colors) {
    if (!isHexColor(color.source) || !isHexColor(color.target)) continue;
    map.set(normalizeHex(color.source), hexToRgb(color.target));
  }

  return map;
}

function normalizeStroke(stroke: StrokeWeight): StrokeWeight {
  return stroke === "light" || stroke === "bold" ? stroke : "regular";
}

function hexToRgb(hex: string): Rgb {
  const clean = hex.replace("#", "");
  const value = Number.parseInt(clean, 16);

  return {
    r: (value >> 16) & 255,
    g: (value >> 8) & 255,
    b: value & 255,
  };
}

function rgbToHex({ r, g, b }: Rgb): string {
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function toHex(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, "0");
}

function normalizeHex(value: string): string {
  return value.toLowerCase();
}

function isHexColor(value: string): boolean {
  return /^#[0-9a-f]{6}$/i.test(value);
}

function toRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function findNearestSlot(pixel: Rgb, slots: InternalColorSlot[]) {
  let nearest: { distance: number; slot: InternalColorSlot } | null = null;

  for (const slot of slots) {
    const distance = colorDistance(pixel, slot.rgb);
    if (!nearest || distance < nearest.distance) {
      nearest = { distance, slot };
    }
  }

  return nearest;
}

function getLuminance(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function rgbToHsl({ r, g, b }: Rgb): Hsl {
  const rp = r / 255;
  const gp = g / 255;
  const bp = b / 255;
  const max = Math.max(rp, gp, bp);
  const min = Math.min(rp, gp, bp);
  const delta = max - min;
  const l = (max + min) / 2;

  if (delta === 0) {
    return { h: 0, s: 0, l };
  }

  const s = delta / (1 - Math.abs(2 * l - 1));
  let hue = 0;

  if (max === rp) {
    hue = 60 * (((gp - bp) / delta) % 6);
  } else if (max === gp) {
    hue = 60 * ((bp - rp) / delta + 2);
  } else {
    hue = 60 * ((rp - gp) / delta + 4);
  }

  return { h: hue < 0 ? hue + 360 : hue, s, l };
}

function hslToRgb({ h, s, l }: Hsl): Rgb {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let rp = 0;
  let gp = 0;
  let bp = 0;

  if (h < 60) {
    rp = c;
    gp = x;
  } else if (h < 120) {
    rp = x;
    gp = c;
  } else if (h < 180) {
    gp = c;
    bp = x;
  } else if (h < 240) {
    gp = x;
    bp = c;
  } else if (h < 300) {
    rp = x;
    bp = c;
  } else {
    rp = c;
    bp = x;
  }

  return {
    r: Math.round((rp + m) * 255),
    g: Math.round((gp + m) * 255),
    b: Math.round((bp + m) * 255),
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
