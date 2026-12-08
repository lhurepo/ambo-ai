import { NextResponse } from "next/server";
import crypto from "crypto";
import { and, eq } from "drizzle-orm";
import { db, ensureDbInitialized } from "@/lib/db";
import { clips, sermons } from "@/lib/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { ensureClipMetadata } from "@/lib/ai/clip-scoring";
import { isValidUuid, safeErrorResponse } from "@/lib/security";
import {
  DEFAULT_CAPTION_SETTINGS,
  type AspectRatio,
  type AudioSignalsData,
  type CaptionSettings,
} from "@/lib/types";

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
    const existingClips = db
      .select({ title: clips.title })
      .from(clips)
      .where(eq(clips.sermonId, sermon.id))
      .all();
    const existingTitles = new Set(existingClips.map((c) => c.title.toLowerCase()));

    let nextTitle = typeof body.title === "string" ? body.title.trim() : "";
    if (!nextTitle) {
      const baseTitle = `${clip.title} (Copy)`;
      nextTitle = baseTitle;
      let suffix = 2;
      while (existingTitles.has(nextTitle.toLowerCase())) {
        nextTitle = `${clip.title} (Copy ${suffix})`;
        suffix += 1;
      }
    }

    let captionSettings: CaptionSettings = { ...DEFAULT_CAPTION_SETTINGS };
    try {
      captionSettings = {
        ...DEFAULT_CAPTION_SETTINGS,
        ...JSON.parse(clip.captionSettingsJson || "{}"),
      };
    } catch {}

    const validAspects: AspectRatio[] = ["9:16", "1:1", "16:9"];
    if (validAspects.includes(body.aspectRatio as AspectRatio)) {
      captionSettings.aspectRatio = body.aspectRatio as AspectRatio;
    }

    let audioSignals: AudioSignalsData | null = null;
    if (sermon.audioSignalsJson) {
      try {
        audioSignals = JSON.parse(sermon.audioSignalsJson) as AudioSignalsData;
      } catch {}
    }

    const metadata = ensureClipMetadata(
      clip.metadataJson,
      {
        startMs: clip.startMs,
        endMs: clip.endMs,
        title: nextTitle,
        category: clip.category,
        transcriptExcerpt: clip.transcriptExcerpt,
      },
      sermon.durationSec || 0,
      audioSignals
    );

    const now = Date.now();
    const row = {
      id: crypto.randomUUID(),
      sermonId: sermon.id,
      title: nextTitle,
      category: clip.category,
      startMs: clip.startMs,
      endMs: clip.endMs,
      transcriptExcerpt: clip.transcriptExcerpt,
      captionSettingsJson: JSON.stringify(captionSettings),
      metadataJson: JSON.stringify(metadata),
      renderStatus: "pending",
      renderedPath: null,
      renderError: null,
      createdAt: now,
      updatedAt: now,
    };

    db.insert(clips).values(row).run();
    return NextResponse.json({
      ok: true,
      clip: {
        ...row,
        captionSettings,
        metadata,
      },
    });
  } catch (err) {
    return safeErrorResponse(err, "Could not duplicate clip.");
  }
}
