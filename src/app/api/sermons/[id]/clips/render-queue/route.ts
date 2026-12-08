import { NextResponse } from "next/server";
import { and, asc, eq } from "drizzle-orm";
import { db, ensureDbInitialized } from "@/lib/db";
import { clips, sermons } from "@/lib/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { enqueueClipRender } from "@/lib/jobs/pipeline";
import { isValidUuid, safeErrorResponse } from "@/lib/security";

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    ensureDbInitialized();

    const { id } = await context.params;
    if (!isValidUuid(id)) {
      return NextResponse.json({ error: "Invalid sermon id" }, { status: 400 });
    }

    const sermon = db
      .select()
      .from(sermons)
      .where(and(eq(sermons.id, id), eq(sermons.userId, user.id)))
      .get();
    if (!sermon) return NextResponse.json({ error: "Sermon not found" }, { status: 404 });

    const body = await req.json().catch(() => ({}));
    const onlyOutdated = Boolean(body?.onlyOutdated);
    const requestedIds: string[] = Array.isArray(body?.clipIds)
      ? body.clipIds.filter((c: unknown): c is string => typeof c === "string" && isValidUuid(c))
      : [];

    const allClips = db
      .select()
      .from(clips)
      .where(eq(clips.sermonId, id))
      .orderBy(asc(clips.startMs))
      .all();

    let targets = allClips;
    if (requestedIds.length > 0) {
      const wanted = new Set(requestedIds);
      targets = allClips.filter((c) => wanted.has(c.id));
    } else if (onlyOutdated) {
      targets = allClips.filter(
        (c) => (c.renderStatus === "pending" && Boolean(c.renderedPath)) || c.renderStatus === "error"
      );
    }

    const queuedIds: string[] = [];
    for (const c of targets) {
      const res = enqueueClipRender(c.id);
      if (res.queued || res.renderStatus === "queued" || res.renderStatus === "rendering") {
        queuedIds.push(c.id);
      }
    }

    return NextResponse.json({ ok: true, queuedIds }, { status: 202 });
  } catch (err) {
    return safeErrorResponse(err, "Could not queue background clip renders.");
  }
}
