import type { GifColorAnalysis } from "@/types";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isGifColorAnalysis(value: unknown): value is GifColorAnalysis {
  if (!isRecord(value) || typeof value.itemId !== "string" || value.stroke !== "regular" || !isRecord(value.source)) return false;
  const source = value.source;
  if (![source.width, source.height, source.frames, source.duration].every((entry) => typeof entry === "number" && Number.isFinite(entry) && entry > 0)) return false;
  if (source.loop !== null && !(typeof source.loop === "number" && Number.isInteger(source.loop) && source.loop >= 0)) return false;
  return Array.isArray(value.colors) && value.colors.every((slot: unknown) =>
    isRecord(slot) && typeof slot.id === "string" &&
    typeof slot.hex === "string" && /^#[0-9a-f]{6}$/i.test(slot.hex) &&
    typeof slot.count === "number" && Number.isFinite(slot.count) &&
    typeof slot.percentage === "number" && Number.isFinite(slot.percentage) &&
    typeof slot.luminance === "number" && Number.isFinite(slot.luminance) &&
    typeof slot.isStroke === "boolean",
  );
}

export async function loadGifColorAnalysis(
  url: string,
  itemId: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<GifColorAnalysis> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await request(url, { cache: "no-store", signal });
      if (!response.ok) throw new Error(`Color analysis failed (${response.status}). Retry after the GIF has finished copying.`);
      const data: unknown = await response.json();
      signal.throwIfAborted();
      if (!isGifColorAnalysis(data) || data.itemId !== itemId) {
        throw new Error("Color analysis returned incomplete data. Please retry.");
      }
      return data;
    } catch (error) {
      signal.throwIfAborted();
      if (attempt === 1) throw error;
    }
  }
  throw new Error("Color analysis unavailable");
}
