import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { and, asc, eq } from "drizzle-orm";
import { db, ensureDbInitialized } from "@/lib/db";
import { chatMessages, clips, sermonAssets, sermons } from "@/lib/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { ensureClipMetadata } from "@/lib/ai/clip-scoring";
import { startSermonPipeline } from "@/lib/jobs/pipeline";
import { formatHomeDisplayPath } from "@/lib/local-export";
import { getRendersDir, getUploadsDir, isDesktopMode, resolveStoredDataFilePath } from "@/lib/paths";
import {
  assertSafeDataPath,
  assertSafeMediaReadPath,
  isLocalLoopbackRequest,
  isValidUuid,
} from "@/lib/security";
import type { AudioSignalsData } from "@/lib/types";

export async function GET(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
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

  const assetsRows = db
    .select()
    .from(sermonAssets)
    .where(eq(sermonAssets.sermonId, id))
    .all();

  const assets: Record<string, string> = {};
  for (const row of assetsRows) {
    assets[row.assetType] = row.content;
  }

  let audioSignals: AudioSignalsData | null = null;
  try {
    audioSignals = sermon.audioSignalsJson
      ? (JSON.parse(sermon.audioSignalsJson) as AudioSignalsData)
      : null;
  } catch {}

  const clipRows = db
    .select()
    .from(clips)
    .where(eq(clips.sermonId, id))
    .orderBy(asc(clips.startMs))
    .all()
    .map((c) => {
      const resolvedClip = resolveStoredDataFilePath(c.renderedPath);
      let clipTrack = null;
      try {
        const trackPath = path.join(getRendersDir(id), `${c.id}.track.json`);
        if (fs.existsSync(trackPath)) {
          const parsedTrack = JSON.parse(fs.readFileSync(trackPath, "utf8"));
          if (
            Math.abs(Number(parsedTrack?.startMs ?? -1) - c.startMs) <= 100 &&
            Math.abs(Number(parsedTrack?.endMs ?? -1) - c.endMs) <= 100 &&
            Array.isArray(parsedTrack?.points) &&
            parsedTrack.points.length > 0
          ) {
            clipTrack = parsedTrack;
          }
        }
      } catch {}
      return {
        ...c,
        clipTrack,
        renderedPath:
          resolvedClip && fs.existsSync(resolvedClip) ? resolvedClip : c.renderedPath,
        captionSettings: (() => {
          try {
            return JSON.parse(c.captionSettingsJson);
          } catch {
            return {};
          }
        })(),
        metadata: ensureClipMetadata(
          c.metadataJson,
          {
            startMs: c.startMs,
            endMs: c.endMs,
            title: c.title,
            category: c.category,
            transcriptExcerpt: c.transcriptExcerpt,
          },
          sermon.durationSec || 0,
          audioSignals
        ),
      };
    });

  const chats = db
    .select()
    .from(chatMessages)
    .where(eq(chatMessages.sermonId, id))
    .orderBy(asc(chatMessages.createdAt))
    .all();

  let segments = [];
  try {
    segments = sermon.segmentsJson ? JSON.parse(sermon.segmentsJson) : [];
  } catch {}

  let faceTrack = null;
  try {
    faceTrack = sermon.faceTrackJson ? JSON.parse(sermon.faceTrackJson) : null;
  } catch {}

  let tags: string[] = [];
  try {
    const parsed = sermon.tagsJson ? JSON.parse(sermon.tagsJson) : [];
    if (Array.isArray(parsed)) {
      tags = parsed.filter((t): t is string => typeof t === "string" && t.trim().length > 0);
    }
  } catch {}

  let pdfState = {};
  try {
    pdfState = sermon.pdfStateJson ? JSON.parse(sermon.pdfStateJson) : {};
  } catch {}

  let workspaceState = {};
  try {
    workspaceState = sermon.workspaceStateJson ? JSON.parse(sermon.workspaceStateJson) : {};
  } catch {}

  const resolvedMedia = resolveStoredDataFilePath(sermon.mediaPath);
  const resolvedManuscript = resolveStoredDataFilePath(sermon.manuscriptPath);
  const hasMedia = Boolean(resolvedMedia && fs.existsSync(resolvedMedia));
  const mediaMissingExternal = Boolean(
    sermon.mediaPath && sermon.mediaStorageMode === "linked" && !hasMedia
  );

  return NextResponse.json({
    sermon: {
      id: sermon.id,
      title: sermon.title,
      speaker: sermon.speaker,
      topic: sermon.topic,
      seriesName: sermon.seriesName || "",
      tags,
      youtubeUrl: sermon.youtubeUrl || null,
      sourceType: sermon.sourceType,
      status: sermon.status,
      progress: sermon.progress,
      progressMessage: sermon.progressMessage,
      errorMessage: sermon.errorMessage,
      hasMedia,
      mediaStorageMode: sermon.mediaStorageMode || "copied",
      mediaSizeBytes: sermon.mediaSizeBytes || 0,
      mediaLinkedPath:
        sermon.mediaStorageMode === "linked" && sermon.mediaPath
          ? formatHomeDisplayPath(sermon.mediaPath)
          : null,
      mediaMissingExternal,
      audioSignals,
      hasManuscript: Boolean(
        (resolvedManuscript && fs.existsSync(resolvedManuscript)) || sermon.manuscriptText
      ),
      mediaFileName: sermon.mediaFileName,
      manuscriptFileName: sermon.manuscriptFileName,
      manuscriptText: sermon.manuscriptText,
      transcriptText: sermon.transcriptText,
      isVideo: Boolean(sermon.isVideo),
      durationSec: sermon.durationSec,
      clipsUnseen: Boolean(sermon.clipsUnseen),
      segments,
      faceTrack,
      pdfState,
      workspaceState,
      createdAt: sermon.createdAt,
      updatedAt: sermon.updatedAt,
    },
    assets,
    clips: clipRows,
    chatMessages: chats,
  });
}

export async function PATCH(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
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
  if (!sermon) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const body = await req.json();

  if (body.action === "retry") {
    db.update(sermons)
      .set({
        status: "queued",
        progress: 5,
        progressMessage: "Retrying sermon processing...",
        errorMessage: null,
        updatedAt: Date.now(),
      })
      .where(eq(sermons.id, id))
      .run();
    startSermonPipeline(id);
    return NextResponse.json({ ok: true, retried: true });
  }

  const updates: Partial<{
    title: string;
    speaker: string;
    topic: string;
    seriesName: string;
    tagsJson: string;
    pdfStateJson: string;
    workspaceStateJson: string;
    clipsUnseen: number;
    mediaPath: string;
    mediaFileName: string;
    mediaStorageMode: string;
    mediaSizeBytes: number;
    errorMessage: string | null;
    updatedAt: number;
  }> = { updatedAt: Date.now() };

  if (typeof body.relinkMediaPath === "string" && body.relinkMediaPath.trim()) {
    if (!isDesktopMode() && !isLocalLoopbackRequest(req)) {
      return NextResponse.json({ error: "Local drive re-linking is only available locally." }, { status: 403 });
    }
    try {
      const safePath = assertSafeMediaReadPath(body.relinkMediaPath);
      const stat = fs.statSync(safePath);
      updates.mediaPath = safePath;
      updates.mediaFileName = path.basename(safePath);
      updates.mediaStorageMode = "linked";
      updates.mediaSizeBytes = stat.size;
      updates.errorMessage = null;
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Could not access media file." },
        { status: 400 }
      );
    }
  }

  if (typeof body.title === "string" && body.title.trim()) updates.title = body.title.trim();
  if (typeof body.speaker === "string") updates.speaker = body.speaker.trim();
  if (typeof body.topic === "string" && body.topic.trim()) updates.topic = body.topic.trim();
  if (typeof body.seriesName === "string") updates.seriesName = body.seriesName.trim().slice(0, 100);
  if (typeof body.tags === "string") {
    const clean = body.tags
      .split(",")
      .map((s: string) => s.trim().slice(0, 32))
      .filter(Boolean)
      .slice(0, 12);
    updates.tagsJson = JSON.stringify(clean);
  } else if (Array.isArray(body.tags)) {
    const clean = body.tags
      .filter((s: unknown): s is string => typeof s === "string" && s.trim().length > 0)
      .map((s: string) => s.trim().slice(0, 32))
      .slice(0, 12);
    updates.tagsJson = JSON.stringify(clean);
  }
  if (body.pdfState && typeof body.pdfState === "object") {
    let prev = {};
    try {
      prev = sermon.pdfStateJson ? JSON.parse(sermon.pdfStateJson) : {};
    } catch {}
    updates.pdfStateJson = JSON.stringify({ ...prev, ...body.pdfState });
  }
  if (body.workspaceState && typeof body.workspaceState === "object") {
    let prev = {};
    try {
      prev = sermon.workspaceStateJson ? JSON.parse(sermon.workspaceStateJson) : {};
    } catch {}
    updates.workspaceStateJson = JSON.stringify({ ...prev, ...body.workspaceState });
  }
  if (typeof body.clipsUnseen === "boolean") updates.clipsUnseen = body.clipsUnseen ? 1 : 0;

  db.update(sermons).set(updates).where(eq(sermons.id, id)).run();
  return NextResponse.json({ ok: true });
}

export async function DELETE(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  ensureDbInitialized();

  const { id } = await context.params;
  const sermon = db
    .select()
    .from(sermons)
    .where(and(eq(sermons.id, id), eq(sermons.userId, user.id)))
    .get();
  if (!sermon) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const { searchParams } = new URL(req.url);
  if (searchParams.get("only") === "manuscript") {
    const resolvedManu = resolveStoredDataFilePath(sermon.manuscriptPath);
    if (resolvedManu) fs.rmSync(resolvedManu, { force: true });
    db.update(sermons)
      .set({
        manuscriptPath: null,
        manuscriptFileName: null,
        manuscriptText: null,
        sourceType: sermon.mediaPath ? "media" : "manuscript",
        updatedAt: Date.now(),
      })
      .where(eq(sermons.id, id))
      .run();
    return NextResponse.json({ ok: true });
  }

  db.delete(chatMessages).where(eq(chatMessages.sermonId, id)).run();
  db.delete(clips).where(eq(clips.sermonId, id)).run();
  db.delete(sermonAssets).where(eq(sermonAssets.sermonId, id)).run();
  db.delete(sermons).where(eq(sermons.id, id)).run();

  try {
    fs.rmSync(assertSafeDataPath(getUploadsDir(id)), { recursive: true, force: true });
    fs.rmSync(assertSafeDataPath(getRendersDir(id)), { recursive: true, force: true });
  } catch {}

  return NextResponse.json({ ok: true });
}
