import { NextResponse } from "next/server";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { Readable } from "stream";
import { pipeline as streamPipeline } from "stream/promises";
import { desc, eq, and } from "drizzle-orm";
import { db, ensureDbInitialized } from "@/lib/db";
import { clips, sermonAssets, sermons } from "@/lib/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { resumeInterruptedJobs } from "@/lib/jobs/pipeline";
import { getRendersDir, getRuntimeHomeDir, getUploadsDir, isDesktopMode } from "@/lib/paths";
import { isPathWithinAllowedExportRoots } from "@/lib/local-export";
import { checkRateLimit } from "@/lib/rate-limit";
import {
  ALLOWED_MANUSCRIPT_EXTENSIONS,
  assertSafeDataPath,
  assertSafeMediaReadPath,
  isLocalLoopbackRequest,
  isValidUuid,
  logAuditEvent,
  safeErrorResponse,
} from "@/lib/security";
import {
  isMediaExtension,
  MAX_MANUSCRIPT_BYTES,
  normalizeTagList,
  persistUploadedSermonRecord,
  safeUploadFileName,
} from "@/lib/sermons/upload-helper";

function parseTagsJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr)
      ? arr.filter((t): t is string => typeof t === "string" && t.trim().length > 0).slice(0, 12)
      : [];
  } catch {
    return [];
  }
}

function makeSnippet(text: string, q: string, maxLen = 115): string {
  const clean = text.replace(/[#*_>`]/g, "").replace(/\s+/g, " ").trim();
  const idx = clean.toLowerCase().indexOf(q);
  if (idx === -1) return clean.slice(0, maxLen) + (clean.length > maxLen ? "..." : "");
  const start = Math.max(0, idx - 32);
  const end = Math.min(clean.length, idx + q.length + 68);
  return (
    (start > 0 ? "..." : "") +
    clean.slice(start, end).trim() +
    (end < clean.length ? "..." : "")
  );
}

export async function GET(req: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  ensureDbInitialized();
  resumeInterruptedJobs();
  const { searchParams } = new URL(req.url);
  const q = (searchParams.get("q") || "").trim().toLowerCase();
  const filter = searchParams.get("filter") || "all";
  const seriesFilter = (searchParams.get("series") || "").trim();

  const rows = db
    .select({
      id: sermons.id,
      title: sermons.title,
      speaker: sermons.speaker,
      topic: sermons.topic,
      seriesName: sermons.seriesName,
      tagsJson: sermons.tagsJson,
      sourceType: sermons.sourceType,
      status: sermons.status,
      progress: sermons.progress,
      progressMessage: sermons.progressMessage,
      errorMessage: sermons.errorMessage,
      mediaFileName: sermons.mediaFileName,
      manuscriptFileName: sermons.manuscriptFileName,
      isVideo: sermons.isVideo,
      durationSec: sermons.durationSec,
      clipsUnseen: sermons.clipsUnseen,
      transcriptText: sermons.transcriptText,
      manuscriptText: sermons.manuscriptText,
      segmentsJson: sermons.segmentsJson,
      createdAt: sermons.createdAt,
      updatedAt: sermons.updatedAt,
    })
    .from(sermons)
    .where(eq(sermons.userId, user.id))
    .orderBy(desc(sermons.createdAt))
    .all();

  const allSeries = Array.from(
    new Set(rows.map((r) => (r.seriesName || "").trim()).filter(Boolean))
  ).sort((a, b) => a.localeCompare(b));

  // Batch clip counts in one query instead of N+1 per sermon
  const clipCountMap = new Map<string, number>();
  for (const c of db.select({ sermonId: clips.sermonId }).from(clips).all()) {
    clipCountMap.set(c.sermonId, (clipCountMap.get(c.sermonId) || 0) + 1);
  }

  // Only load sermon_assets when performing a search query >= 2 chars
  const assetsBySermon = new Map<string, Array<{ assetType: string; content: string }>>();
  if (q.length >= 2) {
    const sermonIdSet = new Set(rows.map((r) => r.id));
    for (const a of db
      .select({
        sermonId: sermonAssets.sermonId,
        assetType: sermonAssets.assetType,
        content: sermonAssets.content,
      })
      .from(sermonAssets)
      .all()) {
      if (!sermonIdSet.has(a.sermonId)) continue;
      const list = assetsBySermon.get(a.sermonId) || [];
      list.push({ assetType: a.assetType, content: a.content });
      assetsBySermon.set(a.sermonId, list);
    }
  }

  type SearchMatch = {
    kind: "transcript" | "scripture" | "quotes" | "notes";
    snippet: string;
    startSec: number | null;
  };

  const results = [];
  for (const r of rows) {
    if (filter === "media" && r.sourceType === "manuscript") continue;
    if (filter === "manuscript" && r.sourceType === "media") continue;
    if (seriesFilter && (r.seriesName || "").trim() !== seriesFilter) continue;

    const tags = parseTagsJson(r.tagsJson);
    const searchMatches: SearchMatch[] = [];

    if (q) {
      const metaHay = `${r.title} ${r.topic} ${r.speaker} ${r.seriesName} ${tags.join(" ")} ${
        r.mediaFileName || ""
      } ${r.manuscriptFileName || ""}`.toLowerCase();
      let matched = metaHay.includes(q);

      if (q.length >= 2) {
        if (r.segmentsJson && r.segmentsJson.toLowerCase().includes(q)) {
          try {
            const segs = JSON.parse(r.segmentsJson) as Array<{ start: number; text: string }>;
            for (const seg of segs) {
              if (seg.text && seg.text.toLowerCase().includes(q)) {
                searchMatches.push({
                  kind: "transcript",
                  snippet: makeSnippet(seg.text, q),
                  startSec: Math.max(0, Math.floor(seg.start || 0)),
                });
                matched = true;
                if (searchMatches.length >= 2) break;
              }
            }
          } catch {}
        } else if (r.transcriptText && r.transcriptText.toLowerCase().includes(q)) {
          searchMatches.push({
            kind: "transcript",
            snippet: makeSnippet(r.transcriptText, q),
            startSec: 0,
          });
          matched = true;
        }

        if (r.manuscriptText && r.manuscriptText.toLowerCase().includes(q) && searchMatches.length < 3) {
          searchMatches.push({
            kind: "notes",
            snippet: makeSnippet(r.manuscriptText, q),
            startSec: null,
          });
          matched = true;
        }

        const assetsList = assetsBySermon.get(r.id) || [];
        for (const a of assetsList) {
          if (searchMatches.length >= 3) break;
          if (a.content.toLowerCase().includes(q)) {
            const kind: SearchMatch["kind"] =
              a.assetType === "scripture"
                ? "scripture"
                : a.assetType === "quotes"
                  ? "quotes"
                  : "notes";
            searchMatches.push({
              kind,
              snippet: makeSnippet(a.content, q),
              startSec: null,
            });
            matched = true;
          }
        }
      }

      if (!matched) continue;
    }

    results.push({
      id: r.id,
      title: r.title,
      speaker: r.speaker,
      topic: r.topic,
      seriesName: r.seriesName || "",
      tags,
      sourceType: r.sourceType,
      status: r.status,
      progress: r.progress,
      progressMessage: r.progressMessage,
      errorMessage: r.errorMessage,
      mediaFileName: r.mediaFileName,
      manuscriptFileName: r.manuscriptFileName,
      isVideo: r.isVideo,
      durationSec: r.durationSec,
      clipsUnseen: r.clipsUnseen,
      clipCount: clipCountMap.get(r.id) || 0,
      searchMatches,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    });
  }

  return NextResponse.json({ sermons: results, allSeries });
}

export async function POST(req: Request) {
  // Handle zero-copy local/external-drive linking, local async copy, or streaming upload
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    ensureDbInitialized();

    const rl = checkRateLimit(`upload:${user.id}`, 30, 15 * 60 * 1000);
    if (!rl.allowed) {
      return NextResponse.json(
        { error: `Too many uploads. Wait ${rl.retryAfterSec}s.` },
        { status: 429 }
      );
    }

    const contentType = (req.headers.get("content-type") || "").toLowerCase();
    let file: File | null = null;
    let localFilePathRaw = "";
    let kind = "auto";
    let importMode: "link" | "copy" = "link";
    let attachToId: string | null = null;
    let customTitle = "";
    let seriesName = "";
    let tags: string[] = [];

    if (contentType.includes("application/json")) {
      const body = await req.json();
      localFilePathRaw = body.localFilePath ? String(body.localFilePath).trim() : "";
      kind = String(body.kind || "auto");
      importMode = body.importMode === "copy" ? "copy" : "link";
      attachToId = body.sermonId ? String(body.sermonId).trim() : null;
      customTitle = body.title ? String(body.title).trim() : "";
      seriesName = body.seriesName ? String(body.seriesName).trim().slice(0, 100) : "";
      tags = normalizeTagList(body.tags);
    } else {
      const formData = await req.formData();
      file = formData.get("file") as File | null;
      localFilePathRaw = formData.get("localFilePath")
        ? String(formData.get("localFilePath")).trim()
        : "";
      kind = String(formData.get("kind") || "auto");
      importMode = String(formData.get("importMode") || "link") === "copy" ? "copy" : "link";
      attachToId = formData.get("sermonId") ? String(formData.get("sermonId")).trim() : null;
      customTitle = formData.get("title") ? String(formData.get("title")).trim() : "";
      seriesName = formData.get("seriesName")
        ? String(formData.get("seriesName")).trim().slice(0, 100)
        : "";
      tags = normalizeTagList(formData.get("tags"));
    }

    const allowLocalPath = isDesktopMode() || isLocalLoopbackRequest(req);
    const hasLocalPath = allowLocalPath && localFilePathRaw.length > 0;

    if (!file && !hasLocalPath) {
      return NextResponse.json({ error: "No file provided." }, { status: 400 });
    }

    if (attachToId && !isValidUuid(attachToId)) {
      return NextResponse.json({ error: "Invalid sermon id." }, { status: 400 });
    }

    const rawName = hasLocalPath ? path.basename(localFilePathRaw) : file?.name || "sermon-upload";
    const ext = path.extname(rawName).toLowerCase();
    const detectedKind: "media" | "manuscript" =
      kind === "media" || kind === "manuscript"
        ? kind
        : isMediaExtension(ext)
          ? "media"
          : "manuscript";

    let validatedLocalPath = "";
    if (hasLocalPath) {
      if (detectedKind === "media") {
        try {
          validatedLocalPath = assertSafeMediaReadPath(localFilePathRaw);
        } catch (err) {
          return NextResponse.json(
            { error: err instanceof Error ? err.message : "Invalid media path." },
            { status: 400 }
          );
        }
      } else {
        if (localFilePathRaw.includes("\0")) {
          return NextResponse.json({ error: "Invalid file path." }, { status: 400 });
        }
        const home = getRuntimeHomeDir();
        const expanded =
          localFilePathRaw === "~"
            ? home
            : localFilePathRaw.startsWith("~/") || localFilePathRaw.startsWith("~\\")
              ? path.join(home, localFilePathRaw.slice(2))
              : localFilePathRaw;
        const resolved = path.resolve(expanded);
        let realResolved = resolved;
        try {
          realResolved = fs.realpathSync(resolved);
        } catch {
          return NextResponse.json({ error: "Manuscript file not accessible." }, { status: 400 });
        }
        if (
          !isPathWithinAllowedExportRoots(resolved) ||
          !isPathWithinAllowedExportRoots(realResolved) ||
          !ALLOWED_MANUSCRIPT_EXTENSIONS.has(path.extname(resolved).toLowerCase()) ||
          !fs.existsSync(realResolved) ||
          !fs.statSync(realResolved).isFile()
        ) {
          return NextResponse.json({ error: "Manuscript file not accessible." }, { status: 400 });
        }
        validatedLocalPath = realResolved;
      }
    }

    const originalName = hasLocalPath ? path.basename(validatedLocalPath) : rawName;
    const fileSize = hasLocalPath ? fs.statSync(validatedLocalPath).size : file!.size;

    if (detectedKind === "manuscript" && fileSize > MAX_MANUSCRIPT_BYTES) {
      return NextResponse.json(
        { error: "Manuscript file exceeds 25 MB maximum." },
        { status: 413 }
      );
    }

    const sermonId = attachToId || crypto.randomUUID();
    const workDir = assertSafeDataPath(getUploadsDir(sermonId));
    fs.mkdirSync(workDir, { recursive: true });

    let targetPath: string;
    let storageMode: "linked" | "copied" = "copied";

    if (hasLocalPath) {
      if (detectedKind === "media" && importMode === "link") {
        targetPath = validatedLocalPath;
        storageMode = "linked";
      } else {
        const safeName = safeUploadFileName(originalName);
        targetPath = assertSafeDataPath(path.join(workDir, `${detectedKind}_${safeName}`));
        await fs.promises.copyFile(validatedLocalPath, targetPath);
        storageMode = "copied";
      }
    } else {
      const safeName = safeUploadFileName(originalName);
      targetPath = assertSafeDataPath(path.join(workDir, `${detectedKind}_${safeName}`));
      const nodeStream = Readable.fromWeb(
        file!.stream() as unknown as import("stream/web").ReadableStream
      );
      await streamPipeline(nodeStream, fs.createWriteStream(targetPath));
      storageMode = "copied";
    }

    const result = persistUploadedSermonRecord({
      userId: user.id,
      userFullName: user.fullName || "",
      sermonId,
      attachToId,
      detectedKind,
      targetPath,
      originalName,
      fileSize,
      mimeType: file?.type || null,
      storageMode,
      customTitle,
      seriesName,
      tags,
    });

    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }
    return NextResponse.json({ ok: true, sermonId: result.sermonId, storageMode });
  } catch (err) {
    return safeErrorResponse(err, "Upload could not be processed.");
  }
}

export async function DELETE(req: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { searchParams } = new URL(req.url);
  const id = String(searchParams.get("id") || "");
  if (!isValidUuid(id)) return NextResponse.json({ error: "Invalid sermon id" }, { status: 400 });

  ensureDbInitialized();
  const row = db.select().from(sermons).where(and(eq(sermons.id, id), eq(sermons.userId, user.id))).get();
  if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });

  db.delete(clips).where(eq(clips.sermonId, id)).run();
  db.delete(sermonAssets).where(eq(sermonAssets.sermonId, id)).run();
  db.delete(sermons).where(eq(sermons.id, id)).run();

  const upDir = assertSafeDataPath(getUploadsDir(id));
  const renDir = assertSafeDataPath(getRendersDir(id));
  fs.rmSync(upDir, { recursive: true, force: true });
  fs.rmSync(renDir, { recursive: true, force: true });

  logAuditEvent(user.id, "sermon_deleted", id);
  return NextResponse.json({ ok: true });
}
