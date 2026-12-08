import { NextResponse } from "next/server";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { db, ensureDbInitialized } from "@/lib/db";
import { sermons } from "@/lib/db/schema";
import { and, eq } from "drizzle-orm";
import { getCurrentUser } from "@/lib/auth";
import { getChunkUploadsDir, getDataDir, getUploadsDir } from "@/lib/paths";
import { checkRateLimit } from "@/lib/rate-limit";
import {
  ALLOWED_MANUSCRIPT_EXTENSIONS,
  ALLOWED_MEDIA_EXTENSIONS,
  assertSafeDataPath,
  isValidUuid,
  safeErrorResponse,
} from "@/lib/security";
import {
  isMediaExtension,
  MAX_MANUSCRIPT_BYTES,
  persistUploadedSermonRecord,
  safeUploadFileName,
} from "@/lib/sermons/upload-helper";

const CHUNK_SIZE_BYTES = 16 * 1024 * 1024; // 16 MB
const MAX_SINGLE_CHUNK_BYTES = 32 * 1024 * 1024; // 32 MB safety guard
const STALE_SESSION_MS = 24 * 60 * 60 * 1000;

interface ChunkUploadSession {
  uploadId: string;
  userId: string;
  fileName: string;
  totalSize: number;
  mimeType: string;
  detectedKind: "media" | "manuscript";
  attachToId: string | null;
  title: string;
  seriesName: string;
  tags: string[];
  createdAt: number;
}

function getSessionPaths(uploadId: string) {
  const dir = assertSafeDataPath(getChunkUploadsDir());
  return {
    dir,
    metaPath: assertSafeDataPath(path.join(dir, `${uploadId}.json`)),
    partPath: assertSafeDataPath(path.join(dir, `${uploadId}.part`)),
  };
}

function cleanupStaleSessions(dir: string) {
  try {
    if (!fs.existsSync(dir)) return;
    const now = Date.now();
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      const full = path.join(dir, ent.name);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > STALE_SESSION_MS) {
          fs.rmSync(full, { force: true });
        }
      } catch {}
    }
  } catch {}
}

function getAvailableDiskBytes(targetDir: string): number {
  try {
    const stat = fs.statfsSync(targetDir);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

function assertAllowedSameOrigin(req: Request): boolean {
  const fetchSite = (req.headers.get("sec-fetch-site") || "").trim().toLowerCase();
  if (fetchSite === "cross-site") return false;
  const origin = (req.headers.get("origin") || "").trim();
  if (!origin) return true;
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) return true;
  const host = (req.headers.get("host") || "").trim().toLowerCase();
  try {
    return Boolean(host) && new URL(origin).host.toLowerCase() === host;
  } catch {
    return false;
  }
}

export async function POST(req: Request) {
  try {
    if (!assertAllowedSameOrigin(req)) {
      return NextResponse.json({ error: "Forbidden origin" }, { status: 403 });
    }
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    ensureDbInitialized();

    const action = (req.headers.get("x-upload-action") || "").trim().toLowerCase();

    if (action === "init") {
      const rl = checkRateLimit(`upload:${user.id}`, 30, 15 * 60 * 1000);
      if (!rl.allowed) {
        return NextResponse.json(
          { error: `Too many uploads. Wait ${rl.retryAfterSec}s.` },
          { status: 429 }
        );
      }

      const body = await req.json();
      const fileName = String(body.fileName || "sermon-upload").trim();
      const totalSize = Number(body.totalSize ?? 0);
      const mimeType = String(body.mimeType || "");
      const kind = String(body.kind || "auto");
      const attachToId = body.sermonId ? String(body.sermonId).trim() : null;
      const title = body.title ? String(body.title).trim() : "";
      const seriesName = body.seriesName ? String(body.seriesName).trim().slice(0, 100) : "";
      const tagsRaw = Array.isArray(body.tags)
        ? body.tags
        : typeof body.tags === "string"
          ? body.tags.split(",")
          : [];
      const tags = tagsRaw
        .map((s: unknown) => String(s || "").trim().slice(0, 32))
        .filter(Boolean)
        .slice(0, 12);

      if (!Number.isSafeInteger(totalSize) || totalSize <= 0) {
        return NextResponse.json({ error: "File size must be a valid positive integer." }, { status: 400 });
      }
      if (attachToId && !isValidUuid(attachToId)) {
        return NextResponse.json({ error: "Invalid sermon id." }, { status: 400 });
      }
      if (attachToId) {
        const existing = db
          .select({ id: sermons.id })
          .from(sermons)
          .where(and(eq(sermons.id, attachToId), eq(sermons.userId, user.id)))
          .get();
        if (!existing) {
          return NextResponse.json({ error: "Sermon not found." }, { status: 404 });
        }
      }

      const ext = path.extname(fileName).toLowerCase();
      const detectedKind: "media" | "manuscript" =
        kind === "media" || kind === "manuscript"
          ? kind
          : isMediaExtension(ext)
            ? "media"
            : "manuscript";

      if (detectedKind === "media" && !ALLOWED_MEDIA_EXTENSIONS.has(ext)) {
        return NextResponse.json(
          { error: `Unsupported media file format (${ext || "unknown"}).` },
          { status: 400 }
        );
      }
      if (detectedKind === "manuscript") {
        if (!ALLOWED_MANUSCRIPT_EXTENSIONS.has(ext)) {
          return NextResponse.json(
            { error: `Unsupported manuscript format (${ext || "unknown"}).` },
            { status: 400 }
          );
        }
        if (totalSize > MAX_MANUSCRIPT_BYTES) {
          return NextResponse.json(
            { error: "Manuscript file exceeds 25 MB maximum." },
            { status: 413 }
          );
        }
      }

      const freeBytes = getAvailableDiskBytes(getDataDir());
      if (totalSize > freeBytes) {
        const neededGb = (totalSize / 1024 ** 3).toFixed(1);
        const freeGb = (freeBytes / 1024 ** 3).toFixed(1);
        return NextResponse.json(
          {
            error: `Not enough free disk space in Ambo AI storage (${neededGb} GB needed, ${freeGb} GB available). Use "Select from Disk / External Drive (Instant)" to link the file in place without copying it.`,
          },
          { status: 413 }
        );
      }

      const uploadId = crypto.randomUUID();
      const { dir, metaPath, partPath } = getSessionPaths(uploadId);
      fs.mkdirSync(dir, { recursive: true });
      cleanupStaleSessions(dir);

      const session: ChunkUploadSession = {
        uploadId,
        userId: user.id,
        fileName,
        totalSize,
        mimeType,
        detectedKind,
        attachToId,
        title,
        seriesName,
        tags,
        createdAt: Date.now(),
      };
      fs.writeFileSync(metaPath, JSON.stringify(session), "utf8");
      const fh = await fs.promises.open(partPath, "w");
      await fh.close();

      return NextResponse.json({ ok: true, uploadId, chunkSize: CHUNK_SIZE_BYTES });
    }

    if (action === "chunk") {
      const uploadId = (req.headers.get("x-upload-id") || "").trim();
      const offset = Number(req.headers.get("x-chunk-offset") ?? -1);
      if (!isValidUuid(uploadId)) {
        return NextResponse.json({ error: "Invalid uploadId." }, { status: 400 });
      }
      if (!Number.isSafeInteger(offset) || offset < 0) {
        return NextResponse.json({ error: "Invalid chunk offset." }, { status: 400 });
      }

      const { metaPath, partPath } = getSessionPaths(uploadId);
      if (!fs.existsSync(metaPath) || !fs.existsSync(partPath)) {
        return NextResponse.json({ error: "Upload session not found." }, { status: 404 });
      }

      const session = JSON.parse(fs.readFileSync(metaPath, "utf8")) as ChunkUploadSession;
      if (session.userId !== user.id) {
        return NextResponse.json({ error: "Forbidden." }, { status: 403 });
      }

      const curSize = fs.statSync(partPath).size;
      if (offset > curSize) {
        return NextResponse.json(
          { error: `Out-of-order chunk offset (${offset} > ${curSize}).` },
          { status: 409 }
        );
      }

      const ab = await req.arrayBuffer();
      const buf = Buffer.from(ab);
      if (buf.length === 0 || buf.length > MAX_SINGLE_CHUNK_BYTES) {
        return NextResponse.json({ error: "Invalid chunk payload size." }, { status: 400 });
      }
      if (offset + buf.length > session.totalSize) {
        return NextResponse.json({ error: "Chunk exceeds declared file size." }, { status: 400 });
      }

      const fh = await fs.promises.open(partPath, "r+");
      try {
        await fh.write(buf, 0, buf.length, offset);
      } finally {
        await fh.close();
      }

      return NextResponse.json({ ok: true, receivedBytes: offset + buf.length });
    }

    if (action === "complete") {
      const body = await req.json();
      const uploadId = String(body.uploadId || "").trim();
      if (!isValidUuid(uploadId)) {
        return NextResponse.json({ error: "Invalid uploadId." }, { status: 400 });
      }

      const { metaPath, partPath } = getSessionPaths(uploadId);
      if (!fs.existsSync(metaPath) || !fs.existsSync(partPath)) {
        return NextResponse.json({ error: "Upload session not found." }, { status: 404 });
      }

      const session = JSON.parse(fs.readFileSync(metaPath, "utf8")) as ChunkUploadSession;
      if (session.userId !== user.id) {
        return NextResponse.json({ error: "Forbidden." }, { status: 403 });
      }

      const actualSize = fs.statSync(partPath).size;
      if (actualSize !== session.totalSize) {
        return NextResponse.json(
          {
            error: `Upload incomplete (${actualSize} of ${session.totalSize} bytes received).`,
          },
          { status: 400 }
        );
      }

      const sermonId = session.attachToId || crypto.randomUUID();
      const workDir = assertSafeDataPath(getUploadsDir(sermonId));
      fs.mkdirSync(workDir, { recursive: true });
      const safeName = safeUploadFileName(session.fileName);
      const targetPath = assertSafeDataPath(
        path.join(workDir, `${session.detectedKind}_${safeName}`)
      );

      try {
        fs.renameSync(partPath, targetPath);
      } catch {
        await fs.promises.copyFile(partPath, targetPath);
        fs.rmSync(partPath, { force: true });
      }
      fs.rmSync(metaPath, { force: true });

      const result = persistUploadedSermonRecord({
        userId: user.id,
        userFullName: user.fullName || "",
        sermonId,
        attachToId: session.attachToId,
        detectedKind: session.detectedKind,
        targetPath,
        originalName: session.fileName,
        fileSize: session.totalSize,
        mimeType: session.mimeType,
        storageMode: "copied",
        customTitle: session.title,
        seriesName: session.seriesName,
        tags: session.tags,
      });

      if (!result.ok) {
        return NextResponse.json({ error: result.error }, { status: result.status });
      }
      return NextResponse.json({ ok: true, sermonId: result.sermonId });
    }

    return NextResponse.json({ error: "Unsupported upload action." }, { status: 400 });
  } catch (err) {
    return safeErrorResponse(err, "Chunked upload failed.");
  }
}

export async function DELETE(req: Request) {
  try {
    if (!assertAllowedSameOrigin(req)) {
      return NextResponse.json({ error: "Forbidden origin" }, { status: 403 });
    }
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { searchParams } = new URL(req.url);
    const uploadId = (searchParams.get("uploadId") || "").trim();
    if (!isValidUuid(uploadId)) {
      return NextResponse.json({ error: "Invalid uploadId." }, { status: 400 });
    }

    const { metaPath, partPath } = getSessionPaths(uploadId);
    if (fs.existsSync(metaPath)) {
      const session = JSON.parse(fs.readFileSync(metaPath, "utf8")) as ChunkUploadSession;
      if (session.userId !== user.id) {
        return NextResponse.json({ error: "Forbidden." }, { status: 403 });
      }
      fs.rmSync(metaPath, { force: true });
    }
    fs.rmSync(partPath, { force: true });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return safeErrorResponse(err, "Could not cancel upload.");
  }
}
