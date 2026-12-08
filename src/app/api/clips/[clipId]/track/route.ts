import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { and, eq } from "drizzle-orm";
import { db, ensureDbInitialized } from "@/lib/db";
import { clips, sermons } from "@/lib/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { detectFrameFaces, trackClipSpeaker } from "@/lib/jobs/pipeline";
import { getRendersDir } from "@/lib/paths";
import { classifyRenderError } from "@/lib/render-errors";
import { assertSafeDataPath, isValidUuid } from "@/lib/security";
import type { ClipFocusPoint, ClipTrackData, ClipTrackingMode, ClipZoomLevel } from "@/lib/types";

export async function GET(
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
    const detectAt = searchParams.get("detectAt");
    if (detectAt !== null) {
      const sec = Number(detectAt);
      const atMs = Number.isFinite(sec) ? Math.max(0, Math.round(sec * 1000)) : clip.startMs;
      const result = await detectFrameFaces(sermon.id, atMs);
      return NextResponse.json({ ok: true, ...result });
    }

    const trackPath = assertSafeDataPath(path.join(getRendersDir(sermon.id), `${clipId}.track.json`));
    let clipTrack: ClipTrackData | null = null;
    if (fs.existsSync(trackPath)) {
      try {
        clipTrack = JSON.parse(fs.readFileSync(trackPath, "utf8")) as ClipTrackData;
      } catch {}
    }
    return NextResponse.json({ ok: true, clipTrack });
  } catch (err) {
    const classified = classifyRenderError(err);
    return NextResponse.json(
      { error: classified.message, code: classified.code, detail: classified.detail },
      { status: classified.code === "MEDIA_OFFLINE" ? 404 : 500 }
    );
  }
}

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

    const body = await req.json().catch(() => ({}));
    const validModes: ClipTrackingMode[] = ["auto", "target", "fixed"];
    const validZooms: ClipZoomLevel[] = ["auto", "closer", "off"];

    const trackingMode = validModes.includes(body?.trackingMode)
      ? (body.trackingMode as ClipTrackingMode)
      : undefined;
    const zoomLevel = validZooms.includes(body?.zoomLevel)
      ? (body.zoomLevel as ClipZoomLevel)
      : undefined;

    let focusPoint: ClipFocusPoint | null | undefined = undefined;
    if (body && "focusPoint" in body) {
      if (body.focusPoint === null) {
        focusPoint = null;
      } else if (
        body.focusPoint &&
        typeof body.focusPoint.x === "number" &&
        typeof body.focusPoint.y === "number"
      ) {
        focusPoint = {
          x: Math.max(0.02, Math.min(0.98, body.focusPoint.x)),
          y: Math.max(0.02, Math.min(0.98, body.focusPoint.y)),
          tSec:
            typeof body.focusPoint.tSec === "number" && Number.isFinite(body.focusPoint.tSec)
              ? Math.max(0, body.focusPoint.tSec)
              : clip.startMs / 1000,
        };
      }
    }

    const clipTrack = await trackClipSpeaker(clipId, {
      trackingMode,
      zoomLevel,
      focusPoint,
    });
    return NextResponse.json({ ok: true, clipTrack });
  } catch (err) {
    const classified = classifyRenderError(err);
    return NextResponse.json(
      { error: classified.message, code: classified.code, detail: classified.detail },
      { status: classified.code === "MEDIA_OFFLINE" ? 404 : 500 }
    );
  }
}
