import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db, ensureDbInitialized } from "@/lib/db";
import { clips, sermons } from "@/lib/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { enqueueClipRender, renderClipMp4 } from "@/lib/jobs/pipeline";
import { classifyRenderError } from "@/lib/render-errors";
import { isValidUuid } from "@/lib/security";

export async function POST(
  req: Request,
  context: { params: Promise<{ clipId: string }> }
) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    ensureDbInitialized();

    const { clipId } = await context.params;
    if (!isValidUuid(clipId)) {
      return NextResponse.json({ error: "Invalid clip id" }, { status: 400 });
    }
    const clip = db.select().from(clips).where(eq(clips.id, clipId)).get();
    if (!clip) return NextResponse.json({ error: "Clip not found" }, { status: 404 });

    const sermon = db
      .select()
      .from(sermons)
      .where(and(eq(sermons.id, clip.sermonId), eq(sermons.userId, user.id)))
      .get();
    if (!sermon) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    const { searchParams } = new URL(req.url);
    const body = await req.json().catch(() => ({}));
    const background = searchParams.get("background") === "1" || Boolean(body?.background);

    if (background) {
      const queued = enqueueClipRender(clipId);
      return NextResponse.json({ ok: true, ...queued }, { status: 202 });
    }

    const outPath = await renderClipMp4(clipId);
    return NextResponse.json({ ok: true, renderStatus: "completed", renderedPath: outPath });
  } catch (err) {
    console.error("[Clip Render Error]", err);
    const classified = classifyRenderError(err);
    const status =
      classified.code === "MEDIA_OFFLINE"
        ? 404
        : classified.code === "MEDIA_ACCESS_DENIED"
          ? 403
          : 500;
    return NextResponse.json(
      { error: classified.message, code: classified.code, detail: classified.detail },
      { status }
    );
  }
}
