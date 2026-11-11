import type { Rgb } from "@/lib/gif-color";

export interface GifStructure {
  width: number;
  height: number;
  tables: { offset: number; length: number }[];
  frames: { offset: number; delayOffset: number | null; delay: number }[];
  loopOffset: number | null;
  loop: number | null;
  loopBlock: { offset: number; length: number } | null;
  headerEnd: number;
}

// Walk GIF blocks without decompressing or changing any LZW image data.
export function readGifStructure(input: Buffer): GifStructure {
  let position = 13;
  function requireBytes(offset: number, length: number) {
    if (offset < 0 || offset + length > input.length) throw new Error("Truncated GIF");
  }
  requireBytes(0, 13);
  if (!["GIF87a", "GIF89a"].includes(input.toString("ascii", 0, 6))) throw new Error("Invalid GIF header");
  const result: GifStructure = {
    width: input.readUInt16LE(6), height: input.readUInt16LE(8), tables: [], frames: [],
    loopOffset: null, loop: null, loopBlock: null, headerEnd: 13,
  };
  function readTable(packed: number) {
    if (!(packed & 0x80)) return;
    const length = 3 * (1 << ((packed & 7) + 1));
    requireBytes(position, length);
    result.tables.push({ offset: position, length });
    position += length;
  }
  function skipBlocks() {
    while (true) {
      requireBytes(position, 1);
      const length = input[position++];
      requireBytes(position, length);
      position += length;
      if (length === 0) break;
    }
  }
  readTable(input[10]);
  result.headerEnd = position;
  let delayOffset: number | null = null;
  while (position < input.length) {
    const offset = position;
    const marker = input[position++];
    if (marker === 0x3b) return result;
    if (marker === 0x21) {
      requireBytes(position, 1);
      const label = input[position++];
      if (label === 0xf9) {
        requireBytes(position, 6);
        if (input[position] !== 4 || input[position + 5] !== 0) throw new Error("Invalid GIF graphic control block");
        delayOffset = position + 2;
      } else if (label === 0xff) {
        requireBytes(position, 12);
        const application = input.toString("ascii", position + 1, position + 12);
        if (input[position] === 11 && ["NETSCAPE2.0", "ANIMEXTS1.0"].includes(application)) {
          requireBytes(position + 12, 5);
          if (input[position + 12] === 3 && input[position + 13] === 1) {
            result.loopOffset = position + 14;
            result.loop = input.readUInt16LE(result.loopOffset);
          }
        }
      }
      skipBlocks();
      if (result.loopOffset !== null && result.loopOffset >= offset && result.loopOffset < position) {
        result.loopBlock = { offset, length: position - offset };
      }
    } else if (marker === 0x2c) {
      requireBytes(position, 9);
      const packed = input[position + 8];
      position += 9;
      readTable(packed);
      requireBytes(position, 1);
      position += 1; // LZW minimum code size.
      skipBlocks();
      result.frames.push({ offset, delayOffset, delay: delayOffset === null ? 0 : input.readUInt16LE(delayOffset) * 10 });
      delayOffset = null;
    } else {
      throw new Error("Invalid GIF block");
    }
  }
  throw new Error("Missing GIF trailer");
}

export function recolorGifPalette(input: Buffer, replace: (pixel: Rgb) => Rgb): Buffer {
  const result = Buffer.from(input);
  for (const table of readGifStructure(input).tables) {
    for (let index = table.offset; index < table.offset + table.length; index += 3) {
      const color = replace({ r: input[index], g: input[index + 1], b: input[index + 2] });
      result[index] = color.r;
      result[index + 1] = color.g;
      result[index + 2] = color.b;
    }
  }
  return result;
}

export function setGifTiming(input: Buffer, duration: number, loop: boolean | null): Buffer {
  const structure = readGifStructure(input);
  const output = Buffer.from(input);
  if (duration > 0 || loop !== null) output.write("GIF89a", 0, "ascii");
  const originalDuration = structure.frames.reduce((sum, frame) => sum + Math.max(20, frame.delay), 0);
  const insertions: { offset: number; data: Buffer; remove?: number }[] = [];
  if (duration > 0) {
    for (const frame of structure.frames) {
      const delay = Math.max(2, Math.round(Math.max(20, frame.delay) * duration / originalDuration / 10));
      if (frame.delayOffset !== null) output.writeUInt16LE(Math.min(65535, delay), frame.delayOffset);
      else {
        const block = Buffer.from([0x21, 0xf9, 4, 0, 0, 0, 0, 0]);
        block.writeUInt16LE(Math.min(65535, delay), 4);
        insertions.push({ offset: frame.offset, data: block });
      }
    }
  }
  if (loop !== null) {
    if (!loop && structure.loopBlock) insertions.push({ offset: structure.loopBlock.offset, remove: structure.loopBlock.length, data: Buffer.alloc(0) });
    else if (structure.loopOffset !== null) output.writeUInt16LE(0, structure.loopOffset);
    else if (loop) {
      insertions.push({ offset: structure.headerEnd, data: Buffer.from([0x21, 0xff, 11, ...Buffer.from("NETSCAPE2.0"), 3, 1, 0, 0, 0]) });
    }
  }
  const chunks: Buffer[] = [];
  let cursor = 0;
  for (const insertion of insertions.sort((a, b) => a.offset - b.offset)) {
    chunks.push(output.subarray(cursor, insertion.offset), insertion.data);
    cursor = insertion.offset + (insertion.remove ?? 0);
  }
  chunks.push(output.subarray(cursor));
  return Buffer.concat(chunks);
}
