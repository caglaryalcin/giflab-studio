import { findGifFileById } from "@/lib/gif-catalog";
import { createEditedGifPreview, createGifPreview, readGifPreviewSize } from "@/lib/gif-variant";
import type { GifEditorRequest } from "@/types";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const item = await findGifFileById(id);
  if (!item) return new Response("Not found", { status: 404 });
  try {
    const edit = await request.json() as GifEditorRequest;
    const preview = await createEditedGifPreview(item, edit, readGifPreviewSize(request));
    return Response.json(preview, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ error: "Edited preview unavailable" }, { status: 422 });
  }
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  const item = await findGifFileById(id);

  if (!item) {
    return new Response("Not found", { status: 404 });
  }

  let preview: Awaited<ReturnType<typeof createGifPreview>>;

  try {
    preview = await createGifPreview(item, readGifPreviewSize(request));
  } catch {
    return Response.json(
      { error: "Preview unavailable" },
      {
        status: 422,
        headers: {
          "Cache-Control": "no-store",
        },
      },
    );
  }

  return Response.json(preview, {
    headers: {
      "Cache-Control": "public, max-age=3600, stale-while-revalidate=86400",
    },
  });
}
