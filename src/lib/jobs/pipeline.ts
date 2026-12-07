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
  getPythonVenvBin,
  getPythonVenvDir,
  getPythonWorkerScriptsDir,
  getRendersDir,
  getUploadsDir,
  resolveStoredDataFilePath,
} from "../paths";
import { decryptSecret, assertSafeDataPath } from "../security";
import type { CaptionSettings, LlmProvider, TranscriptSegment } from "../types";
import { DEFAULT_CAPTION_SETTINGS } from "../types";

const globalForBus = globalThis as unknown as {
  __amboJobBus?: EventEmitter;
  __amboRunningJobs?: Set<string>;
  __amboResumedOnce?: boolean;
  __amboPythonSetupPromise?: Promise<string>;
};

export const jobBus = globalForBus.__amboJobBus || new EventEmitter();
jobBus.setMaxListeners(100);
globalForBus.__amboJobBus = jobBus;

const runningJobs = globalForBus.__amboRunningJobs || new Set<string>();
globalForBus.__amboRunningJobs = runningJobs;

function buildWorkerEnv(): NodeJS.ProcessEnv {
  const base = withLocalBinPath();
  const bundledDirs = getBundledBinDirs();
  return {
    ...base,
    AMBO_BRAND_DIR: getBrandGardenDir(),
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

function runCommand(
  cmd: string,
  args: string[],
  customEnv?: NodeJS.ProcessEnv
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env: customEnv || buildWorkerEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${cmd} exited ${code}: ${stderr.slice(-500)}`));
    });
    child.on("error", reject);
  });
}

async function probeMedia(mediaPath: string): Promise<{ durationSec: number; isVideo: boolean }> {
  try {
    const { stdout } = await runCommand(resolveFfprobeBin(), [
      "-v",
      "error",
      "-show_entries",
      "format=duration:stream=codec_type",
      "-of",
      "json",
      mediaPath,
    ]);
    const parsed = JSON.parse(stdout);
    const durationSec = Math.round(Number(parsed?.format?.duration || 0));
    const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
    const isVideo = streams.some((s: { codec_type?: string }) => s.codec_type === "video");
    return { durationSec, isVideo };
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
    return { durationSec, isVideo };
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

function runWhisper(
  pyBin: string,
  inputPath: string,
  modelSize: string,
  language: string,
  outJson: string,
  onProgress: (pct: number, msg: string) => void
): Promise<{ text: string; duration: number; segments: TranscriptSegment[] }> {
  const transcribeScript = path.join(getPythonWorkerScriptsDir(), "transcribe.py");
  return new Promise((resolve, reject) => {
    const child = spawn(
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
      { env: buildWorkerEnv(), stdio: ["ignore", "pipe", "pipe"] }
    );

    let errBuf = "";
    let lineBuf = "";
    child.stdout.on("data", (chunk) => {
      lineBuf += chunk.toString();
      const lines = lineBuf.split("\n");
      lineBuf = lines.pop() || "";
      for (const line of lines) {
        try {
          const msg = JSON.parse(line);
          if (msg.type === "progress") {
            onProgress(Number(msg.percent || 10), msg.message || "Transcribing...");
          }
        } catch {
          // ignore non-json stdout
        }
      }
    });
    child.stderr.on("data", (d) => (errBuf += d.toString()));
    child.on("close", (code) => {
      if (code !== 0) {
        return reject(new Error(`faster-whisper failed (${code}): ${errBuf.slice(-400)}`));
      }
      try {
        const result = JSON.parse(fs.readFileSync(outJson, "utf8"));
        resolve(result);
      } catch (e) {
        reject(e);
      }
    });
    child.on("error", reject);
  });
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
    // Reset any clips stuck in "rendering" from an unexpected shutdown
    db.update(clips)
      .set({ renderStatus: "pending", updatedAt: now })
      .where(eq(clips.renderStatus, "rendering"))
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
      if (activeMediaPath && fs.existsSync(activeMediaPath) && (!transcriptText || segments.length === 0)) {
        updateSermonProgress(sermonId, {
          status: "transcribing",
          progress: 15,
          progressMessage: "Analyzing media stream & extracting audio...",
        });

        const ffmpegBin = resolveFfmpegBin();
        const probe = await probeMedia(activeMediaPath);
        durationSec = probe.durationSec;
        const isVideo = probe.isVideo ? 1 : 0;

        let thumbPath: string | null = resolveStoredDataFilePath(sermon.thumbnailPath);
        if (probe.isVideo && (!thumbPath || !fs.existsSync(thumbPath))) {
          thumbPath = path.join(workDir, "thumb.jpg");
          await runCommand(ffmpegBin, [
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
          ]).catch(() => {
            thumbPath = null;
          });
        }

        // Convert audio to clean 16kHz mono wav for fast, accurate faster-whisper processing
        const wavPath = path.join(workDir, "audio16k.wav");
        await runCommand(ffmpegBin, [
          "-y",
          "-i",
          activeMediaPath,
          "-vn",
          "-ac",
          "1",
          "-ar",
          "16000",
          "-c:a",
          "pcm_s16le",
          wavPath,
        ]);

        const whisperPy = await ensurePythonWorkerEnv("faster_whisper", (msg) => {
          updateSermonProgress(sermonId, {
            status: "transcribing",
            progress: 20,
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

        // Facial tracking for video files
        let faceTrackJson = sermon.faceTrackJson;
        if (probe.isVideo) {
          updateSermonProgress(sermonId, {
            status: "transcribing",
            progress: 68,
            progressMessage: "Tracking speaker framing for 9:16 clips...",
          });
          const trackOut = path.join(workDir, "face_track.json");
          const renderScript = path.join(getPythonWorkerScriptsDir(), "render_clip.py");
          await runCommand(whisperPy, [
            renderScript,
            "--mode",
            "track",
            "--input",
            activeMediaPath,
            "--output",
            trackOut,
          ]).catch(() => {});
          if (fs.existsSync(trackOut)) {
            faceTrackJson = fs.readFileSync(trackOut, "utf8");
          }
        }

        updateSermonProgress(sermonId, {
          transcriptText,
          segmentsJson: JSON.stringify(segments),
          faceTrackJson,
          durationSec,
        });
      }

      // 3. Generate ministry resources + clip candidates
      const sourceText = [transcriptText, manuscriptText].filter(Boolean).join("\n\n---\n\n");
      updateSermonProgress(sermonId, {
        status: "generating",
        progress: 75,
        progressMessage: "Generating study guides, devotionals, posts & coaching...",
      });

      const generated = await generateAllSermonResources({
        title: sermon.title,
        text: sourceText || sermon.title,
        segments,
        durationSec,
        config: llm,
        userPrompts,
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
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[Pipeline] Sermon error:", sermonId, msg);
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
    throw new Error("Source media file not found for this sermon");
  }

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
      resolvedMedia,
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
    const msg = err instanceof Error ? err.message : String(err);
    db.update(clips)
      .set({ renderStatus: "error", renderError: msg, updatedAt: Date.now() })
      .where(eq(clips.id, clipId))
      .run();
    emitSermonEvent(sermon.id, { type: "clip", clipId, renderStatus: "error", error: msg });
    throw err;
  }
}

export async function renderClipThumbnailJpg(clipId: string): Promise<string> {
  ensureDbInitialized();
  const clip = db.select().from(clips).where(eq(clips.id, clipId)).get();
  if (!clip) throw new Error("Clip not found");

  const sermon = db.select().from(sermons).where(eq(sermons.id, clip.sermonId)).get();
  const resolvedMedia = resolveStoredDataFilePath(sermon?.mediaPath);
  if (!sermon || !resolvedMedia || !fs.existsSync(resolvedMedia)) {
    throw new Error("Source media file not found for this sermon");
  }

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
    resolvedMedia,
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

  await runCommand(renderPy, args);
  return outFile;
}

export async function ensureSermonMp3(sermonId: string, mediaPath: string): Promise<string> {
  const resolvedMedia = resolveStoredDataFilePath(mediaPath) || mediaPath;
  const safeMediaPath = assertSafeDataPath(resolvedMedia);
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
