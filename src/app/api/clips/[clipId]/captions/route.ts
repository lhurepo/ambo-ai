import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db, ensureDbInitialized } from "@/lib/db";
import { clips, sermons } from "@/lib/db/schema";
import { ensureUserAiSettings, getCurrentUser } from "@/lib/auth";
import { buildClipSubtitleCues, clipToSrt, clipToVtt } from "@/lib/captions";
import { saveBufferToExportDir } from "@/lib/local-export";
import { isValidUuid, safeErrorResponse } from "@/lib/security";
import type { TranscriptSegment } from "@/lib/types";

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

    let segments: TranscriptSegment[] = [];
    try {
      segments = sermon.segmentsJson ? JSON.parse(sermon.segmentsJson) : [];
    } catch {}

    const cues = buildClipSubtitleCues(
      segments,
      clip.startMs,
      clip.endMs,
      clip.transcriptExcerpt || null
    );
    if (cues.length === 0) {
      return NextResponse.json(
        { error: "No spoken words in this clip range to export as captions." },
        { status: 404 }
      );
    }

    const { searchParams } = new URL(req.url);
    const format = searchParams.get("format") === "vtt" ? "vtt" : "srt";
    const content =
      format === "vtt"
        ? clipToVtt(segments, clip.startMs, clip.endMs, clip.transcriptExcerpt || null)
        : clipToSrt(segments, clip.startMs, clip.endMs, clip.transcriptExcerpt || null);

    const safeName =
      clip.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-|-$)/g, "") || "ambo-clip";
    const fileName = `${safeName}.${format}`;

    if (searchParams.get("saveToDisk") === "1") {
      const settings = ensureUserAiSettings(user.id);
      const targetDir = settings.mediaExportDir || settings.pdfExportDir;
      if (!targetDir) {
        return NextResponse.json(
          { error: "No download folder configured in Settings." },
          { status: 400 }
        );
      }
      const saved = saveBufferToExportDir(targetDir, fileName, Buffer.from(content, "utf8"));
      return NextResponse.json({ ok: true, ...saved });
    }

    return new NextResponse(content, {
      status: 200,
      headers: {
        "Content-Type": format === "vtt" ? "text/vtt; charset=utf-8" : "application/x-subrip; charset=utf-8",
        "Content-Disposition": `attachment; filename="${fileName}"`,
        "Cache-Control": "private, no-store",
      },
    });
  } catch (err) {
    return safeErrorResponse(err, "Could not export clip captions.");
  }
}
