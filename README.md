# GifLab Studio

Local GIF archive studio for browsing, collecting, editing, and exporting GIF variants.

## What It Does

- Scans GIF files from `public/gif-archive`
- Keeps a catalog index and generated previews in `data/cache`
- Shows indexing progress on `/status`
- Detects editable colors and previews recolors quickly
- Changes GIF color tables directly for color-only exports, preserving compressed frames, transparency, source dimensions, disposal, delays, and looping
- Supports light, regular, and bold stroke presets
- Exports edited GIFs with size, delay, loop, and background options
- Includes light and dark interface themes

## Commands

```bash
npm run dev
npm run typecheck
npm run lint
npm run build
npm test
npm run test:browser
```

## Add GIFs

Put GIF files in:

```text
public/gif-archive
```

Then refresh the archive from the app.

## Color editing and quality

The editor changes the original GIF palette before generating a resized preview. Preview and export use the same processing path. The default export keeps the original resolution, background, frame timing, and loop settings. Color-only exports do not re-encode image data. Explicit stroke, background compositing, or size changes require re-encoding to GIF's 256-color format.

## Tests

`npm test` covers palette replacements, antialiasing, local color tables, transparency, frame preservation, timing, background compositing, and preview/export pixel equivalence. If `public/gif-archive/light.gif` exists, it also runs the real-file regression. Set `GIF_REGRESSION_FILE` to test another local asset.

Install the browser test engines with `npx playwright install chromium firefox`, then run `npm run test:browser`. These isolated canvas tests compare rendered pixels in Chromium and Firefox. Firefox uses WebDriver BiDi with a fresh temporary profile; it prefers an installed Firefox, or accepts `FIREFOX_EXECUTABLE_PATH`, and otherwise uses the downloaded Firefox binary. Tests do not use your personal browser profile. Generated comparisons and sample exports are saved under `.local/tests`.

With the app running and a GIF in the archive, `npm run test:api` checks the actual catalog, palette analysis, thumbnail, edited preview, downloaded GIF, no-op export, and missing-file response. It verifies the downloaded GIF and preview match pixel-for-pixel. Set `GIF_TEST_BASE_URL` to test a different port or a production server.

Set `GIF_TEST_FILE` to target a specific archived GIF in the API test. The unit suite also covers exporting and re-importing a recolored GIF, recovery from failed or stale analysis responses, and opaque white artwork.

## Docker

Build the image:

```powershell
docker build -t giflab-studio .
```

Run it with your local GIF archive mounted into the container:

```powershell
docker run --rm -p 3000:3000 -v "${PWD}\public\gif-archive:/app/public/gif-archive:ro" giflab-studio
```

For larger archives, mount a writable cache volume too:

```powershell
docker run --rm -p 3000:3000 `
  -v "${PWD}\public\gif-archive:/app/public/gif-archive:ro" `
  -v "${PWD}\data\cache:/app/data/cache" `
  giflab-studio
```

The container reads GIFs from `/app/public/gif-archive`, mapped from your local `public\gif-archive` folder. It stores the catalog manifest, poster cache, color analysis, and preview data in `/app/data/cache`.

## Poster Cache

GIF posters are generated on demand by default. To pre-generate posters during a manual re-index, set:

```text
GIF_POSTER_PREWARM=1
```

For large archives this uses extra CPU, memory, and cache storage. Keep `GIF_POSTER_WARM_BATCH_SIZE` low on small containers; the default is `1`.
