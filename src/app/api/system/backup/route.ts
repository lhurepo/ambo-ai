import { NextResponse } from "next/server";
import archiver from "archiver";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import zlib from "zlib";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import {
  db,
  ensureDbInitialized,
  exportSqliteBackupToFile,
  restoreSqliteFromValidatedFile,
} from "@/lib/db";
import { sessions, users } from "@/lib/db/schema";
import { ensureUserAiSettings, getCurrentUser } from "@/lib/auth";
import { copyFileToExportDir, saveBufferToExportDir } from "@/lib/local-export";
import { getDataDir, getRendersDir, getUploadsDir } from "@/lib/paths";
import { checkRateLimit } from "@/lib/rate-limit";
import { assertSafeDataPath, logAuditEvent, safeErrorResponse } from "@/lib/security";
import { cookies } from "next/headers";

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "ascii");
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const MAX_RESTORE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB for full workspace backups
const REQUIRED_TABLES = ["users", "sermons", "sermon_assets", "clips", "ai_settings"];

function validateSqliteFile(filePath: string): string | null {
  const testDb = new Database(filePath, { readonly: true });
  try {
    const checkRes = testDb.pragma("quick_check", { simple: true });
    if (checkRes !== "ok") {
      return "Backup file failed SQLite integrity verification.";
    }
    const tables = testDb
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as Array<{ name: string }>;
    const tableNames = new Set(tables.map((t) => t.name));
    for (const reqTable of REQUIRED_TABLES) {
      if (!tableNames.has(reqTable)) {
        return `Backup file is missing required table "${reqTable}".`;
      }
    }
    return null;
  } finally {
    testDb.close();
  }
}

/**
 * Pure-Node ZIP extractor supporting Stored (0) and Deflate (8) entries,
 * with strict path traversal protection.
 */
function extractZipSafely(zipBuf: Buffer, destDir: string): void {
  // Locate End of Central Directory (0x06054b50) scanning backwards from end
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minOffset; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive (missing central directory).");
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  let pos = cdOffset;
  const resolvedDest = path.resolve(destDir);

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > zipBuf.length || zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error("Corrupted ZIP central directory entry.");
    }
    const method = zipBuf.readUInt16LE(pos + 10);
    const compressedSize = zipBuf.readUInt32LE(pos + 20);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(pos + 42);
    const rawName = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    const cleanRel = rawName.replace(/\\/g, "/");
    if (!cleanRel || cleanRel.endsWith("/")) continue;
    const segments = cleanRel.split("/").filter(Boolean);
    if (segments.some((s) => s === ".." || s === ".")) continue;

    const outPath = path.resolve(resolvedDest, ...segments);
    if (!outPath.startsWith(resolvedDest + path.sep)) {
      continue;
    }

    if (localHeaderOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Corrupted local header for ${rawName}`);
    }
    const lNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const compressed = zipBuf.subarray(dataStart, dataStart + compressedSize);

    let data: Buffer;
    if (method === 0) {
      data = compressed;
    } else if (method === 8) {
      data = zlib.inflateRawSync(compressed);
    } else {
      throw new Error(`Unsupported ZIP compression method (${method}) for ${rawName}`);
    }

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, data);
  }
}

export async function GET(req: Request) {
  let tmpDbPath = "";
  let tmpZipPath = "";
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    ensureDbInitialized();

    const { searchParams } = new URL(req.url);
    const format = searchParams.get("format") === "zip" ? "zip" : "db";
    const today = new Date().toISOString().slice(0, 10);

    const dataDir = getDataDir();
    const token = crypto.randomUUID();
    tmpDbPath = assertSafeDataPath(path.join(dataDir, `tmp-backup-${token}.db`));
    await exportSqliteBackupToFile(tmpDbPath);

    if (format === "zip") {
      const zipName = `amboai-full-backup-${today}.zip`;
      tmpZipPath = assertSafeDataPath(path.join(dataDir, `tmp-backup-${token}.zip`));
      const uploadsDir = getUploadsDir();
      const rendersDir = getRendersDir();

      await new Promise<void>((resolve, reject) => {
        const out = fs.createWriteStream(tmpZipPath);
        const archive = archiver("zip", { zlib: { level: 5 } });
        out.on("close", () => resolve());
        out.on("error", reject);
        archive.on("error", reject);
        archive.pipe(out);
        archive.file(tmpDbPath, { name: "amboai.db" });
        if (fs.existsSync(uploadsDir)) {
          archive.directory(uploadsDir, "uploads", (entry) => {
            if (
              entry.name.endsWith("audio16k.wav") ||
              entry.name.endsWith("preview_proxy.mp4") ||
              entry.name.endsWith(".extracted.json") ||
              entry.name.startsWith("_chunk_uploads")
            ) {
              return false;
            }
            return entry;
          });
        }
        if (fs.existsSync(rendersDir)) {
          archive.directory(rendersDir, "renders");
        }
        archive.finalize();
      });

      if (searchParams.get("saveToDisk") === "1") {
        const settings = ensureUserAiSettings(user.id);
        const targetDir = settings.mediaExportDir || settings.pdfExportDir;
        if (!targetDir) {
          return NextResponse.json(
            { error: "No save folder configured in Settings." },
            { status: 400 }
          );
        }
        const saved = copyFileToExportDir(targetDir, zipName, tmpZipPath);
        logAuditEvent(user.id, "system_full_backup_saved", zipName);
        return NextResponse.json({ ok: true, ...saved });
      }

      const zipStat = fs.statSync(tmpZipPath);
      const fileStream = fs.createReadStream(tmpZipPath);
      const zipPathToClean = tmpZipPath;
      tmpZipPath = ""; // cleaned on stream close
      fileStream.on("close", () => {
        fs.rmSync(zipPathToClean, { force: true });
      });
      const webStream = new ReadableStream({
        start(controller) {
          fileStream.on("data", (chunk) => controller.enqueue(chunk));
          fileStream.on("end", () => controller.close());
          fileStream.on("error", (e) => controller.error(e));
        },
        cancel() {
          fileStream.destroy();
          fs.rmSync(zipPathToClean, { force: true });
        },
      });

      logAuditEvent(user.id, "system_full_backup_downloaded", zipName);
      return new NextResponse(webStream, {
        status: 200,
        headers: {
          "Content-Type": "application/zip",
          "Content-Length": String(zipStat.size),
          "Content-Disposition": `attachment; filename="${zipName}"`,
          "Cache-Control": "private, no-store",
        },
      });
    }

    const buf = fs.readFileSync(tmpDbPath);
    const fileName = `amboai-backup-${today}.db`;

    if (searchParams.get("saveToDisk") === "1") {
      const settings = ensureUserAiSettings(user.id);
      const targetDir = settings.pdfExportDir || settings.mediaExportDir;
      if (!targetDir) {
        return NextResponse.json(
          { error: "No save folder configured in Settings." },
          { status: 400 }
        );
      }
      const saved = saveBufferToExportDir(targetDir, fileName, buf);
      logAuditEvent(user.id, "system_backup_saved", fileName);
      return NextResponse.json({ ok: true, ...saved });
    }

    logAuditEvent(user.id, "system_backup_downloaded", fileName);
    return new NextResponse(new Uint8Array(buf), {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(buf.length),
        "Content-Disposition": `attachment; filename="${fileName}"`,
        "Cache-Control": "private, no-store",
      },
    });
  } catch (err) {
    return safeErrorResponse(err, "Could not create local backup.");
  } finally {
    if (tmpDbPath && fs.existsSync(tmpDbPath)) {
      fs.rmSync(tmpDbPath, { force: true });
    }
    if (tmpZipPath && fs.existsSync(tmpZipPath)) {
      fs.rmSync(tmpZipPath, { force: true });
    }
  }
}

export async function POST(req: Request) {
  let tmpPath = "";
  let tmpExtractDir = "";
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const origin = req.headers.get("origin");
    if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) {
      return NextResponse.json({ error: "Forbidden origin" }, { status: 403 });
    }

    const rl = checkRateLimit(`restore:${user.id}`, 5, 15 * 60 * 1000);
    if (!rl.allowed) {
      return NextResponse.json(
        { error: `Too many restore attempts. Wait ${rl.retryAfterSec}s.` },
        { status: 429 }
      );
    }

    const formData = await req.formData();
    const file = formData.get("file") as File | null;
    if (!file) {
      return NextResponse.json({ error: "No backup file provided." }, { status: 400 });
    }

    if (file.size < 100 || file.size > MAX_RESTORE_BYTES) {
      return NextResponse.json(
        { error: "Backup file size is invalid or exceeds 2 GB." },
        { status: 400 }
      );
    }

    const buf = Buffer.from(await file.arrayBuffer());
    const dataDir = getDataDir();
    const isSqlite = buf.subarray(0, 16).compare(SQLITE_MAGIC) === 0;
    const isZip = buf.subarray(0, 4).compare(ZIP_MAGIC) === 0;

    if (!isSqlite && !isZip) {
      return NextResponse.json(
        { error: "Invalid backup file: expected an Ambo AI .db or full .zip backup." },
        { status: 400 }
      );
    }

    if (isZip) {
      tmpExtractDir = assertSafeDataPath(path.join(dataDir, `tmp-restore-zip-${crypto.randomUUID()}`));
      fs.mkdirSync(tmpExtractDir, { recursive: true });
      extractZipSafely(buf, tmpExtractDir);

      const candidateDb = path.join(tmpExtractDir, "amboai.db");
      if (!fs.existsSync(candidateDb)) {
        return NextResponse.json(
          { error: "ZIP backup is missing amboai.db at the archive root." },
          { status: 400 }
        );
      }
      const errMsg = validateSqliteFile(candidateDb);
      if (errMsg) {
        return NextResponse.json({ error: errMsg }, { status: 400 });
      }

      await restoreSqliteFromValidatedFile(candidateDb);

      const extractedUploads = path.join(tmpExtractDir, "uploads");
      const extractedRenders = path.join(tmpExtractDir, "renders");
      if (fs.existsSync(extractedUploads)) {
        fs.cpSync(extractedUploads, getUploadsDir(), { recursive: true, force: true });
      }
      if (fs.existsSync(extractedRenders)) {
        fs.cpSync(extractedRenders, getRendersDir(), { recursive: true, force: true });
      }
    } else {
      tmpPath = assertSafeDataPath(path.join(dataDir, `tmp-restore-${crypto.randomUUID()}.db`));
      fs.writeFileSync(tmpPath, buf);
      const errMsg = validateSqliteFile(tmpPath);
      if (errMsg) {
        return NextResponse.json({ error: errMsg }, { status: 400 });
      }
      await restoreSqliteFromValidatedFile(tmpPath);
    }

    // Preserve active cookie session seamlessly if user exists in restored DB
    let requiresSignIn = false;
    const restoredUser = db.select().from(users).where(eq(users.id, user.id)).get();
    if (restoredUser) {
      const cookieStore = await cookies();
      const token = cookieStore.get("ambo_session")?.value;
      if (token) {
        const existingSession = db.select().from(sessions).where(eq(sessions.id, token)).get();
        if (!existingSession) {
          db.insert(sessions)
            .values({
              id: token,
              userId: restoredUser.id,
              expiresAt: Date.now() + 1000 * 60 * 60 * 24 * 30,
              createdAt: Date.now(),
            })
            .onConflictDoNothing()
            .run();
        }
      }
    } else {
      requiresSignIn = true;
    }

    logAuditEvent(restoredUser ? restoredUser.id : null, "system_backup_restored", file.name || "backup");
    return NextResponse.json({
      ok: true,
      requiresSignIn,
      message: isZip
        ? "Full workspace backup (database, media, and clips) restored successfully."
        : "Database backup restored successfully.",
    });
  } catch (err) {
    return safeErrorResponse(err, "Could not restore backup file.");
  } finally {
    if (tmpPath && fs.existsSync(tmpPath)) {
      fs.rmSync(tmpPath, { force: true });
    }
    if (tmpExtractDir && fs.existsSync(tmpExtractDir)) {
      fs.rmSync(tmpExtractDir, { recursive: true, force: true });
    }
  }
}
