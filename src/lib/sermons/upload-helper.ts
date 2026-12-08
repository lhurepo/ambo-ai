import crypto from "crypto";
import fs from "fs";
import path from "path";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { sermons } from "@/lib/db/schema";
import { ensureUserAiSettings } from "@/lib/auth";
import { startSermonPipeline } from "@/lib/jobs/pipeline";
import { resolveStoredDataFilePath } from "@/lib/paths";
import { ALLOWED_MEDIA_EXTENSIONS, logAuditEvent } from "@/lib/security";
import type { MediaStorageMode } from "@/lib/types";

export const MAX_MANUSCRIPT_BYTES = 25 * 1024 * 1024; // 25 MB

const AUDIO_ONLY_EXTENSIONS = new Set([".mp3", ".wav", ".m4a", ".ogg", ".aac", ".flac"]);

export function isMediaExtension(ext: string): boolean {
  return ALLOWED_MEDIA_EXTENSIONS.has(ext.toLowerCase());
}

export function isVideoExtension(ext: string): boolean {
  const lower = ext.toLowerCase();
  return isMediaExtension(lower) && !AUDIO_ONLY_EXTENSIONS.has(lower);
}

export function inferMediaMime(fileName: string, providedMime?: string | null): string {
  if (providedMime && providedMime.trim()) return providedMime.trim();
  const ext = path.extname(fileName).toLowerCase();
  if (ext === ".mov") return "video/quicktime";
  if (ext === ".mkv") return "video/x-matroska";
  if (ext === ".webm") return "video/webm";
  if (ext === ".avi") return "video/x-msvideo";
  if (ext === ".mp3") return "audio/mpeg";
  if (ext === ".wav") return "audio/wav";
  if (ext === ".m4a") return "audio/mp4";
  if (ext === ".flac") return "audio/flac";
  if (ext === ".aac") return "audio/aac";
  if (ext === ".ogg") return "audio/ogg";
  return "video/mp4";
}

export function normalizeTagList(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw
      .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      .map((s) => s.trim().slice(0, 32))
      .slice(0, 12);
  }
  return String(raw)
    .split(",")
    .map((s) => s.trim().slice(0, 32))
    .filter(Boolean)
    .slice(0, 12);
}

export function safeUploadFileName(originalName: string): string {
  return path.basename(originalName).replace(/[^a-zA-Z0-9._-]/g, "_") || "upload.bin";
}

export function persistUploadedSermonRecord(params: {
  userId: string;
  userFullName: string;
  sermonId: string;
  attachToId: string | null;
  detectedKind: "media" | "manuscript";
  targetPath: string;
  originalName: string;
  fileSize: number;
  mimeType?: string | null;
  storageMode: MediaStorageMode;
  customTitle: string;
  seriesName: string;
  tags: string[];
}): { ok: true; sermonId: string } | { ok: false; error: string; status: number } {
  const {
    userId,
    userFullName,
    sermonId,
    attachToId,
    detectedKind,
    targetPath,
    originalName,
    fileSize,
    mimeType,
    storageMode,
    customTitle,
    seriesName,
    tags,
  } = params;

  const now = Date.now();
  const ext = path.extname(originalName).toLowerCase();
  const cleanTitle =
    customTitle ||
    path
      .basename(originalName, ext)
      .replace(/[_-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim() ||
    "Untitled Sermon";

  if (attachToId) {
    const existing = db
      .select()
      .from(sermons)
      .where(and(eq(sermons.id, attachToId), eq(sermons.userId, userId)))
      .get();
    if (!existing) {
      return { ok: false, error: "Sermon not found.", status: 404 };
    }

    const nextSourceType =
      (detectedKind === "media" && resolveStoredDataFilePath(existing.manuscriptPath)) ||
      (detectedKind === "manuscript" && resolveStoredDataFilePath(existing.mediaPath))
        ? "both"
        : detectedKind;

    if (detectedKind === "media") {
      db.update(sermons)
        .set({
          mediaPath: targetPath,
          mediaMime: inferMediaMime(originalName, mimeType),
          mediaFileName: originalName,
          mediaStorageMode: storageMode,
          mediaSizeBytes: Math.max(0, Math.round(fileSize)),
          isVideo: isVideoExtension(ext) ? 1 : 0,
          sourceType: nextSourceType,
          status: "queued",
          progress: 5,
          progressMessage:
            storageMode === "linked"
              ? "Media linked from drive — starting transcription..."
              : "Media attached — starting transcription...",
          errorMessage: null,
          updatedAt: now,
        })
        .where(eq(sermons.id, sermonId))
        .run();
    } else {
      db.update(sermons)
        .set({
          manuscriptPath: targetPath,
          manuscriptFileName: originalName,
          manuscriptText: null,
          sourceType: nextSourceType,
          status: "queued",
          progress: 5,
          progressMessage: "Manuscript attached — reprocessing...",
          errorMessage: null,
          updatedAt: now,
        })
        .where(eq(sermons.id, sermonId))
        .run();
    }
  } else {
    const userSettings = ensureUserAiSettings(userId);
    db.insert(sermons)
      .values({
        id: sermonId,
        userId,
        title: cleanTitle,
        speaker: userSettings.defaultSpeaker || userFullName || "",
        topic: "Analyzing...",
        seriesName,
        tagsJson: JSON.stringify(tags),
        sourceType: detectedKind,
        status: "queued",
        progress: 4,
        progressMessage:
          storageMode === "linked"
            ? "Media linked from drive — queued for processing..."
            : "Upload complete — queued for processing...",
        mediaPath: detectedKind === "media" ? targetPath : null,
        mediaMime: detectedKind === "media" ? inferMediaMime(originalName, mimeType) : null,
        mediaFileName: detectedKind === "media" ? originalName : null,
        mediaStorageMode: detectedKind === "media" ? storageMode : "copied",
        mediaSizeBytes: detectedKind === "media" ? Math.max(0, Math.round(fileSize)) : 0,
        manuscriptPath: detectedKind === "manuscript" ? targetPath : null,
        manuscriptFileName: detectedKind === "manuscript" ? originalName : null,
        isVideo: detectedKind === "media" && isVideoExtension(ext) ? 1 : 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }

  startSermonPipeline(sermonId);
  logAuditEvent(
    userId,
    "sermon_uploaded",
    `${sermonId}:${detectedKind}:${storageMode}:${Math.round(fileSize / (1024 * 1024))}MB`
  );
  return { ok: true, sermonId };
}
