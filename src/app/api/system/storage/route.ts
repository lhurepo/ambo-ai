import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { db, ensureDbInitialized, reloadDbForActivePath } from "@/lib/db";
import { clips, generationPrompts, prompts, sermons } from "@/lib/db/schema";
import { getCurrentUser } from "@/lib/auth";
import {
  ensurePythonWorkerEnv,
  isPythonModuleAvailable,
  resolvePythonBin,
} from "@/lib/jobs/pipeline";
import { formatHomeDisplayPath, validateAndResolveExportDir } from "@/lib/local-export";
import {
  getDataDir,
  getDefaultDataDir,
  getPythonVenvDir,
  readStorageConfig,
  writeStorageConfig,
} from "@/lib/paths";
import { logAuditEvent, safeErrorResponse } from "@/lib/security";

const globalForPySetup = globalThis as unknown as {
  __amboPySetupStatus?: {
    running: boolean;
    message: string;
    error: string | null;
    done: boolean;
  };
};

function dirSizeBytes(dirPath: string): { totalBytes: number; tempBytes: number } {
  if (!fs.existsSync(dirPath)) return { totalBytes: 0, tempBytes: 0 };
  let totalBytes = 0;
  let tempBytes = 0;

  const walk = (cur: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        try {
          const st = fs.statSync(full);
          totalBytes += st.size;
          if (
            ent.name.startsWith("tmp-") ||
            ent.name.endsWith("-tmp.zip") ||
            ent.name.endsWith(".extracted.json") ||
            ent.name.endsWith(".pre-restore.bak") ||
            ent.name === "audio16k.wav" ||
            ent.name === "preview_proxy.mp4" ||
            cur.includes(`${path.sep}_chunk_uploads`)
          ) {
            tempBytes += st.size;
          }
        } catch {}
      }
    }
  };

  walk(dirPath);
  return { totalBytes, tempBytes };
}

function getFreeBytesForDir(targetDir: string): number {
  try {
    const stat = fs.statfsSync(targetDir);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return 0;
  }
}

export async function GET() {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    ensureDbInitialized();

    const dataDir = getDataDir();
    const defaultDataDir = getDefaultDataDir();
    const cfg = readStorageConfig();

    let databaseBytes = 0;
    for (const f of ["amboai.db", "amboai.db-wal", "amboai.db-shm"]) {
      const p = path.join(dataDir, f);
      if (fs.existsSync(p)) {
        try {
          databaseBytes += fs.statSync(p).size;
        } catch {}
      }
    }

    const uploadsStats = dirSizeBytes(path.join(dataDir, "uploads"));
    const rendersStats = dirSizeBytes(path.join(dataDir, "renders"));

    let rootTempBytes = 0;
    try {
      for (const name of fs.readdirSync(dataDir)) {
        if (name.startsWith("tmp-") || name.endsWith(".pre-restore.bak")) {
          const p = path.join(dataDir, name);
          if (fs.statSync(p).isFile()) {
            rootTempBytes += fs.statSync(p).size;
          }
        }
      }
    } catch {}

    const tempCacheBytes = rootTempBytes + uploadsStats.tempBytes + rendersStats.tempBytes;
    const uploadsBytes = Math.max(0, uploadsStats.totalBytes - uploadsStats.tempBytes);
    const rendersBytes = Math.max(0, rendersStats.totalBytes - rendersStats.tempBytes);
    const totalBytes = databaseBytes + uploadsStats.totalBytes + rendersStats.totalBytes + rootTempBytes;
    const diskFreeBytes = getFreeBytesForDir(dataDir);

    const sermonRows = db.select({ id: sermons.id }).from(sermons).all();
    const clipRows = db.select({ id: clips.id, renderStatus: clips.renderStatus }).from(clips).all();
    const customPromptsCount =
      db.select({ id: generationPrompts.id }).from(generationPrompts).all().length +
      db.select({ id: prompts.id, isBuiltin: prompts.isBuiltin }).from(prompts).all().filter((p) => p.isBuiltin === 0).length;

    const whisperReady = isPythonModuleAvailable("faster_whisper");

    return NextResponse.json({
      dataDir,
      displayDataDir: formatHomeDisplayPath(dataDir),
      defaultDataDir,
      displayDefaultDataDir: formatHomeDisplayPath(defaultDataDir),
      isCustomLocation: Boolean(cfg.customDataDir && path.resolve(cfg.customDataDir) !== path.resolve(defaultDataDir)),
      usage: {
        databaseBytes,
        uploadsBytes,
        rendersBytes,
        tempCacheBytes,
        totalBytes,
      },
      diskFreeBytes,
      counts: {
        sermons: sermonRows.length,
        clips: clipRows.length,
        renderedClips: clipRows.filter((c) => c.renderStatus === "completed").length,
        customPrompts: customPromptsCount,
      },
      pythonWorker: {
        whisperReady,
        venvDir: getPythonVenvDir(),
        pythonBin: resolvePythonBin("faster_whisper"),
        setupStatus: globalForPySetup.__amboPySetupStatus || null,
      },
    });
  } catch (err) {
    return safeErrorResponse(err, "Could not inspect local storage.");
  }
}

function cleanTempFilesInDir(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let freed = 0;

  const walk = (cur: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        if (
          ent.name.startsWith("tmp-") ||
          ent.name.endsWith("-tmp.zip") ||
          ent.name.endsWith(".extracted.json") ||
          ent.name.endsWith(".pre-restore.bak") ||
          ent.name === "audio16k.wav" ||
          ent.name === "preview_proxy.mp4" ||
          cur.includes(`${path.sep}_chunk_uploads`)
        ) {
          try {
            const sz = fs.statSync(full).size;
            fs.rmSync(full, { force: true });
            freed += sz;
          } catch {}
        }
      }
    }
  };

  walk(dirPath);
  return freed;
}

function moveDataDirectoryContents(srcDir: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const item of ["amboai.db", "amboai.db-wal", "amboai.db-shm", ".secret.key"]) {
    const s = path.join(srcDir, item);
    const d = path.join(destDir, item);
    if (fs.existsSync(s)) {
      fs.copyFileSync(s, d);
    }
  }
  for (const folder of ["uploads", "renders"]) {
    const s = path.join(srcDir, folder);
    const d = path.join(destDir, folder);
    if (fs.existsSync(s)) {
      fs.cpSync(s, d, { recursive: true, force: true });
    }
  }
}

export async function POST(req: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    ensureDbInitialized();

    const body = await req.json().catch(() => ({}));
    const action = String(body.action || "");

    if (action === "clean_cache") {
      const dataDir = getDataDir();
      const freedBytes = cleanTempFilesInDir(dataDir);
      logAuditEvent(user.id, "storage_cache_cleaned", String(freedBytes));
      return NextResponse.json({ ok: true, freedBytes });
    }

    if (action === "move_storage") {
      const rawDir = String(body.targetDir || "").trim();
      if (!rawDir) {
        return NextResponse.json({ error: "Target folder path is required." }, { status: 400 });
      }
      const { absDir, displayDir } = validateAndResolveExportDir(rawDir);
      const currentDir = path.resolve(getDataDir());
      const targetDataDir =
        path.basename(absDir).toLowerCase() === "ambo-ai-data"
          ? absDir
          : path.join(absDir, "Ambo-AI-Data");

      if (path.resolve(targetDataDir) === currentDir) {
        return NextResponse.json({ ok: true, dataDir: targetDataDir, displayDataDir: displayDir });
      }

      // Checkpoint current DB before copying
      reloadDbForActivePath();
      moveDataDirectoryContents(currentDir, targetDataDir);
      writeStorageConfig({ customDataDir: targetDataDir });
      reloadDbForActivePath();

      logAuditEvent(user.id, "storage_moved", targetDataDir);
      return NextResponse.json({
        ok: true,
        dataDir: targetDataDir,
        displayDataDir: formatHomeDisplayPath(targetDataDir),
      });
    }

    if (action === "reset_default_location") {
      const currentDir = path.resolve(getDataDir());
      const defaultDir = path.resolve(getDefaultDataDir());
      if (currentDir !== defaultDir) {
        reloadDbForActivePath();
        moveDataDirectoryContents(currentDir, defaultDir);
        writeStorageConfig({});
        reloadDbForActivePath();
      } else {
        writeStorageConfig({});
      }
      logAuditEvent(user.id, "storage_reset_default", defaultDir);
      return NextResponse.json({
        ok: true,
        dataDir: defaultDir,
        displayDataDir: formatHomeDisplayPath(defaultDir),
      });
    }

    if (action === "setup_python_worker") {
      if (globalForPySetup.__amboPySetupStatus?.running) {
        return NextResponse.json({ ok: true, status: globalForPySetup.__amboPySetupStatus });
      }
      globalForPySetup.__amboPySetupStatus = {
        running: true,
        message: "Starting Python transcription engine setup...",
        error: null,
        done: false,
      };
      void ensurePythonWorkerEnv("faster_whisper", (msg) => {
        globalForPySetup.__amboPySetupStatus = {
          running: true,
          message: msg,
          error: null,
          done: false,
        };
      })
        .then(() => {
          globalForPySetup.__amboPySetupStatus = {
            running: false,
            message: "Transcription engine ready!",
            error: null,
            done: true,
          };
        })
        .catch((err) => {
          globalForPySetup.__amboPySetupStatus = {
            running: false,
            message: "Setup failed",
            error: err instanceof Error ? err.message : String(err),
            done: false,
          };
        });

      return NextResponse.json({ ok: true, started: true });
    }

    return NextResponse.json({ error: "Unsupported storage action." }, { status: 400 });
  } catch (err) {
    return safeErrorResponse(err, "Storage action failed.");
  }
}
