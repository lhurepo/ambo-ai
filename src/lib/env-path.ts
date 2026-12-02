import fs from "fs";
import path from "path";
import { getBundledResourcesDir } from "./paths";

function resolveNvmNodeBin(home: string): string[] {
  if (!home) return [];
  const nvmDir = path.join(home, ".nvm", "versions", "node");
  try {
    if (!fs.existsSync(nvmDir)) return [];
    const versions = fs
      .readdirSync(nvmDir)
      .filter((v) => v.startsWith("v"))
      .sort()
      .reverse();
    if (versions.length > 0) {
      return [path.join(nvmDir, versions[0], "bin")];
    }
  } catch {}
  return [];
}

function getStaticFfmpegPackageDirs(): string[] {
  const dirs: string[] = [];
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ffPath = require("ffmpeg-static") as string | null;
    if (ffPath && fs.existsSync(ffPath)) {
      dirs.push(path.dirname(ffPath));
    }
  } catch {}
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fpMod = require("ffprobe-static") as { path?: string } | null;
    if (fpMod?.path && fs.existsSync(fpMod.path)) {
      dirs.push(path.dirname(fpMod.path));
    }
  } catch {}
  return dirs;
}

export function getBundledBinDirs(): string[] {
  const dirs: string[] = [];
  if (process.env.AMBO_BIN_DIR) {
    dirs.push(path.resolve(process.env.AMBO_BIN_DIR));
  }
  const resBin = path.join(getBundledResourcesDir(), "bin");
  if (fs.existsSync(resBin)) {
    dirs.push(resBin);
  }
  return [...dirs, ...getStaticFfmpegPackageDirs()];
}

/**
 * Returns a copy of process environment with standard macOS/Linux user-local,
 * Homebrew, and bundled binary directories in PATH so Finder/Desktop-launched
 * apps reliably locate `node`, `claude`, `ffmpeg`, `ffprobe`, and `python3`.
 */
export function withLocalBinPath(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const home = baseEnv.HOME || baseEnv.USERPROFILE || process.env.HOME || process.env.USERPROFILE || "";
  const appData = baseEnv.APPDATA || process.env.APPDATA || "";
  const localAppData = baseEnv.LOCALAPPDATA || process.env.LOCALAPPDATA || "";
  const extraDirs = [
    home ? path.join(home, ".local", "bin") : "",
    home ? path.join(home, ".claude", "local") : "",
    appData ? path.join(appData, "npm") : "",
    localAppData ? path.join(localAppData, "Programs", "claude") : "",
    ...(process.platform !== "win32"
      ? [
          "/opt/homebrew/opt/ffmpeg-full/bin",
          "/opt/homebrew/bin",
          "/usr/local/opt/ffmpeg-full/bin",
          "/usr/local/bin",
        ]
      : []),
    home ? path.join(home, ".volta", "bin") : "",
    home ? path.join(home, ".npm-global", "bin") : "",
    ...resolveNvmNodeBin(home),
  ].filter(Boolean);

  const bundledDirs = getBundledBinDirs();
  const existing = (baseEnv.PATH || "").split(path.delimiter).filter(Boolean);
  const seen = new Set<string>();
  const merged: string[] = [];

  for (const dir of [...extraDirs, ...existing, ...bundledDirs]) {
    if (!seen.has(dir)) {
      seen.add(dir);
      merged.push(dir);
    }
  }

  return {
    ...baseEnv,
    PATH: merged.join(path.delimiter),
  };
}

function findExecutableInDirs(name: string, dirs: string[]): string | null {
  const candidates = process.platform === "win32" ? [`${name}.exe`, name] : [name];
  for (const dir of dirs) {
    for (const fileName of candidates) {
      const full = path.join(dir, fileName);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          return full;
        }
      } catch {}
    }
  }
  return null;
}

export function resolveFfmpegBin(): string {
  const env = withLocalBinPath();
  const pathDirs = (env.PATH || "").split(path.delimiter).filter(Boolean);
  // Prefer Homebrew ffmpeg-full / system ffmpeg if installed, otherwise bundled ffmpeg-static
  return findExecutableInDirs("ffmpeg", pathDirs) || "ffmpeg";
}

export function resolveFfprobeBin(): string {
  const env = withLocalBinPath();
  const pathDirs = (env.PATH || "").split(path.delimiter).filter(Boolean);
  return findExecutableInDirs("ffprobe", pathDirs) || "ffprobe";
}
