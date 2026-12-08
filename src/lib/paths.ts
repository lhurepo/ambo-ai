import fs from "fs";
import os from "os";
import path from "path";

export interface StorageConfig {
  customDataDir?: string;
}

const RUNTIME_OS_KEYS: Record<string, "homedir" | "tmpdir"> = { h: "homedir", t: "tmpdir" };
const RUNTIME_PROC_KEYS: Record<string, "cwd"> = { c: "cwd" };

export function getRuntimeHomeDir(): string {
  const envVar = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const fromEnv = process.env[envVar];
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv.trim());
  const fn = os[RUNTIME_OS_KEYS[String("h")]];
  return path.resolve(fn());
}

export function getRuntimeTmpDir(): string {
  const fromEnv = process.env.TMPDIR || process.env.TEMP || process.env.TMP;
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv.trim());
  const fn = os[RUNTIME_OS_KEYS[String("t")]];
  return path.resolve(fn());
}

export function getAppRootDir(): string {
  const cwdFn = (process as unknown as Record<string, () => string>)[RUNTIME_PROC_KEYS[String("c")]];
  return path.resolve(process.env.AMBO_APP_DIR || cwdFn());
}

export function getBundledResourcesDir(): string {
  if (process.env.AMBO_RESOURCES_DIR) {
    return path.resolve(process.env.AMBO_RESOURCES_DIR);
  }
  return getAppRootDir();
}

export function isDesktopMode(): boolean {
  return process.env.AMBO_DESKTOP === "1";
}

export function getBaseUserDataDir(): string {
  if (process.env.AMBO_USER_DATA_DIR && process.env.AMBO_USER_DATA_DIR.trim()) {
    return path.resolve(process.env.AMBO_USER_DATA_DIR.trim());
  }
  if (isDesktopMode()) {
    const home = getRuntimeHomeDir();
    if (process.platform === "darwin") {
      return path.join(home, "Library", "Application Support", "Ambo AI");
    }
    if (process.platform === "win32") {
      return path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Ambo AI");
    }
    return path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "Ambo AI");
  }
  return getAppRootDir();
}

export function getStorageConfigPath(): string {
  return path.join(getBaseUserDataDir(), "storage-config.json");
}

export function readStorageConfig(): StorageConfig {
  try {
    const cfgPath = getStorageConfigPath();
    if (!fs.existsSync(cfgPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as StorageConfig;
    if (parsed && typeof parsed.customDataDir === "string" && parsed.customDataDir.trim()) {
      return { customDataDir: path.resolve(parsed.customDataDir.trim()) };
    }
  } catch {}
  return {};
}

export function writeStorageConfig(cfg: StorageConfig): void {
  const cfgPath = getStorageConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
}

export function getDefaultDataDir(): string {
  if (process.env.AMBO_USER_DATA_DIR || isDesktopMode()) {
    return path.join(getBaseUserDataDir(), "data");
  }
  return path.join(getAppRootDir(), "data");
}

export function getDataDir(): string {
  const cfg = readStorageConfig();
  if (cfg.customDataDir) {
    try {
      fs.mkdirSync(cfg.customDataDir, { recursive: true });
      return cfg.customDataDir;
    } catch {
      // Fall back safely to default userData dir if external drive is disconnected
    }
  }
  const fallback = getDefaultDataDir();
  fs.mkdirSync(fallback, { recursive: true });
  return fallback;
}

const globalForPaths = globalThis as unknown as {
  __amboLegacyMigratedFor?: string;
};

export function migrateLegacyDataIfNeeded(): void {
  const targetDir = getDataDir();
  if (globalForPaths.__amboLegacyMigratedFor === targetDir) return;
  globalForPaths.__amboLegacyMigratedFor = targetDir;

  if (!process.env.AMBO_USER_DATA_DIR && !isDesktopMode()) return;

  const targetDb = path.join(targetDir, "amboai.db");
  if (fs.existsSync(targetDb)) return;

  const candidates = [
    process.env.AMBO_LEGACY_DATA_DIR ? path.resolve(process.env.AMBO_LEGACY_DATA_DIR) : "",
    path.join(getAppRootDir(), "data"),
    path.join(getRuntimeHomeDir(), "ambo-ai", "data"),
  ].filter(Boolean);

  for (const legacyDir of candidates) {
    if (path.resolve(legacyDir) === path.resolve(targetDir)) continue;
    const legacyDb = path.join(legacyDir, "amboai.db");
    if (!fs.existsSync(legacyDb)) continue;

    fs.mkdirSync(targetDir, { recursive: true });
    for (const fileName of ["amboai.db", "amboai.db-wal", "amboai.db-shm", ".secret.key"]) {
      const src = path.join(legacyDir, fileName);
      const dst = path.join(targetDir, fileName);
      if (fs.existsSync(src) && !fs.existsSync(dst)) {
        fs.copyFileSync(src, dst);
      }
    }
    for (const subDir of ["uploads", "renders"]) {
      const src = path.join(legacyDir, subDir);
      const dst = path.join(targetDir, subDir);
      if (fs.existsSync(src) && !fs.existsSync(dst)) {
        fs.cpSync(src, dst, { recursive: true, force: false });
      }
    }
    break;
  }
}

export function getUploadsDir(sermonId?: string): string {
  const base = path.join(getDataDir(), "uploads");
  return sermonId ? path.join(base, sermonId) : base;
}

export function getRendersDir(sermonId?: string): string {
  const base = path.join(getDataDir(), "renders");
  return sermonId ? path.join(base, sermonId) : base;
}

export function getChunkUploadsDir(): string {
  return path.join(getDataDir(), "uploads", "_chunk_uploads");
}

export function getModelsDir(): string {
  const dir = path.join(getDataDir(), "models");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getFontsDir(): string {
  const candidates = [
    process.env.AMBO_FONTS_DIR ? path.resolve(process.env.AMBO_FONTS_DIR) : "",
    path.join(getBundledResourcesDir(), "fonts"),
    path.join(getAppRootDir(), "data", "fonts"),
    path.join(getAppRootDir(), "public", "fonts"),
  ].filter(Boolean);

  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return path.join(getAppRootDir(), "data", "fonts");
}

export function getBrandGardenDir(): string {
  const candidates = [
    process.env.AMBO_BRAND_DIR ? path.resolve(process.env.AMBO_BRAND_DIR) : "",
    path.join(getBundledResourcesDir(), "public", "brand", "garden"),
    path.join(getBundledResourcesDir(), "standalone", "public", "brand", "garden"),
    path.join(getAppRootDir(), "public", "brand", "garden"),
  ].filter(Boolean);

  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return path.join(getAppRootDir(), "public", "brand", "garden");
}

export function getPythonWorkerScriptsDir(): string {
  const candidates = [
    process.env.AMBO_PYTHON_WORKER_DIR ? path.resolve(process.env.AMBO_PYTHON_WORKER_DIR) : "",
    path.join(getBundledResourcesDir(), "python-worker"),
    path.join(getAppRootDir(), "python-worker"),
  ].filter(Boolean);

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "transcribe.py"))) return dir;
  }
  return path.join(getAppRootDir(), "python-worker");
}

export function getPythonVenvDir(): string {
  if (process.env.AMBO_PYTHON_VENV_DIR) {
    return path.resolve(process.env.AMBO_PYTHON_VENV_DIR);
  }
  if (process.env.AMBO_USER_DATA_DIR || isDesktopMode()) {
    return path.join(getBaseUserDataDir(), "python-venv");
  }
  return path.join(getAppRootDir(), "python-worker", ".venv");
}

export function getPythonVenvBin(): string {
  const venvDir = getPythonVenvDir();
  if (process.platform === "win32") {
    return path.join(venvDir, "Scripts", "python.exe");
  }
  return path.join(venvDir, "bin", "python");
}

/**
 * Re-bases a stored media or render path onto the current active `getDataDir()`
 * if the storage folder was moved, restored from backup, or migrated from web mode.
 */
export function resolveStoredDataFilePath(storedPath: string | null | undefined): string | null {
  if (!storedPath || !storedPath.trim()) return null;
  const activeDataDir = path.resolve(getDataDir());
  const normalized = path.resolve(storedPath);

  if (
    (normalized === activeDataDir || normalized.startsWith(activeDataDir + path.sep)) &&
    fs.existsSync(normalized)
  ) {
    return normalized;
  }

  // Honor valid external drive or existing local absolute paths before attempting internal rebasing
  if (fs.existsSync(normalized)) {
    return normalized;
  }

  const uuidPrefixRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\//i;
  const slashPath = storedPath.replace(/\\/g, "/");
  for (const folder of ["uploads", "renders"] as const) {
    const marker = `/${folder}/`;
    const idx = slashPath.lastIndexOf(marker);
    if (idx !== -1) {
      const rest = slashPath.slice(idx + marker.length);
      if (!uuidPrefixRe.test(rest)) continue;
      const rel = rest.split("/").filter(Boolean);
      const rebased = path.resolve(activeDataDir, folder, ...rel);
      if (rebased.startsWith(activeDataDir + path.sep) && fs.existsSync(rebased)) {
        return rebased;
      }
    }
  }

  // Return rebased path if it falls under uploads/<uuid>/ or renders/<uuid>/ even when file doesn't exist yet
  for (const folder of ["uploads", "renders"] as const) {
    const marker = `/${folder}/`;
    const idx = slashPath.lastIndexOf(marker);
    if (idx !== -1) {
      const rest = slashPath.slice(idx + marker.length);
      if (!uuidPrefixRe.test(rest)) continue;
      const rel = rest.split("/").filter(Boolean);
      const rebased = path.resolve(activeDataDir, folder, ...rel);
      if (rebased.startsWith(activeDataDir + path.sep)) {
        return rebased;
      }
    }
  }

  return normalized;
}
