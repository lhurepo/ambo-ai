import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { and, eq } from "drizzle-orm";
import { db, ensureDbInitialized } from "@/lib/db";
import { sermons } from "@/lib/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { getUploadsDir, resolveStoredDataFilePath } from "@/lib/paths";
import { assertSafeDataPath, assertSafeMediaReadPath } from "@/lib/security";

function getMime(filePath: string, fallback: string | null): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".mp4" || ext === ".m4v") return "video/mp4";
  if (ext === ".mov") return "video/quicktime";
  if (ext === ".mkv") return "video/x-matroska";
  if (ext === ".avi") return "video/x-msvideo";
  if (ext === ".webm") return "video/webm";
  if (ext === ".mxf") return "application/mxf";
  if (ext === ".mts" || ext === ".m2ts") return "video/mp2t";
  if (ext === ".mp3") return "audio/mpeg";
  if (ext === ".wav") return "audio/wav";
  if (ext === ".m4a") return "audio/mp4";
  if (ext === ".flac") return "audio/flac";
  if (ext === ".aac") return "audio/aac";
  if (ext === ".ogg") return "audio/ogg";
  return fallback || "application/octet-stream";
}

export async function GET(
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

  if (!sermon) {
    return NextResponse.json({ error: "Media not found" }, { status: 404 });
  }

  const { searchParams } = new URL(req.url);
  const forceRaw = searchParams.get("raw") === "1";

  let filePath: string | null = null;
  if (!forceRaw) {
    try {
      const proxyPath = assertSafeDataPath(path.join(getUploadsDir(id), "preview_proxy.mp4"));
      if (fs.existsSync(proxyPath)) {
        filePath = proxyPath;
      }
    } catch {}
  }

  if (!filePath) {
    const resolvedMedia = resolveStoredDataFilePath(sermon.mediaPath);
    if (!resolvedMedia || !fs.existsSync(resolvedMedia)) {
      if (sermon.mediaStorageMode === "linked" && sermon.mediaPath) {
        return NextResponse.json(
          {
            error: "External drive disconnected. Reconnect the drive to play or render this video.",
            code: "EXTERNAL_DRIVE_DISCONNECTED",
          },
          { status: 404 }
        );
      }
      return NextResponse.json({ error: "Media not found" }, { status: 404 });
    }
    try {
      filePath = assertSafeMediaReadPath(resolvedMedia);
    } catch {
      return NextResponse.json({ error: "Media path is not accessible." }, { status: 403 });
    }
  }

  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const contentType = getMime(filePath, sermon.mediaMime);
  const rangeHeader = req.headers.get("range");

  if (rangeHeader) {
    const match = /bytes=(\d+)-(\d*)/.exec(rangeHeader);
    if (match) {
      const start = parseInt(match[1], 10);
      const end = match[2]
        ? Math.min(parseInt(match[2], 10), fileSize - 1)
        : Math.min(start + 1024 * 1024 * 8 - 1, fileSize - 1);
      if (start >= fileSize || start > end) {
        return new NextResponse(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${fileSize}` },
        });
      }
      const chunkSize = end - start + 1;
      const stream = fs.createReadStream(filePath, { start, end });
      const webStream = new ReadableStream({
        start(controller) {
          stream.on("data", (chunk) => controller.enqueue(chunk));
          stream.on("end", () => controller.close());
          stream.on("error", (err) => controller.error(err));
        },
        cancel() {
          stream.destroy();
        },
      });
      return new NextResponse(webStream, {
        status: 206,
        headers: {
          "Content-Range": `bytes ${start}-${end}/${fileSize}`,
          "Accept-Ranges": "bytes",
          "Content-Length": String(chunkSize),
          "Content-Type": contentType,
          "Cache-Control": "private, max-age=3600",
        },
      });
    }
  }

  const stream = fs.createReadStream(filePath);
  const webStream = new ReadableStream({
    start(controller) {
      stream.on("data", (chunk) => controller.enqueue(chunk));
      stream.on("end", () => controller.close());
      stream.on("error", (err) => controller.error(err));
    },
    cancel() {
      stream.destroy();
    },
  });

  return new NextResponse(webStream, {
    status: 200,
    headers: {
      "Content-Length": String(fileSize),
      "Accept-Ranges": "bytes",
      "Content-Type": contentType,
    },
  });
}
