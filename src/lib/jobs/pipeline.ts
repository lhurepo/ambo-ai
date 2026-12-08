import { EventEmitter } from "events";
import { spawn, spawnSync } from "child_process";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { eq, inArray } from "drizzle-orm";
import { db, ensureDbInitialized } from "../db";
import { aiSettings, clips, sermonAssets, sermons } from "../db/schema";
import { generateAllSermonResources } from "../ai/generators";
import { getEffectiveGenerationPrompts } from "../ai/default-generation-prompts";
import type { LlmConfig } from "../ai/provider";
import {
  getBundledBinDirs,
  resolveFfmpegBin,
  resolveFfprobeBin,
  withLocalBinPath,
} from "../env-path";
import {
  getAppRootDir,
  getBrandGardenDir,
  getFontsDir,
  getModelsDir,
  getPythonVenvBin,
  getPythonVenvDir,
  getPythonWorkerScriptsDir,
  getRendersDir,
  getUploadsDir,
  resolveStoredDataFilePath,
} from "../paths";
import { decryptSecret, assertSafeDataPath, assertSafeMediaReadPath } from "../security";
import { classifyRenderError } from "../render-errors";
import type {
  AudioSignalsData,
  CaptionSettings,
  ClipFocusPoint,
  ClipTrackData,
  ClipTrackingMode,
  ClipZoomLevel,
  FaceTrackData,
  LlmProvider,
  TranscriptSegment,
} from "../types";
import { DEFAULT_CAPTION_SETTINGS } from "../types";

const globalForBus = globalThis as unknown as {
  __amboJobBus?: EventEmitter;
  __amboRunningJobs?: Set<string>;
  __amboResumedOnce?: boolean;
  __amboPythonSetupPromise?: Promise<string>;
  __amboClipRenderQueue?: string[];
  __amboClipRenderActive?: Set<string>;
};

export const jobBus = globalForBus.__amboJobBus || new EventEmitter();
jobBus.setMaxListeners(100);
globalForBus.__amboJobBus = jobBus;

const runningJobs = globalForBus.__amboRunningJobs || new Set<string>();
globalForBus.__amboRunningJobs = runningJobs;

const clipRenderQueue = globalForBus.__amboClipRenderQueue || [];
globalForBus.__amboClipRenderQueue = clipRenderQueue;

const clipRenderActive = globalForBus.__amboClipRenderActive || new Set<string>();
globalForBus.__amboClipRenderActive = clipRenderActive;

function buildWorkerEnv(): NodeJS.ProcessEnv {
  const base = withLocalBinPath();
  const bundledDirs = getBundledBinDirs();
  return {
    ...base,
    AMBO_BRAND_DIR: getBrandGardenDir(),
    AMBO_MODELS_DIR: getModelsDir(),
    ...(bundledDirs[0] ? { AMBO_BIN_DIR: bundledDirs[0] } : {}),
  };
}

function getLegacyVenvBin(): string {
  const root = getAppRootDir();
  return process.platform === "win32"
    ? path.join(root, "python-worker", ".venv", "Scripts", "python.exe")
    : path.join(root, "python-worker", ".venv", "bin", "python");
}

interface PythonCandidate {
  cmd: string;
  preArgs: string[];
  major: number;
  minor: number;
}

function probePythonVersion(
  cmd: string,
  preArgs: string[],
  env: NodeJS.ProcessEnv
): { major: number; minor: number } | null {
  try {
    if (path.isAbsolute(cmd) && !fs.existsSync(cmd)) return null;
    const res = spawnSync(
      cmd,
      [...preArgs, "-c", "import sys; print(f'{sys.version_info[0]}.{sys.version_info[1]}')"],
      { env, encoding: "utf8", timeout: 4000 }
    );
    if (res.status !== 0) return null;
    const match = (res.stdout || "").trim().match(/^(\d+)\.(\d+)$/);
    if (!match) return null;
    return { major: Number(match[1]), minor: Number(match[2]) };
  } catch {
    return null;
  }
}

function isPreferredPythonVersion(major: number, minor: number): boolean {
  // faster-whisper's onnxruntime & av wheels support Python 3.11–3.14 on macOS/Windows/Linux
  return major === 3 && minor >= 11 && minor <= 14;
}

function getSystemPythonCandidate(): PythonCandidate | null {
  const env = buildWorkerEnv();
  const specs: Array<{ cmd: string; preArgs: string[] }> =
    process.platform === "win32"
      ? [
          { cmd: "py", preArgs: ["-3.12"] },
          { cmd: "py", preArgs: ["-3.13"] },
          { cmd: "py", preArgs: ["-3.11"] },
          { cmd: "py", preArgs: ["-3.14"] },
          { cmd: "python", preArgs: [] },
          { cmd: "python3", preArgs: [] },
          { cmd: "py", preArgs: ["-3"] },
        ]
      : [
          { cmd: "python3.12", preArgs: [] },
          { cmd: "python3.13", preArgs: [] },
          { cmd: "python3.11", preArgs: [] },
          { cmd: "python3.14", preArgs: [] },
          { cmd: "/opt/homebrew/bin/python3.12", preArgs: [] },
          { cmd: "/opt/homebrew/bin/python3.13", preArgs: [] },
          { cmd: "/opt/homebrew/bin/python3.11", preArgs: [] },
          { cmd: "/opt/homebrew/bin/python3.14", preArgs: [] },
          { cmd: "/opt/homebrew/opt/python@3.12/libexec/bin/python", preArgs: [] },
          { cmd: "/opt/homebrew/opt/python@3.13/libexec/bin/python", preArgs: [] },
          { cmd: "/opt/homebrew/opt/python@3.11/libexec/bin/python", preArgs: [] },
          { cmd: "/usr/local/bin/python3.12", preArgs: [] },
          { cmd: "/usr/local/bin/python3.13", preArgs: [] },
          { cmd: "/usr/local/bin/python3.11", preArgs: [] },
          { cmd: "python3", preArgs: [] },
          { cmd: "/opt/homebrew/bin/python3", preArgs: [] },
          { cmd: "/usr/local/bin/python3", preArgs: [] },
          { cmd: "python", preArgs: [] },
        ];

  let fallback: PythonCandidate | null = null;
  for (const spec of specs) {
    const ver = probePythonVersion(spec.cmd, spec.preArgs, env);
    if (!ver || ver.major !== 3) continue;
    const candidate: PythonCandidate = { ...spec, ...ver };
    if (isPreferredPythonVersion(ver.major, ver.minor)) {
      return candidate;
    }
    if (!fallback) {
      fallback = candidate;
    }
  }
  return fallback;
}

export function resolvePythonBin(requiredModule?: string): string {
  const env = buildWorkerEnv();
  const candidates = [
    getPythonVenvBin(),
    getLegacyVenvBin(),
    ...(process.platform === "win32" ? ["python", "python3"] : ["python3", "python"]),
  ];

  const seen = new Set<string>();
  for (const cand of candidates) {
    if (!cand || seen.has(cand)) continue;
    seen.add(cand);
    if (path.isAbsolute(cand) && !fs.existsSync(cand)) continue;
    const probeCode = requiredModule ? `import ${requiredModule}` : "import sys";
    const check = spawnSync(cand, ["-c", probeCode], { env, timeout: 5000 });
    if (check.status === 0) return cand;
  }

  // Second pass without module check
  for (const cand of candidates) {
    if (path.isAbsolute(cand) && !fs.existsSync(cand)) continue;
    const check = spawnSync(cand, ["-c", "import sys"], { env, timeout: 4000 });
    if (check.status === 0) return cand;
  }

  return getPythonVenvBin();
}

export function isPythonModuleAvailable(moduleName: string): boolean {
  const pyBin = resolvePythonBin(moduleName);
  if (path.isAbsolute(pyBin) && !fs.existsSync(pyBin)) return false;
  const check = spawnSync(pyBin, ["-c", `import ${moduleName}`], {
    env: buildWorkerEnv(),
    timeout: 6000,
  });
  return check.status === 0;
}

export async function ensurePythonWorkerEnv(
  requiredModule?: string,
  onStatus?: (msg: string) => void
): Promise<string> {
  if (requiredModule && isPythonModuleAvailable(requiredModule)) {
    return resolvePythonBin(requiredModule);
  }
  if (!requiredModule && isPythonModuleAvailable("faster_whisper")) {
    return resolvePythonBin("faster_whisper");
  }

  if (globalForBus.__amboPythonSetupPromise) {
    return globalForBus.__amboPythonSetupPromise;
  }

  globalForBus.__amboPythonSetupPromise = (async () => {
    const sysPy = getSystemPythonCandidate();
    if (!sysPy) {
      throw new Error(
        "Python 3 was not found on this computer. Install Python 3 (e.g. brew install python) to run local transcription and video processing."
      );
    }

    const scriptsDir = getPythonWorkerScriptsDir();
    const reqPath = path.join(scriptsDir, "requirements.txt");
    if (!fs.existsSync(reqPath)) {
      throw new Error(`Python requirements file missing at ${reqPath}`);
    }

    const venvDir = getPythonVenvDir();
    const venvPy = getPythonVenvBin();
    const env = buildWorkerEnv();

    onStatus?.("Preparing local Python transcription & video tools (one-time setup)...");

    if (fs.existsSync(venvPy)) {
      const existingVer = probePythonVersion(venvPy, [], env);
      if (
        existingVer &&
        !isPreferredPythonVersion(existingVer.major, existingVer.minor) &&
        isPreferredPythonVersion(sysPy.major, sysPy.minor)
      ) {
        fs.rmSync(venvDir, { recursive: true, force: true });
      }
    }

    if (!fs.existsSync(venvPy)) {
      fs.mkdirSync(path.dirname(venvDir), { recursive: true });
      await runCommand(sysPy.cmd, [...sysPy.preArgs, "-m", "venv", venvDir], env);
    }

    onStatus?.(
      `Installing local AI transcription packages (Python ${sysPy.major}.${sysPy.minor})...`
    );
    await runCommand(venvPy, ["-m", "pip", "install", "--upgrade", "pip"], env).catch(() => {});

    try {
      await runCommand(venvPy, ["-m", "pip", "install", "-r", reqPath], env);
    } catch (batchErr) {
      // Fallback: install packages one by one so a wheel conflict in one optional package
      // never blocks yt-dlp, OpenCV clip rendering, or document extraction.
      const lines = fs
        .readFileSync(reqPath, "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"));
      for (const spec of lines) {
        await runCommand(venvPy, ["-m", "pip", "install", spec], env).catch(() => {});
      }

      const verifyMod = requiredModule || "faster_whisper";
      const modCheck = spawnSync(venvPy, ["-c", `import ${verifyMod}`], {
        env,
        encoding: "utf8",
        timeout: 6000,
      });
      if (modCheck.status !== 0) {
        const hint =
          !isPreferredPythonVersion(sysPy.major, sysPy.minor)
            ? ` Detected Python ${sysPy.major}.${sysPy.minor}; please install Python 3.12 (e.g. brew install python@3.12) and retry.`
            : "";
        throw new Error(
          `Could not install required Python module "${verifyMod}".${hint} Details: ${
            batchErr instanceof Error ? batchErr.message : String(batchErr)
          }`
        );
      }
    }

    return venvPy;
  })();

  try {
    return await globalForBus.__amboPythonSetupPromise;
  } finally {
    globalForBus.__amboPythonSetupPromise = undefined;
  }
}

export function emitSermonEvent(sermonId: string, payload: Record<string, unknown>) {
  jobBus.emit(`sermon:${sermonId}`, payload);
  jobBus.emit("sermons:all", { sermonId, ...payload });
}

function updateSermonProgress(
  sermonId: string,
  fields: Partial<{
    status: string;
    progress: number;
    progressMessage: string;
    errorMessage: string | null;
    durationSec: number;
    isVideo: number;
    thumbnailPath: string | null;
    transcriptText: string | null;
    segmentsJson: string | null;
    faceTrackJson: string | null;
    audioSignalsJson: string | null;
    manuscriptText: string | null;
    topic: string;
    title: string;
    speaker: string;
    mediaPath: string | null;
    mediaMime: string | null;
    mediaFileName: string | null;
  }>
) {
  const now = Date.now();
  db.update(sermons)
    .set({ ...fields, updatedAt: now })
    .where(eq(sermons.id, sermonId))
    .run();

  emitSermonEvent(sermonId, {
    type: "status",
    status: fields.status,
    progress: fields.progress,
    progressMessage: fields.progressMessage,
    errorMessage: fields.errorMessage,
  });
}

function formatUserFriendlyPipelineError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || "Unknown processing error");
  console.error("[Pipeline] Sermon processing failure:", raw);
  const lower = raw.toLowerCase();
  if (
    lower.includes("external drive") ||
    lower.includes("linked media file is unavailable") ||
    lower.includes("enoent") ||
    lower.includes("no such file or directory")
  ) {
    return "Media file could not be read. If it is on an external drive, reconnect the drive or re-link the file and click Retry processing.";
  }
  if (lower.includes("eio") || lower.includes("input/output error")) {
    return "Disk or external drive read error (I/O). Check the drive connection and click Retry processing.";
  }
  if (lower.includes("enospc") || lower.includes("no space left on device")) {
    return "Not enough free disk space to complete processing. Free up space or move Ambo AI storage in Settings.";
  }
  if (lower.includes("timed out") || lower.includes("stalled")) {
    return "Processing timed out waiting on media data. Make sure your drive stays connected and awake, then click Retry processing.";
  }
  if (
    lower.includes("invalid data found") ||
    lower.includes("moov atom not found") ||
    lower.includes("could not find codec")
  ) {
    return "This video or audio file appears incomplete or uses an unreadable container/codec.";
  }
  const clean = raw.replace(/\s+/g, " ").trim();
  return clean.length > 240 ? `${clean.slice(0, 237)}...` : clean || "Processing failed.";
}

function killChildSafely(child: ReturnType<typeof spawn>) {
  try {
    child.kill("SIGTERM");
  } catch {}
  const forceTimer = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {}
  }, 3000);
  forceTimer.unref?.();
}

function runCommand(
  cmd: string,
  args: string[],
  customEnv?: NodeJS.ProcessEnv,
  timeoutMs?: number
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env: customEnv || buildWorkerEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer =
      timeoutMs && timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return;
            settled = true;
            killChildSafely(child);
            reject(new Error(`${path.basename(cmd)} timed out after ${Math.round(timeoutMs / 1000)}s`));
          }, timeoutMs)
        : null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
    };

    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${cmd} exited ${code}: ${stderr.slice(-1400)}`));
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
  });
}

interface MediaProbeResult {
  durationSec: number;
  isVideo: boolean;
  vcodec: string;
  pixFmt: string;
  width: number;
  height: number;
  needsBrowserProxy: boolean;
}

const BROWSER_SAFE_VCODECS = new Set(["h264", "vp8", "vp9", "av1"]);
const PROXY_CONTAINER_EXTS = new Set([".mkv", ".avi", ".mxf", ".mts", ".m2ts"]);

async function probeMedia(mediaPath: string): Promise<MediaProbeResult> {
  const ext = path.extname(mediaPath).toLowerCase();
  try {
    const { stdout } = await runCommand(
      resolveFfprobeBin(),
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration:stream=codec_type,codec_name,pix_fmt,width,height",
        "-of",
        "json",
        mediaPath,
      ],
      undefined,
      30_000
    );
    const parsed = JSON.parse(stdout);
    const durationSec = Math.round(Number(parsed?.format?.duration || 0));
    const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
    const videoStream = streams.find((s: { codec_type?: string }) => s.codec_type === "video") as
      | { codec_name?: string; pix_fmt?: string; width?: number; height?: number }
      | undefined;
    const isVideo = Boolean(videoStream);
    const vcodec = (videoStream?.codec_name || "").toLowerCase();
    const pixFmt = (videoStream?.pix_fmt || "").toLowerCase();
    const width = Number(videoStream?.width || 0);
    const height = Number(videoStream?.height || 0);
    const needsBrowserProxy =
      isVideo &&
      (!BROWSER_SAFE_VCODECS.has(vcodec) ||
        /10le|10be|12le|12be|422|444/i.test(pixFmt) ||
        PROXY_CONTAINER_EXTS.has(ext));
    return { durationSec, isVideo, vcodec, pixFmt, width, height, needsBrowserProxy };
  } catch {
    // Fallback to ffmpeg -i when ffprobe cannot run (e.g. Apple Silicon without Rosetta 2)
    const probe = spawnSync(resolveFfmpegBin(), ["-hide_banner", "-i", mediaPath], {
      env: buildWorkerEnv(),
      encoding: "utf8",
      timeout: 15_000,
    });
    const out = `${probe.stdout || ""}\n${probe.stderr || ""}`;
    const durMatch = out.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    let durationSec = 0;
    if (durMatch) {
      durationSec = Math.round(
        Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3])
      );
    }
    const isVideo = /Stream\s+#\d+:\d+[^:]*:\s*Video:/i.test(out);
    if (!durMatch && probe.error) {
      throw probe.error;
    }
    return {
      durationSec,
      isVideo,
      vcodec: "",
      pixFmt: "",
      width: 0,
      height: 0,
      needsBrowserProxy: isVideo && PROXY_CONTAINER_EXTS.has(ext),
    };
  }
}

async function generatePreviewProxy(
  mediaPath: string,
  proxyOutPath: string,
  durationSec: number,
  onProgress?: (pct: number) => void
): Promise<void> {
  const tmpProxy = `${proxyOutPath}.tmp.mp4`;
  const vf = "scale='min(960,iw)':-2:flags=fast_bilinear,format=yuv420p";

  const attemptEncode = async (videoCodecArgs: string[]) => {
    await runFfmpegWithProgress(
      [
        "-y",
        "-i",
        mediaPath,
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
        "-vf",
        vf,
        ...videoCodecArgs,
        "-c:a",
        "aac",
        "-ac",
        "2",
        "-ar",
        "44100",
        "-b:a",
        "96k",
        "-movflags",
        "+faststart",
        tmpProxy,
      ],
      durationSec,
      (pct) => onProgress?.(pct)
    );
  };

  try {
    if (process.platform === "darwin") {
      try {
        await attemptEncode(["-c:v", "h264_videotoolbox", "-b:v", "900k"]);
      } catch {
        await attemptEncode(["-c:v", "libx264", "-preset", "ultrafast", "-crf", "28"]);
      }
    } else {
      await attemptEncode(["-c:v", "libx264", "-preset", "ultrafast", "-crf", "28"]);
    }
    fs.renameSync(tmpProxy, proxyOutPath);
  } catch (err) {
    fs.rmSync(tmpProxy, { force: true });
    throw err;
  }
}

export async function extractDocumentText(filePath: string): Promise<string> {
  const ext = path.extname(filePath).toLowerCase();
  if ([".txt", ".md", ".csv", ".tsv"].includes(ext)) {
    return fs.readFileSync(filePath, "utf8").replace(/\n{3,}/g, "\n\n").trim();
  }
  const pyBin = await ensurePythonWorkerEnv(ext === ".pdf" ? "pypdf" : ext === ".docx" ? "docx" : undefined);
  const extractScript = path.join(getPythonWorkerScriptsDir(), "extract_doc.py");
  const outJson = `${filePath}.extracted.json`;
  await runCommand(pyBin, [extractScript, "--input", filePath, "--output", outJson]);
  const data = JSON.parse(fs.readFileSync(outJson, "utf8"));
  fs.unlinkSync(outJson);
  return data.text || "";
}

function runFfmpegWithProgress(
  args: string[],
  durationSec: number,
  onProgress: (pct: number) => void,
  inactivityTimeoutMs = 10 * 60 * 1000
): Promise<void> {
  return new Promise((resolve, reject) => {
    const ffmpegBin = resolveFfmpegBin();
    const child = spawn(
      ffmpegBin,
      ["-progress", "pipe:1", "-nostats", ...args],
      { env: buildWorkerEnv(), stdio: ["ignore", "pipe", "pipe"] }
    );
    let errBuf = "";
    let lineBuf = "";
    let lastPct = -1;
    let settled = false;
    let watchdog: ReturnType<typeof setTimeout> | null = null;

    const resetWatchdog = () => {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        if (settled) return;
        settled = true;
        killChildSafely(child);
        reject(new Error("FFmpeg stalled without output (timed out)."));
      }, inactivityTimeoutMs);
    };
    resetWatchdog();

    const cleanup = () => {
      if (watchdog) clearTimeout(watchdog);
    };

    child.stdout.on("data", (chunk) => {
      resetWatchdog();
      lineBuf += chunk.toString();
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() || "";
      for (const line of lines) {
        const m = line.match(/^(?:out_time_us|out_time_ms)=(\d+)$/);
        if (m && durationSec > 0) {
          const sec = Number(m[1]) / 1_000_000;
          const pct = Math.max(1, Math.min(99, Math.round((sec / durationSec) * 100)));
          if (pct > lastPct) {
            lastPct = pct;
            onProgress(pct);
          }
        }
      }
    });
    child.stderr.on("data", (d) => {
      resetWatchdog();
      errBuf += d.toString();
      if (errBuf.length > 4000) errBuf = errBuf.slice(-2000);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${errBuf.slice(-500)}`));
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
  });
}

function runJsonProgressCommand(
  cmd: string,
  args: string[],
  onProgress: (pct: number, msg: string) => void,
  errorLabel: string,
  defaultProgressMsg: string,
  inactivityTimeoutMs = 10 * 60 * 1000
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: buildWorkerEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let errBuf = "";
    let lineBuf = "";
    let settled = false;
    let watchdog: ReturnType<typeof setTimeout> | null = null;

    const resetWatchdog = () => {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        if (settled) return;
        settled = true;
        killChildSafely(child);
        reject(new Error(`${errorLabel} timed out (no progress for ${Math.round(inactivityTimeoutMs / 60000)}m)`));
      }, inactivityTimeoutMs);
    };
    resetWatchdog();

    const cleanup = () => {
      if (watchdog) clearTimeout(watchdog);
    };

    child.stdout.on("data", (chunk) => {
      resetWatchdog();
      lineBuf += chunk.toString();
      const lines = lineBuf.split("\n");
      lineBuf = lines.pop() || "";
      for (const line of lines) {
        try {
          const msg = JSON.parse(line);
          if (msg.type === "progress") {
            onProgress(Number(msg.percent || 10), msg.message || defaultProgressMsg);
          }
        } catch {}
      }
    });
    child.stderr.on("data", (d) => {
      resetWatchdog();
      errBuf += d.toString();
      if (errBuf.length > 4000) errBuf = errBuf.slice(-2000);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code !== 0) {
        return reject(new Error(`${errorLabel} (${code}): ${errBuf.slice(-400)}`));
      }
      resolve();
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
  });
}

async function runWhisper(
  pyBin: string,
  inputPath: string,
  modelSize: string,
  language: string,
  outJson: string,
  onProgress: (pct: number, msg: string) => void
): Promise<{ text: string; duration: number; segments: TranscriptSegment[] }> {
  const transcribeScript = path.join(getPythonWorkerScriptsDir(), "transcribe.py");
  await runJsonProgressCommand(
    pyBin,
    [
      transcribeScript,
      "--input",
      inputPath,
      "--model",
      modelSize || "base",
      "--language",
      language || "auto",
      "--output",
      outJson,
    ],
    onProgress,
    "faster-whisper failed",
    "Transcribing..."
  );
  return JSON.parse(fs.readFileSync(outJson, "utf8"));
}

async function runAudioAnalysis(
  pyBin: string,
  wavPath: string,
  transcriptJsonPath: string,
  outJson: string,
  waveformOut: string,
  onProgress: (pct: number, msg: string) => void
): Promise<AudioSignalsData | null> {
  const analyzeScript = path.join(getPythonWorkerScriptsDir(), "analyze_audio.py");
  await runJsonProgressCommand(
    pyBin,
    [
      analyzeScript,
      "--wav",
      wavPath,
      "--transcript-json",
      transcriptJsonPath,
      "--output",
      outJson,
      "--waveform-out",
      waveformOut,
    ],
    onProgress,
    "audio analysis failed",
    "Analyzing audience reactions..."
  );
  if (!fs.existsSync(outJson)) return null;
  return JSON.parse(fs.readFileSync(outJson, "utf8")) as AudioSignalsData;
}

function getUserLlmConfig(userId: string): {
  llm: LlmConfig;
  whisperModel: string;
  whisperLanguage: string;
  captionDefaults: CaptionSettings;
} {
  const row = db.select().from(aiSettings).where(eq(aiSettings.userId, userId)).get();
  if (!row) {
    return {
      llm: { provider: "offline", apiKey: "", baseUrl: "", model: "" },
      whisperModel: "base",
      whisperLanguage: "auto",
      captionDefaults: DEFAULT_CAPTION_SETTINGS,
    };
  }
  let captionDefaults = DEFAULT_CAPTION_SETTINGS;
  try {
    captionDefaults = { ...DEFAULT_CAPTION_SETTINGS, ...JSON.parse(row.defaultCaptionSettingsJson || "{}") };
  } catch {}
  const rawProvider = row.llmProvider || "offline";
  const normalizedProvider = rawProvider === "claude_web" ? "claude_cli" : rawProvider;
  return {
    llm: {
      provider: normalizedProvider as LlmProvider,
      apiKey: decryptSecret(row.apiKey || ""),
      baseUrl: normalizedProvider === "claude_cli" && rawProvider === "claude_web" ? "" : row.baseUrl || "",
      model: normalizedProvider === "claude_cli" && rawProvider === "claude_web" ? "sonnet" : row.model || "",
    },
    whisperModel: row.whisperModel || "base",
    whisperLanguage: row.whisperLanguage || "auto",
    captionDefaults,
  };
}

function runYoutubeDownload(
  pyBin: string,
  youtubeUrl: string,
  outDir: string,
  metaOut: string,
  onProgress: (pct: number, msg: string) => void
): Promise<{
  title: string;
  uploader: string;
  duration: number;
  output_path: string;
  file_name: string;
}> {
  const youtubeScript = path.join(getPythonWorkerScriptsDir(), "download_youtube.py");
  return new Promise((resolve, reject) => {
    const child = spawn(
      pyBin,
      [youtubeScript, "--url", youtubeUrl, "--out-dir", outDir, "--meta-out", metaOut],
      { env: buildWorkerEnv(), stdio: ["ignore", "pipe", "pipe"] }
    );
    let stderr = "";
    let lineBuf = "";
    child.stdout.on("data", (chunk) => {
      lineBuf += chunk.toString();
      const lines = lineBuf.split("\n");
      lineBuf = lines.pop() || "";
      for (const line of lines) {
        try {
          const msg = JSON.parse(line);
          if (msg.type === "progress") {
            onProgress(Number(msg.percent || 5), msg.message || "Downloading from YouTube...");
          }
        } catch {}
      }
    });
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => {
      if (code !== 0) {
        return reject(new Error(`YouTube download failed (${code}): ${stderr.slice(-400)}`));
      }
      try {
        resolve(JSON.parse(fs.readFileSync(metaOut, "utf8")));
      } catch (e) {
        reject(e);
      }
    });
    child.on("error", reject);
  });
}

export function resumeInterruptedJobs() {
  if (globalForBus.__amboResumedOnce) return;
  globalForBus.__amboResumedOnce = true;

  try {
    ensureDbInitialized();
    const now = Date.now();
    // Reset any clips stuck in "rendering" or "queued" from an unexpected shutdown
    db.update(clips)
      .set({ renderStatus: "pending", updatedAt: now })
      .where(inArray(clips.renderStatus, ["rendering", "queued"]))
      .run();

    const activeSermons = db
      .select({ id: sermons.id })
      .from(sermons)
      .where(inArray(sermons.status, ["queued", "uploading", "transcribing", "generating", "processing_clips"]))
      .all();

    for (const s of activeSermons) {
      startSermonPipeline(s.id);
    }
  } catch (err) {
    console.warn("[Pipeline] Could not resume interrupted jobs:", err);
  }
}

export function startSermonPipeline(sermonId: string) {
  ensureDbInitialized();
  if (runningJobs.has(sermonId)) return;
  runningJobs.add(sermonId);

  (async () => {
    try {
      let sermon = db.select().from(sermons).where(eq(sermons.id, sermonId)).get();
      if (!sermon) return;

      const { llm, whisperModel, whisperLanguage, captionDefaults } = getUserLlmConfig(sermon.userId);
      const userPrompts = getEffectiveGenerationPrompts(sermon.userId);
      const workDir = getUploadsDir(sermonId);
      fs.mkdirSync(workDir, { recursive: true });

      let segments: TranscriptSegment[] = [];
      try {
        segments = sermon.segmentsJson ? JSON.parse(sermon.segmentsJson) : [];
      } catch {}
      let transcriptText = sermon.transcriptText || "";
      let manuscriptText = sermon.manuscriptText || "";
      let durationSec = sermon.durationSec || 0;

      const resolvedMediaPath = resolveStoredDataFilePath(sermon.mediaPath);
      const resolvedManuscriptPath = resolveStoredDataFilePath(sermon.manuscriptPath);

      // 0. Download YouTube media if requested and not yet on disk
      if (sermon.youtubeUrl && (!resolvedMediaPath || !fs.existsSync(resolvedMediaPath))) {
        const metaOut = path.join(workDir, "youtube_meta.json");
        updateSermonProgress(sermonId, {
          status: "transcribing",
          progress: 3,
          progressMessage: "Preparing YouTube downloader...",
        });
        const ytPy = await ensurePythonWorkerEnv("yt_dlp", (msg) => {
          updateSermonProgress(sermonId, {
            status: "transcribing",
            progress: 3,
            progressMessage: msg,
          });
        });
        const yt = await runYoutubeDownload(ytPy, sermon.youtubeUrl, workDir, metaOut, (pct, msg) => {
          updateSermonProgress(sermonId, {
            status: "transcribing",
            progress: 3 + Math.round((pct / 100) * 11),
            progressMessage: msg,
          });
        });
        const resolvedTitle =
          sermon.title === "YouTube Sermon" && yt.title ? yt.title.slice(0, 180) : sermon.title;
        const resolvedSpeaker = !sermon.speaker && yt.uploader ? yt.uploader.slice(0, 120) : sermon.speaker;
        updateSermonProgress(sermonId, {
          mediaPath: yt.output_path,
          mediaMime: "video/mp4",
          mediaFileName: yt.file_name,
          title: resolvedTitle,
          speaker: resolvedSpeaker,
          durationSec: yt.duration || 0,
        });
        sermon = db.select().from(sermons).where(eq(sermons.id, sermonId)).get() || sermon;
      }

      // 1. Extract manuscript if provided without text yet
      const activeManuscriptPath = resolveStoredDataFilePath(sermon.manuscriptPath) || resolvedManuscriptPath;
      if (activeManuscriptPath && fs.existsSync(activeManuscriptPath) && !manuscriptText) {
        updateSermonProgress(sermonId, {
          status: "transcribing",
          progress: 12,
          progressMessage: "Reading sermon manuscript...",
        });
        manuscriptText = await extractDocumentText(activeManuscriptPath);
        updateSermonProgress(sermonId, { manuscriptText });
      }

      // 2. Process media if mediaPath exists and transcript not yet saved
      const activeMediaPath = resolveStoredDataFilePath(sermon.mediaPath);
      if (sermon.mediaPath && !sermon.youtubeUrl && (!activeMediaPath || !fs.existsSync(activeMediaPath))) {
        throw new Error(
          sermon.mediaStorageMode === "linked"
            ? "Linked media file is unavailable. Reconnect your external hard drive and click Retry processing."
            : "Source media file not found on disk."
        );
      }

      let audioSignals: AudioSignalsData | null = null;
      if (sermon.audioSignalsJson) {
        try {
          audioSignals = JSON.parse(sermon.audioSignalsJson) as AudioSignalsData;
        } catch {}
      }

      if (activeMediaPath && fs.existsSync(activeMediaPath) && (!transcriptText || segments.length === 0)) {
        updateSermonProgress(sermonId, {
          status: "transcribing",
          progress: 14,
          progressMessage: "Analyzing media stream & extracting audio...",
        });

        const ffmpegBin = resolveFfmpegBin();
        const probe = await probeMedia(activeMediaPath);
        durationSec = probe.durationSec;
        const isVideo = probe.isVideo ? 1 : 0;

        let thumbPath: string | null = resolveStoredDataFilePath(sermon.thumbnailPath);
        if (probe.isVideo && (!thumbPath || !fs.existsSync(thumbPath))) {
          thumbPath = path.join(workDir, "thumb.jpg");
          await runCommand(
            ffmpegBin,
            [
              "-y",
              "-ss",
              String(Math.min(3, Math.max(0, Math.floor(durationSec / 4)))),
              "-i",
              activeMediaPath,
              "-frames:v",
              "1",
              "-q:v",
              "3",
              thumbPath,
            ],
            undefined,
            30_000
          ).catch(() => {
            thumbPath = null;
          });
        }

        // Convert audio to clean 16kHz mono wav for fast, accurate faster-whisper & reaction analysis
        const wavPath = path.join(workDir, "audio16k.wav");
        await runFfmpegWithProgress(
          [
            "-y",
            "-i",
            activeMediaPath,
            "-vn",
            "-sn",
            "-dn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-c:a",
            "pcm_s16le",
            wavPath,
          ],
          durationSec,
          (pct) => {
            updateSermonProgress(sermonId, {
              status: "transcribing",
              progress: 14 + Math.round((pct / 100) * 4),
              progressMessage: `Extracting audio track (${pct}%)...`,
            });
          }
        );

        // Generate browser-compatible preview proxy if camera codec isn't natively streamable (e.g. ProRes/10-bit/MKV)
        const proxyPath = path.join(workDir, "preview_proxy.mp4");
        if (probe.isVideo && probe.needsBrowserProxy && !fs.existsSync(proxyPath)) {
          updateSermonProgress(sermonId, {
            status: "transcribing",
            progress: 18,
            progressMessage: "Building smooth preview proxy for high-res video...",
          });
          await generatePreviewProxy(activeMediaPath, proxyPath, durationSec, (pct) => {
            updateSermonProgress(sermonId, {
              status: "transcribing",
              progress: 18 + Math.round((pct / 100) * 3),
              progressMessage: `Building smooth preview proxy (${pct}%)...`,
            });
          }).catch((err) => {
            console.warn("[Pipeline] Preview proxy skipped:", err);
          });
        }

        const whisperPy = await ensurePythonWorkerEnv("faster_whisper", (msg) => {
          updateSermonProgress(sermonId, {
            status: "transcribing",
            progress: 21,
            progressMessage: msg,
          });
        });

        updateSermonProgress(sermonId, {
          durationSec,
          isVideo,
          thumbnailPath: thumbPath,
          progress: 22,
          progressMessage: `Transcribing with faster-whisper (${whisperModel})...`,
        });

        const whisperOut = path.join(workDir, "transcript.json");
        const wRes = await runWhisper(whisperPy, wavPath, whisperModel, whisperLanguage, whisperOut, (pct, msg) => {
          const mappedPct = 22 + Math.round((pct / 100) * 43);
          updateSermonProgress(sermonId, {
            status: "transcribing",
            progress: mappedPct,
            progressMessage: msg,
          });
        });

        segments = wRes.segments || [];
        transcriptText = wRes.text || "";
        if (!durationSec && wRes.duration) {
          durationSec = Math.round(wRes.duration);
        }

        // Multimodal acoustic analysis: audience laughter, applause, music, dramatic pauses, energy, waveform
        const signalsOut = path.join(workDir, "audio_signals.json");
        const waveformOut = path.join(workDir, "waveform.json");
        updateSermonProgress(sermonId, {
          status: "transcribing",
          progress: 66,
          progressMessage: "Detecting audience reactions & vocal energy...",
        });
        audioSignals = await runAudioAnalysis(
          whisperPy,
          wavPath,
          whisperOut,
          signalsOut,
          waveformOut,
          (pct, msg) => {
            const mappedPct = 66 + Math.round((pct / 100) * 4);
            updateSermonProgress(sermonId, {
              status: "transcribing",
              progress: mappedPct,
              progressMessage: msg,
            });
          }
        ).catch((err) => {
          console.warn("[Pipeline] Audio signal analysis skipped:", err);
          return null;
        });

        // Fast seek-based facial tracking for video files
        let faceTrackJson = sermon.faceTrackJson;
        if (probe.isVideo) {
          updateSermonProgress(sermonId, {
            status: "transcribing",
            progress: 70,
            progressMessage: "Tracking speaker framing for 9:16 clips...",
          });
          const trackOut = path.join(workDir, "face_track.json");
          const renderScript = path.join(getPythonWorkerScriptsDir(), "render_clip.py");
          await runJsonProgressCommand(
            whisperPy,
            [
              renderScript,
              "--mode",
              "track",
              "--input",
              activeMediaPath,
              "--output",
              trackOut,
            ],
            (pct, msg) => {
              const mappedPct = 70 + Math.round((pct / 100) * 5);
              updateSermonProgress(sermonId, {
                status: "transcribing",
                progress: mappedPct,
                progressMessage: msg,
              });
            },
            "face tracking failed",
            "Tracking speaker framing..."
          ).catch(() => {});
          if (fs.existsSync(trackOut)) {
            faceTrackJson = fs.readFileSync(trackOut, "utf8");
          }
        }

        updateSermonProgress(sermonId, {
          transcriptText,
          segmentsJson: JSON.stringify(segments),
          faceTrackJson,
          audioSignalsJson: audioSignals ? JSON.stringify(audioSignals) : null,
          durationSec,
        });
      }

      // 3. Generate ministry resources + clip candidates
      const sourceText = [transcriptText, manuscriptText].filter(Boolean).join("\n\n---\n\n");
      updateSermonProgress(sermonId, {
        status: "generating",
        progress: 76,
        progressMessage: "Generating study guides, devotionals, posts & smart clips...",
      });

      const generated = await generateAllSermonResources({
        title: sermon.title,
        text: sourceText || sermon.title,
        segments,
        durationSec,
        config: llm,
        userPrompts,
        audioSignals,
      });

      const now = Date.now();
      for (const [assetType, content] of Object.entries(generated.assets)) {
        const existing = db
          .select()
          .from(sermonAssets)
          .where(eq(sermonAssets.sermonId, sermonId))
          .all()
          .find((a) => a.assetType === assetType);

        if (existing) {
          db.update(sermonAssets)
            .set({ content, updatedAt: now })
            .where(eq(sermonAssets.id, existing.id))
            .run();
        } else {
          db.insert(sermonAssets)
            .values({
              id: crypto.randomUUID(),
              sermonId,
              assetType,
              content,
              updatedAt: now,
            })
            .run();
        }
      }

      // 4. Create auto-curated clips if media exists and clips aren't created yet
      if (activeMediaPath && generated.clips.length > 0) {
        updateSermonProgress(sermonId, {
          status: "processing_clips",
          progress: 90,
          progressMessage: "Preparing auto-curated vertical sermon clips...",
          topic: generated.topic,
        });

        const existingClips = db.select().from(clips).where(eq(clips.sermonId, sermonId)).all();
        if (existingClips.length === 0) {
          for (const c of generated.clips) {
            db.insert(clips)
              .values({
                id: crypto.randomUUID(),
                sermonId,
                title: c.title,
                category: c.category,
                startMs: c.startMs,
                endMs: c.endMs,
                transcriptExcerpt: c.transcriptExcerpt,
                captionSettingsJson: JSON.stringify(captionDefaults),
                metadataJson: JSON.stringify(c.metadata || {}),
                renderStatus: "pending",
                createdAt: now,
                updatedAt: now,
              })
              .run();
          }
        }
      }

      updateSermonProgress(sermonId, {
        status: "completed",
        progress: 100,
        progressMessage: "Ready",
        topic: generated.topic,
        errorMessage: null,
      });
    } catch (err) {
      const msg = formatUserFriendlyPipelineError(err);
      updateSermonProgress(sermonId, {
        status: "error",
        progress: 0,
        progressMessage: "Processing error",
        errorMessage: msg,
      });
    } finally {
      runningJobs.delete(sermonId);
    }
  })();
}

export async function renderClipMp4(clipId: string): Promise<string> {
  ensureDbInitialized();
  const clip = db.select().from(clips).where(eq(clips.id, clipId)).get();
  if (!clip) throw new Error("Clip not found");

  const sermon = db.select().from(sermons).where(eq(sermons.id, clip.sermonId)).get();
  const resolvedMedia = resolveStoredDataFilePath(sermon?.mediaPath);
  if (!sermon || !resolvedMedia || !fs.existsSync(resolvedMedia)) {
    throw new Error(
      sermon?.mediaStorageMode === "linked"
        ? "External media file is offline. Reconnect your external drive and try again."
        : "Source media file not found for this sermon"
    );
  }
  const safeMediaPath = assertSafeMediaReadPath(resolvedMedia);

  db.update(clips)
    .set({ renderStatus: "rendering", renderError: null, updatedAt: Date.now() })
    .where(eq(clips.id, clipId))
    .run();
  emitSermonEvent(sermon.id, { type: "clip", clipId, renderStatus: "rendering" });

  try {
    const renderDir = assertSafeDataPath(getRendersDir(sermon.id));
    fs.mkdirSync(renderDir, { recursive: true });

    const segments: TranscriptSegment[] = sermon.segmentsJson ? JSON.parse(sermon.segmentsJson) : [];
    const allWords = segments.flatMap((s) => s.words || []);
    const wordsFile = assertSafeDataPath(path.join(renderDir, `${clipId}.words.json`));
    const styleFile = assertSafeDataPath(path.join(renderDir, `${clipId}.style.json`));
    const outFile = assertSafeDataPath(path.join(renderDir, `${clipId}.mp4`));

    fs.writeFileSync(wordsFile, JSON.stringify(allWords), "utf8");
    fs.writeFileSync(styleFile, clip.captionSettingsJson || JSON.stringify(DEFAULT_CAPTION_SETTINGS), "utf8");

    const renderPy = await ensurePythonWorkerEnv("cv2");
    const renderScript = path.join(getPythonWorkerScriptsDir(), "render_clip.py");
    const args = [
      renderScript,
      "--mode",
      "render",
      "--input",
      safeMediaPath,
      "--output",
      outFile,
      "--start-ms",
      String(clip.startMs),
      "--end-ms",
      String(clip.endMs),
      "--words-json",
      wordsFile,
      "--style-json",
      styleFile,
      "--fonts-dir",
      getFontsDir(),
    ];

    const trackPath = path.join(getUploadsDir(sermon.id), "face_track.json");
    if (fs.existsSync(trackPath)) {
      args.push("--face-track-json", trackPath);
    }
    const clipTrackPath = assertSafeDataPath(path.join(renderDir, `${clipId}.track.json`));
    if (fs.existsSync(clipTrackPath)) {
      args.push("--clip-track-json", clipTrackPath);
    }

    await runCommand(renderPy, args);

    db.update(clips)
      .set({
        renderStatus: "completed",
        renderedPath: outFile,
        renderError: null,
        updatedAt: Date.now(),
      })
      .where(eq(clips.id, clipId))
      .run();
    emitSermonEvent(sermon.id, { type: "clip", clipId, renderStatus: "completed" });
    return outFile;
  } catch (err) {
    const classified = classifyRenderError(err);
    db.update(clips)
      .set({ renderStatus: "error", renderError: classified.message, updatedAt: Date.now() })
      .where(eq(clips.id, clipId))
      .run();
    emitSermonEvent(sermon.id, {
      type: "clip",
      clipId,
      renderStatus: "error",
      error: classified.message,
      code: classified.code,
    });
    const wrapped = new Error(classified.message) as Error & { code?: string; detail?: string };
    wrapped.code = classified.code;
    wrapped.detail = classified.detail;
    throw wrapped;
  }
}

export async function renderClipThumbnailJpg(clipId: string): Promise<string> {
  ensureDbInitialized();
  const clip = db.select().from(clips).where(eq(clips.id, clipId)).get();
  if (!clip) throw new Error("Clip not found");

  const sermon = db.select().from(sermons).where(eq(sermons.id, clip.sermonId)).get();
  const resolvedMedia = resolveStoredDataFilePath(sermon?.mediaPath);
  if (!sermon || !resolvedMedia || !fs.existsSync(resolvedMedia)) {
    throw new Error(
      sermon?.mediaStorageMode === "linked"
        ? "External media file is offline. Reconnect your external drive and try again."
        : "Source media file not found for this sermon"
    );
  }
  const safeMediaPath = assertSafeMediaReadPath(resolvedMedia);

  const renderDir = assertSafeDataPath(getRendersDir(sermon.id));
  fs.mkdirSync(renderDir, { recursive: true });

  const styleFile = assertSafeDataPath(path.join(renderDir, `${clipId}.style.json`));
  const outFile = assertSafeDataPath(path.join(renderDir, `${clipId}_cover.jpg`));

  fs.writeFileSync(
    styleFile,
    clip.captionSettingsJson || JSON.stringify(DEFAULT_CAPTION_SETTINGS),
    "utf8"
  );

  const renderPy = await ensurePythonWorkerEnv("cv2");
  const renderScript = path.join(getPythonWorkerScriptsDir(), "render_clip.py");
  const args = [
    renderScript,
    "--mode",
    "thumbnail",
    "--input",
    safeMediaPath,
    "--output",
    outFile,
    "--start-ms",
    String(clip.startMs),
    "--end-ms",
    String(clip.endMs),
    "--style-json",
    styleFile,
    "--fonts-dir",
    getFontsDir(),
    "--title",
    clip.title || sermon.title,
  ];

  const trackPath = path.join(getUploadsDir(sermon.id), "face_track.json");
  if (fs.existsSync(trackPath)) {
    args.push("--face-track-json", trackPath);
  }
  const clipTrackPath = assertSafeDataPath(path.join(renderDir, `${clipId}.track.json`));
  if (fs.existsSync(clipTrackPath)) {
    args.push("--clip-track-json", clipTrackPath);
  }

  await runCommand(renderPy, args);
  return outFile;
}

export async function trackClipSpeaker(
  clipId: string,
  opts?: {
    focusPoint?: ClipFocusPoint | null;
    trackingMode?: ClipTrackingMode;
    zoomLevel?: ClipZoomLevel;
  }
): Promise<ClipTrackData> {
  ensureDbInitialized();
  const clip = db.select().from(clips).where(eq(clips.id, clipId)).get();
  if (!clip) throw new Error("Clip not found");

  const sermon = db.select().from(sermons).where(eq(sermons.id, clip.sermonId)).get();
  if (!sermon) throw new Error("Sermon not found");
  if (!sermon.isVideo) throw new Error("Speaker tracking requires a video sermon.");

  const resolvedMedia = resolveStoredDataFilePath(sermon.mediaPath);
  if (!resolvedMedia || !fs.existsSync(resolvedMedia)) {
    throw new Error(
      sermon.mediaStorageMode === "linked"
        ? "External media file is offline. Reconnect your external drive and try again."
        : "Source media file not found for this sermon"
    );
  }
  const safeMediaPath = assertSafeMediaReadPath(resolvedMedia);

  let currentSettings = { ...DEFAULT_CAPTION_SETTINGS };
  try {
    currentSettings = {
      ...DEFAULT_CAPTION_SETTINGS,
      ...JSON.parse(clip.captionSettingsJson || "{}"),
    };
  } catch {}

  const nextSettings: CaptionSettings = {
    ...currentSettings,
    facialTracking: true,
    ...(opts?.trackingMode ? { trackingMode: opts.trackingMode } : {}),
    ...(opts?.zoomLevel ? { zoomLevel: opts.zoomLevel } : {}),
    ...(opts && "focusPoint" in opts ? { focusPoint: opts.focusPoint ?? null } : {}),
  };

  const trackingMode: ClipTrackingMode = nextSettings.trackingMode || "auto";
  const zoomLevel: ClipZoomLevel = nextSettings.zoomLevel || "auto";
  const focusPoint = nextSettings.focusPoint ?? null;

  db.update(clips)
    .set({
      captionSettingsJson: JSON.stringify(nextSettings),
      renderStatus: "pending",
      renderError: null,
      updatedAt: Date.now(),
    })
    .where(eq(clips.id, clipId))
    .run();

  const renderDir = assertSafeDataPath(getRendersDir(sermon.id));
  fs.mkdirSync(renderDir, { recursive: true });
  const styleFile = assertSafeDataPath(path.join(renderDir, `${clipId}.style.json`));
  const clipTrackOut = assertSafeDataPath(path.join(renderDir, `${clipId}.track.json`));
  fs.writeFileSync(styleFile, JSON.stringify(nextSettings), "utf8");

  const renderPy = await ensurePythonWorkerEnv("cv2");
  const renderScript = path.join(getPythonWorkerScriptsDir(), "render_clip.py");
  const args = [
    renderScript,
    "--mode",
    "track_clip",
    "--input",
    safeMediaPath,
    "--output",
    clipTrackOut,
    "--start-ms",
    String(clip.startMs),
    "--end-ms",
    String(clip.endMs),
    "--style-json",
    styleFile,
    "--tracking-mode",
    trackingMode,
    "--zoom-level",
    zoomLevel,
  ];
  if (focusPoint) {
    args.push("--focus-json", JSON.stringify(focusPoint));
  }
  const faceTrackPath = path.join(getUploadsDir(sermon.id), "face_track.json");
  if (fs.existsSync(faceTrackPath)) {
    args.push("--face-track-json", faceTrackPath);
  }

  await runCommand(renderPy, args);
  if (!fs.existsSync(clipTrackOut)) {
    throw new Error("Clip speaker tracking did not produce track output.");
  }
  const parsed = JSON.parse(fs.readFileSync(clipTrackOut, "utf8")) as ClipTrackData;
  emitSermonEvent(sermon.id, { type: "clip", clipId, renderStatus: "pending" });
  return parsed;
}

export async function detectFrameFaces(
  sermonId: string,
  atMs: number
): Promise<{
  width: number;
  height: number;
  faces: Array<{
    x: number;
    y: number;
    w: number;
    h: number;
    cx: number;
    cy: number;
    score: number;
  }>;
}> {
  ensureDbInitialized();
  const sermon = db.select().from(sermons).where(eq(sermons.id, sermonId)).get();
  if (!sermon) throw new Error("Sermon not found");
  if (!sermon.isVideo) return { width: 1280, height: 720, faces: [] };

  const resolvedMedia = resolveStoredDataFilePath(sermon.mediaPath);
  if (!resolvedMedia || !fs.existsSync(resolvedMedia)) {
    throw new Error(
      sermon.mediaStorageMode === "linked"
        ? "External media file is offline. Reconnect your external drive and try again."
        : "Source media file not found for this sermon"
    );
  }
  const safeMediaPath = assertSafeMediaReadPath(resolvedMedia);
  const renderPy = await ensurePythonWorkerEnv("cv2");
  const renderScript = path.join(getPythonWorkerScriptsDir(), "render_clip.py");
  const { stdout } = await runCommand(renderPy, [
    renderScript,
    "--mode",
    "detect_frame",
    "--input",
    safeMediaPath,
    "--at-ms",
    String(Math.max(0, Math.round(atMs))),
  ]);
  const line = stdout.trim().split(/\r?\n/).pop() || "{}";
  return JSON.parse(line);
}

async function drainClipRenderQueue(): Promise<void> {
  if (clipRenderActive.size > 0) return;
  while (clipRenderQueue.length > 0) {
    const nextClipId = clipRenderQueue.shift();
    if (!nextClipId) continue;
    clipRenderActive.add(nextClipId);
    try {
      await renderClipMp4(nextClipId);
    } catch (err) {
      console.warn(`[ClipQueue] Background render failed for ${nextClipId}:`, err);
    } finally {
      clipRenderActive.delete(nextClipId);
    }
  }
}

export function enqueueClipRender(clipId: string): {
  queued: boolean;
  position: number;
  renderStatus: string;
} {
  ensureDbInitialized();
  const clip = db.select().from(clips).where(eq(clips.id, clipId)).get();
  if (!clip) {
    throw new Error("Clip not found");
  }

  if (clipRenderActive.has(clipId)) {
    return { queued: false, position: 0, renderStatus: "rendering" };
  }

  const existingIdx = clipRenderQueue.indexOf(clipId);
  if (existingIdx !== -1) {
    return { queued: true, position: existingIdx + 1, renderStatus: "queued" };
  }

  db.update(clips)
    .set({ renderStatus: "queued", renderError: null, updatedAt: Date.now() })
    .where(eq(clips.id, clipId))
    .run();
  emitSermonEvent(clip.sermonId, { type: "clip", clipId, renderStatus: "queued" });

  clipRenderQueue.push(clipId);
  const position = clipRenderQueue.length;
  void drainClipRenderQueue();
  return { queued: true, position, renderStatus: "queued" };
}

export async function retrackSermonSpeaker(sermonId: string): Promise<FaceTrackData> {
  ensureDbInitialized();
  const sermon = db.select().from(sermons).where(eq(sermons.id, sermonId)).get();
  if (!sermon) throw new Error("Sermon not found");
  if (!sermon.isVideo) throw new Error("Speaker tracking requires a video sermon.");

  const resolvedMedia = resolveStoredDataFilePath(sermon.mediaPath);
  if (!resolvedMedia || !fs.existsSync(resolvedMedia)) {
    throw new Error(
      sermon.mediaStorageMode === "linked"
        ? "External media file is offline. Reconnect your external drive and try again."
        : "Source media file not found for this sermon"
    );
  }
  const safeMediaPath = assertSafeMediaReadPath(resolvedMedia);

  const workDir = assertSafeDataPath(getUploadsDir(sermon.id));
  fs.mkdirSync(workDir, { recursive: true });
  const trackOut = assertSafeDataPath(path.join(workDir, "face_track.json"));
  const renderPy = await ensurePythonWorkerEnv("cv2");
  const renderScript = path.join(getPythonWorkerScriptsDir(), "render_clip.py");

  await runJsonProgressCommand(
    renderPy,
    [renderScript, "--mode", "track", "--input", safeMediaPath, "--output", trackOut],
    () => {},
    "speaker tracking failed",
    "Re-tracking speaker framing..."
  );

  if (!fs.existsSync(trackOut)) {
    throw new Error("Speaker tracking did not produce face_track.json");
  }

  const faceTrackJson = fs.readFileSync(trackOut, "utf8");
  const parsed = JSON.parse(faceTrackJson) as FaceTrackData;
  const now = Date.now();

  db.update(sermons)
    .set({ faceTrackJson, updatedAt: now })
    .where(eq(sermons.id, sermon.id))
    .run();

  const sermonClips = db.select().from(clips).where(eq(clips.sermonId, sermon.id)).all();
  for (const c of sermonClips) {
    let facialTracking = true;
    try {
      const cs = JSON.parse(c.captionSettingsJson || "{}") as Partial<CaptionSettings>;
      if (cs.facialTracking === false) facialTracking = false;
    } catch {}
    if (facialTracking && c.renderStatus === "completed") {
      db.update(clips)
        .set({ renderStatus: "pending", updatedAt: now })
        .where(eq(clips.id, c.id))
        .run();
    }
  }

  emitSermonEvent(sermon.id, { type: "face_track" });
  return parsed;
}

export async function ensureSermonMp3(sermonId: string, mediaPath: string): Promise<string> {
  const resolvedMedia = resolveStoredDataFilePath(mediaPath) || mediaPath;
  const safeMediaPath = assertSafeMediaReadPath(resolvedMedia);
  const workDir = assertSafeDataPath(getUploadsDir(sermonId));
  fs.mkdirSync(workDir, { recursive: true });
  const mp3Path = assertSafeDataPath(path.join(workDir, "sermon_spotify_192k.mp3"));

  const mediaStat = fs.statSync(safeMediaPath);
  const needEncode =
    !fs.existsSync(mp3Path) || fs.statSync(mp3Path).mtimeMs < mediaStat.mtimeMs;

  if (needEncode) {
    await runCommand(resolveFfmpegBin(), [
      "-y",
      "-i",
      safeMediaPath,
      "-vn",
      "-ac",
      "2",
      "-ar",
      "44100",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "192k",
      mp3Path,
    ]);
  }
  return mp3Path;
}
