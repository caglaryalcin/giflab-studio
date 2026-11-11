export type Rgb = {
  r: number;
  g: number;
  b: number;
};

export function colorDistance(a: Rgb, b: Rgb): number {
  return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
}

function readRgb(hex: string): Rgb {
  const value = Number.parseInt(hex.slice(1), 16);
  return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255 };
}

function clampChannel(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

// Share the same mapping between the browser preview and the exported GIF.
export function createColorReplacer(
  slots: readonly { hex: string }[],
  replacements: ReadonlyMap<string, Rgb>,
): (pixel: Rgb) => Rgb {
  const palette = slots.map(({ hex }) => {
    const source = readRgb(hex);
    return { source, target: replacements.get(hex.toLowerCase()) ?? source };
  });
  // Opaque white is excluded from the editable palette, but participates in
  // antialiased edges so recoloring cannot leak into the background.
  palette.push({ source: { r: 255, g: 255, b: 255 }, target: { r: 255, g: 255, b: 255 } });
  const cache = new Map<number, Rgb>();

  return (pixel) => {
    const key = (pixel.r << 16) | (pixel.g << 8) | pixel.b;
    const cached = cache.get(key);
    if (cached) return cached;

    let nearest = palette[0];
    let nearestDistance = Number.POSITIVE_INFINITY;
    for (const entry of palette) {
      const distance = colorDistance(pixel, entry.source);
      if (distance < nearestDistance) {
        nearest = entry;
        nearestDistance = distance;
      }
    }

    let delta = nearestDistance <= 118
      ? {
        r: nearest.target.r - nearest.source.r,
        g: nearest.target.g - nearest.source.g,
        b: nearest.target.b - nearest.source.b,
      }
      : { r: 0, g: 0, b: 0 };

    // Edge pixels are mixtures of two palette colors. Carry their coverage
    // through the replacement instead of assigning the whole pixel to one side.
    if (nearestDistance > 18) {
      let bestError = Math.min(9, nearestDistance);
      for (let a = 0; a < palette.length; a += 1) {
        for (let b = a + 1; b < palette.length; b += 1) {
          const first = palette[a];
          const second = palette[b];
          const dr = second.source.r - first.source.r;
          const dg = second.source.g - first.source.g;
          const db = second.source.b - first.source.b;
          const length = dr * dr + dg * dg + db * db;
          if (length === 0) continue;
          const amount = ((pixel.r - first.source.r) * dr + (pixel.g - first.source.g) * dg + (pixel.b - first.source.b) * db) / length;
          if (amount <= 0 || amount >= 1) continue;
          const error = colorDistance(pixel, {
            r: first.source.r + dr * amount,
            g: first.source.g + dg * amount,
            b: first.source.b + db * amount,
          });
          if (error >= bestError) continue;
          bestError = error;
          delta = {
            r: (first.target.r - first.source.r) * (1 - amount) + (second.target.r - second.source.r) * amount,
            g: (first.target.g - first.source.g) * (1 - amount) + (second.target.g - second.source.g) * amount,
            b: (first.target.b - first.source.b) * (1 - amount) + (second.target.b - second.source.b) * amount,
          };
        }
      }
    }

    const result = {
      r: clampChannel(pixel.r + delta.r),
      g: clampChannel(pixel.g + delta.g),
      b: clampChannel(pixel.b + delta.b),
    };
    if (cache.size < 65536) cache.set(key, result);
    return result;
  };
}
