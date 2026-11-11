import { mkdir, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import sharp from "sharp";
import type { ArchiveItem } from "@/lib/gif-catalog";

export const testRoot = path.resolve(".local", "tests");
process.env.GIF_CACHE_DIR = path.join(testRoot, "cache");

export async function archiveItem(file: string): Promise<ArchiveItem> {
  const absolutePath = path.resolve(file);
  const stats = await stat(absolutePath);
  return {
    id: path.basename(file), title: path.basename(file), fileName: path.basename(file),
    absolutePath, relativePath: path.basename(file), src: "", category: "Test",
    bytes: stats.size, updatedAt: stats.mtime.toISOString(), origin: "archive",
  };
}

export async function makeFixture(): Promise<ArchiveItem> {
  await mkdir(testRoot, { recursive: true });
  const frames: Buffer[] = [];
  for (let page = 0; page < 6; page += 1) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="64">
      <g transform="translate(${page},0) rotate(8 48 32)">
        <rect x="12" y="10" width="65" height="44" rx="9" fill="#ebe6ef" stroke="#111330" stroke-width="3"/>
        <path d="M20 20L40 20M20 28L45 28" fill="none" stroke="#111330" stroke-width="3"/>
        <rect x="48" y="16" width="11" height="14" fill="#ffc738"/>
        <rect x="61" y="16" width="11" height="14" fill="#f24c00"/>
        <rect x="20" y="36" width="12" height="10" fill="#ffffff"/>
      </g></svg>`;
    frames.push(await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer());
  }
  const output = await sharp(Buffer.concat(frames), {
    animated: true, raw: { channels: 4, width: 96, height: 64 * 6, pageHeight: 64 },
  }).gif({ colours: 256, dither: 0, effort: 1, delay: [20, 30, 40, 50, 60, 70], loop: 3, keepDuplicateFrames: true }).toBuffer();
  const file = path.join(testRoot, `animated-${randomUUID()}.gif`);
  await writeFile(file, output);
  return archiveItem(file);
}
