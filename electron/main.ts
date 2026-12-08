import { app, BrowserWindow, dialog, ipcMain, Menu, screen, shell } from "electron";
import { autoUpdater } from "electron-updater";
import { ChildProcess, execFileSync, spawn, spawnSync } from "child_process";
import fs from "fs";
import http from "http";
import https from "https";
import net from "net";
import os from "os";
import path from "path";

const GITHUB_OWNER = "lhurepo";
const GITHUB_REPO = "ambo-ai";
const PREFERRED_PORT = 39470;

interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  isMaximized?: boolean;
}

interface UpdateStatusPayload {
  state:
    | "idle"
    | "checking"
    | "available"
    | "up-to-date"
    | "downloading"
    | "downloaded"
    | "installing"
    | "error";
  version?: string;
  latestVersion?: string;
  releaseNotes?: string;
  releaseUrl?: string;
  percent?: number;
  message?: string;
  error?: string;
  canAutoInstall?: boolean;
}

interface GithubReleaseAsset {
  name: string;
  browser_download_url: string;
  size: number;
}

interface GithubReleaseResponse {
  tag_name?: string;
  name?: string;
  body?: string;
  html_url?: string;
  assets?: GithubReleaseAsset[];
}

let mainWindow: BrowserWindow | null = null;
let serverProcess: ChildProcess | null = null;
let serverUrl = "";
let isQuitting = false;
let latestGithubRelease: GithubReleaseResponse | null = null;
let updateDownloadedViaElectronUpdater = false;

function getWindowStatePath(): string {
  return path.join(app.getPath("userData"), "window-state.json");
}

function loadWindowState(): WindowState {
  const defaults: WindowState = { width: 1360, height: 860 };
  try {
    const raw = JSON.parse(fs.readFileSync(getWindowStatePath(), "utf8")) as WindowState;
    if (!raw || typeof raw.width !== "number" || typeof raw.height !== "number") {
      return defaults;
    }
    const width = Math.max(960, raw.width);
    const height = Math.max(640, raw.height);
    if (typeof raw.x === "number" && typeof raw.y === "number") {
      const visible = screen.getAllDisplays().some((d) => {
        const b = d.workArea;
        return raw.x! >= b.x - 100 && raw.x! < b.x + b.width && raw.y! >= b.y - 50 && raw.y! < b.y + b.height;
      });
      if (visible) {
        return { width, height, x: raw.x, y: raw.y, isMaximized: Boolean(raw.isMaximized) };
      }
    }
    return { width, height, isMaximized: Boolean(raw.isMaximized) };
  } catch {
    return defaults;
  }
}

function saveWindowState(win: BrowserWindow): void {
  try {
    const isMax = win.isMaximized();
    const bounds = isMax ? win.getNormalBounds() : win.getBounds();
    fs.mkdirSync(app.getPath("userData"), { recursive: true });
    fs.writeFileSync(
      getWindowStatePath(),
      JSON.stringify({ ...bounds, isMaximized: isMax }, null, 2),
      "utf8"
    );
  } catch {}
}

function getActiveDataDir(): string {
  const userData = app.getPath("userData");
  const cfgPath = path.join(userData, "storage-config.json");
  try {
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as { customDataDir?: string };
      if (parsed?.customDataDir && fs.existsSync(parsed.customDataDir)) {
        return parsed.customDataDir;
      }
    }
  } catch {}
  const def = path.join(userData, "data");
  fs.mkdirSync(def, { recursive: true });
  return def;
}

function sendToRenderer(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function emitUpdateState(payload: UpdateStatusPayload): void {
  sendToRenderer("ambo:update-state", payload);
}

function compareVersions(a: string, b: string): number {
  const cleanA = a.replace(/^v/i, "").split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
  const cleanB = b.replace(/^v/i, "").split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(cleanA.length, cleanB.length, 3);
  for (let i = 0; i < len; i++) {
    const va = cleanA[i] || 0;
    const vb = cleanB[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

function isMacCodeSigned(): boolean {
  if (process.platform !== "darwin" || !app.isPackaged) return false;
  try {
    const appBundle = path.resolve(process.execPath, "..", "..", "..");
    // `codesign -dvvv` writes signing details to stderr
    const res = spawnSync("codesign", ["-dvvv", appBundle], {
      encoding: "utf8",
      timeout: 3000,
    });
    if (res.status !== 0) return false;
    const out = `${res.stdout || ""}\n${res.stderr || ""}`;
    return !/Signature=adhoc/i.test(out) && /Authority=Developer ID Application/i.test(out);
  } catch {
    return false;
  }
}

function fetchJsonHttps<T>(url: string, redirects = 0): Promise<{ status: number; data: T | null }> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          "User-Agent": `Ambo-AI/${app.getVersion()}`,
          Accept: "application/vnd.github+json",
        },
        timeout: 10_000,
      },
      (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 4) {
          res.resume();
          fetchJsonHttps<T>(res.headers.location, redirects + 1).then(resolve, reject);
          return;
        }
        let body = "";
        res.on("data", (d) => (body += d.toString()));
        res.on("end", () => {
          if (res.statusCode === 404) {
            resolve({ status: 404, data: null });
            return;
          }
          if (!res.statusCode || res.statusCode >= 400) {
            reject(new Error(`GitHub API HTTP ${res.statusCode}`));
            return;
          }
          try {
            resolve({ status: res.statusCode, data: JSON.parse(body) as T });
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("Request timed out"));
    });
  });
}

function downloadFileWithProgress(
  url: string,
  destPath: string,
  onProgress: (percent: number) => void,
  redirects = 0
): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: { "User-Agent": `Ambo-AI/${app.getVersion()}` },
        timeout: 30_000,
      },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location &&
          redirects < 6
        ) {
          res.resume();
          downloadFileWithProgress(res.headers.location, destPath, onProgress, redirects + 1).then(
            resolve,
            reject
          );
          return;
        }
        if (!res.statusCode || res.statusCode >= 400) {
          reject(new Error(`Download failed (HTTP ${res.statusCode})`));
          return;
        }
        const total = parseInt(res.headers["content-length"] || "0", 10) || 0;
        let received = 0;
        let lastPct = -1;
        const out = fs.createWriteStream(destPath);
        res.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (total > 0) {
            const pct = Math.min(99, Math.round((received / total) * 100));
            if (pct !== lastPct) {
              lastPct = pct;
              onProgress(pct);
            }
          }
        });
        res.pipe(out);
        out.on("finish", () => {
          out.close(() => resolve());
        });
        out.on("error", reject);
      }
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("Update download timed out"));
    });
  });
}

function pickMacZipAsset(assets: GithubReleaseAsset[]): GithubReleaseAsset | null {
  const zips = assets.filter((a) => a.name.toLowerCase().endsWith(".zip") && a.name.toLowerCase().includes("mac"));
  if (zips.length === 0) {
    return assets.find((a) => a.name.toLowerCase().endsWith(".zip")) || null;
  }
  const arch = process.arch; // arm64 | x64
  const exact = zips.find((a) => a.name.toLowerCase().includes(arch));
  if (exact) return exact;
  return zips.find((a) => !a.name.toLowerCase().includes("arm64") && !a.name.toLowerCase().includes("x64")) || zips[0];
}

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => {
      srv.close(() => resolve(true));
    });
    srv.listen(port, "127.0.0.1");
  });
}

async function findAvailablePort(): Promise<number> {
  if (await isPortAvailable(PREFERRED_PORT)) {
    return PREFERRED_PORT;
  }
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const p = addr.port;
        srv.close(() => resolve(p));
      } else {
        srv.close(() => reject(new Error("Could not allocate local port")));
      }
    });
  });
}

function readTailLog(logPath: string, maxLines = 30): string {
  try {
    if (!fs.existsSync(logPath)) return "";
    const raw = fs.readFileSync(logPath, "utf8");
    const lines = raw.trim().split(/\r?\n/);
    return lines.slice(-maxLines).join("\n");
  } catch {
    return "";
  }
}

function waitForServerReady(
  url: string,
  proc: ChildProcess,
  logPath: string,
  timeoutMs = 45_000
): Promise<void> {
  const start = Date.now();
  let lastHealthError = "";

  return new Promise((resolve, reject) => {
    let done = false;
    const failWithLog = (prefix: string) => {
      if (done) return;
      done = true;
      const tail = readTailLog(logPath, 30);
      const details = [prefix, lastHealthError, tail ? `Recent server log:\n${tail}` : ""]
        .filter(Boolean)
        .join("\n\n");
      reject(new Error(details));
    };

    proc.once("exit", (code, signal) => {
      if (!done) {
        failWithLog(`Ambo AI local backend exited unexpectedly (code=${code}, signal=${signal}).`);
      }
    });

    const probe = () => {
      if (done) return;
      if (proc.exitCode !== null) {
        failWithLog(`Ambo AI local backend exited early with code ${proc.exitCode}.`);
        return;
      }
      if (Date.now() - start > timeoutMs) {
        failWithLog("Ambo AI local backend timed out starting.");
        return;
      }
      const req = http.get(`${url}/api/system/health`, { timeout: 2000 }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d.toString()));
        res.on("end", () => {
          if (done) return;
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 400) {
            done = true;
            resolve();
          } else {
            lastHealthError = `Health check HTTP ${res.statusCode}: ${body.slice(0, 300)}`;
            setTimeout(probe, 250);
          }
        });
      });
      req.on("error", (err) => {
        lastHealthError = err.message;
        setTimeout(probe, 250);
      });
      req.on("timeout", () => {
        req.destroy();
        setTimeout(probe, 250);
      });
    };
    probe();
  });
}

async function stopBackendGracefully(): Promise<void> {
  const proc = serverProcess;
  if (!proc || proc.killed) return;
  const activeUrl = serverUrl;
  serverProcess = null;

  // Ask backend HTTP endpoint to checkpoint SQLite WAL cleanly first (especially important on Windows)
  if (activeUrl) {
    await new Promise<void>((resolve) => {
      const req = http.request(`${activeUrl}/api/system/shutdown`, { method: "POST", timeout: 1200 }, (res) => {
        res.resume();
        resolve();
      });
      req.on("error", () => resolve());
      req.on("timeout", () => {
        req.destroy();
        resolve();
      });
      req.end();
    });
  }

  if (proc.exitCode !== null) return;

  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    proc.once("exit", done);
    try {
      proc.kill("SIGTERM");
    } catch {
      done();
    }
    setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
      done();
    }, 4000);
  });
}

async function startBackendIfNeeded(): Promise<string> {
  if (process.env.AMBO_DEV_URL) {
    return process.env.AMBO_DEV_URL;
  }

  const port = await findAvailablePort();
  const url = `http://127.0.0.1:${port}`;
  const isPackaged = app.isPackaged;
  const rootDir = path.resolve(__dirname, "..");

  const standaloneDir = isPackaged
    ? path.join(process.resourcesPath, "standalone")
    : path.join(rootDir, "build-stage", "standalone");
  const serverEntry = path.join(standaloneDir, "server.js");

  if (!fs.existsSync(serverEntry)) {
    throw new Error(`Standalone server entry not found at ${serverEntry}`);
  }

  const resourcesDir = isPackaged ? process.resourcesPath : path.join(rootDir, "build-stage");
  const userDataDir = app.getPath("userData");
  fs.mkdirSync(userDataDir, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    NODE_ENV: "production",
    HOSTNAME: "127.0.0.1",
    PORT: String(port),
    AMBO_DESKTOP: "1",
    AMBO_USER_DATA_DIR: userDataDir,
    AMBO_RESOURCES_DIR: resourcesDir,
    AMBO_APP_DIR: standaloneDir,
    AMBO_FONTS_DIR: path.join(resourcesDir, "fonts"),
    AMBO_BRAND_DIR: path.join(standaloneDir, "public", "brand", "garden"),
    AMBO_PYTHON_WORKER_DIR: path.join(resourcesDir, "python-worker"),
    AMBO_BIN_DIR: path.join(resourcesDir, "bin"),
  };

  if (isPackaged && fs.existsSync(path.join(rootDir, "data", "amboai.db"))) {
    env.AMBO_LEGACY_DATA_DIR = path.join(rootDir, "data");
  }

  const logPath = path.join(userDataDir, "ambo-desktop-server.log");
  const logStream = fs.createWriteStream(logPath, { flags: "a" });

  serverProcess = spawn(process.execPath, [serverEntry], {
    cwd: standaloneDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  serverProcess.stdout?.pipe(logStream);
  serverProcess.stderr?.pipe(logStream);
  serverProcess.on("exit", (code) => {
    logStream.write(`\n[Ambo Server] exited with code ${code}\n`);
  });

  await waitForServerReady(url, serverProcess, logPath, 45_000);
  return url;
}

function getLoadingScreenDataUrl(): string {
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Ambo AI</title>
<style>
  body {
    margin: 0; height: 100vh; display: flex; flex-direction: column;
    align-items: center; justify-content: center;
    background: #F7F8FA; color: #0D1F28;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  .card {
    background: #fff; border: 1px solid #E5EAEF; border-radius: 20px;
    padding: 36px 44px; text-align: center; box-shadow: 0 8px 30px rgba(0,42,60,0.06);
  }
  .spinner {
    width: 34px; height: 34px; margin: 0 auto 16px;
    border: 3px solid #E5EAEF; border-top-color: #1D3519;
    border-radius: 50%; animation: spin 0.8s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
  h1 { margin: 0; font-size: 18px; font-weight: 600; color: #002A3C; }
  p { margin: 8px 0 0; font-size: 13px; color: #4E6470; }
</style>
</head>
<body>
  <div class="card">
    <div class="spinner"></div>
    <h1>Starting Ambo AI</h1>
    <p>Loading your local sermons, clips, and workspace...</p>
  </div>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function buildAppMenu(): void {
  const isMac = process.platform === "darwin";
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" as const },
              { type: "separator" as const },
              {
                label: "Check for Updates...",
                click: () => sendToRenderer("ambo:menu-action", "check-updates"),
              },
              {
                label: "Settings...",
                accelerator: "CmdOrCtrl+,",
                click: () => sendToRenderer("ambo:menu-action", "open-settings"),
              },
              { type: "separator" as const },
              { role: "services" as const },
              { type: "separator" as const },
              { role: "hide" as const },
              { role: "hideOthers" as const },
              { role: "unhide" as const },
              { type: "separator" as const },
              { role: "quit" as const },
            ],
          },
        ]
      : []),
    {
      label: "File",
      submenu: [
        {
          label: "New Sermon",
          accelerator: "CmdOrCtrl+N",
          click: () => sendToRenderer("ambo:menu-action", "new-sermon"),
        },
        {
          label: "Open Local Data Folder",
          click: () => {
            void shell.openPath(getActiveDataDir());
          },
        },
        ...(!isMac
          ? [
              { type: "separator" as const },
              {
                label: "Settings...",
                accelerator: "CmdOrCtrl+,",
                click: () => sendToRenderer("ambo:menu-action", "open-settings"),
              },
              {
                label: "Check for Updates...",
                click: () => sendToRenderer("ambo:menu-action", "check-updates"),
              },
              { type: "separator" as const },
              { role: "quit" as const },
            ]
          : [{ role: "close" as const }]),
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "delete" },
        { type: "separator" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Window",
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        ...(isMac
          ? [{ type: "separator" as const }, { role: "front" as const }]
          : [{ role: "close" as const }]),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function wireAutoUpdaterEvents(): void {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on("download-progress", (prog) => {
    emitUpdateState({
      state: "downloading",
      version: app.getVersion(),
      percent: Math.round(prog.percent || 0),
      message: `Downloading update (${Math.round(prog.percent || 0)}%)...`,
    });
  });

  autoUpdater.on("update-downloaded", (info) => {
    updateDownloadedViaElectronUpdater = true;
    emitUpdateState({
      state: "downloaded",
      version: app.getVersion(),
      latestVersion: info.version,
      message: `Version ${info.version} ready to install!`,
      canAutoInstall: true,
    });
  });

  autoUpdater.on("error", (err) => {
    emitUpdateState({
      state: "error",
      version: app.getVersion(),
      error: err?.message || "Auto-update error",
    });
  });
}

async function checkUpdatesUnified(): Promise<UpdateStatusPayload> {
  const currentVersion = app.getVersion();
  emitUpdateState({ state: "checking", version: currentVersion, message: "Checking GitHub Releases..." });

  // First check GitHub Releases API directly for clean, resilient status & release notes
  try {
    const apiUrl = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
    const { status, data } = await fetchJsonHttps<GithubReleaseResponse>(apiUrl);

    if (status === 404 || !data || !data.tag_name) {
      const payload: UpdateStatusPayload = {
        state: "up-to-date",
        version: currentVersion,
        latestVersion: currentVersion,
        message: `You are running Ambo AI v${currentVersion}. No newer GitHub Release has been published yet.`,
      };
      emitUpdateState(payload);
      return payload;
    }

    latestGithubRelease = data;
    const latestVersion = data.tag_name.replace(/^v/i, "");
    const cmp = compareVersions(latestVersion, currentVersion);

    if (cmp <= 0) {
      const payload: UpdateStatusPayload = {
        state: "up-to-date",
        version: currentVersion,
        latestVersion,
        releaseUrl: data.html_url,
        message: `Ambo AI v${currentVersion} is up to date!`,
      };
      emitUpdateState(payload);
      return payload;
    }

    const canAutoInstall =
      app.isPackaged &&
      (process.platform !== "darwin" ||
        isMacCodeSigned() ||
        Boolean(pickMacZipAsset(data.assets || [])));

    if (app.isPackaged && (process.platform !== "darwin" || isMacCodeSigned())) {
      try {
        await autoUpdater.checkForUpdates();
      } catch {
        // Ignore and still present GitHub Release info
      }
    }

    const payload: UpdateStatusPayload = {
      state: "available",
      version: currentVersion,
      latestVersion,
      releaseNotes: data.body || data.name || `Ambo AI v${latestVersion}`,
      releaseUrl: data.html_url,
      canAutoInstall,
      message: `Version ${latestVersion} is ready to download.`,
    };
    emitUpdateState(payload);
    return payload;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Could not check GitHub Releases.";
    const payload: UpdateStatusPayload = {
      state: "error",
      version: currentVersion,
      error: msg,
    };
    emitUpdateState(payload);
    return payload;
  }
}

async function performMacZipUpdate(release: GithubReleaseResponse): Promise<{ ok: boolean; error?: string; openedExternal?: boolean }> {
  const asset = pickMacZipAsset(release.assets || []);
  if (!asset) {
    if (release.html_url) {
      await shell.openExternal(release.html_url);
      return { ok: true, openedExternal: true };
    }
    return { ok: false, error: "No macOS .zip update asset found in this GitHub Release." };
  }

  const currentVersion = app.getVersion();
  const latestVersion = (release.tag_name || "").replace(/^v/i, "");
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ambo-update-"));
  const zipPath = path.join(tmpRoot, asset.name);
  const unpackDir = path.join(tmpRoot, "unpacked");
  fs.mkdirSync(unpackDir, { recursive: true });

  emitUpdateState({
    state: "downloading",
    version: currentVersion,
    latestVersion,
    percent: 1,
    message: `Downloading ${asset.name}...`,
  });

  await downloadFileWithProgress(asset.browser_download_url, zipPath, (percent) => {
    emitUpdateState({
      state: "downloading",
      version: currentVersion,
      latestVersion,
      percent,
      message: `Downloading Ambo AI v${latestVersion} (${percent}%)...`,
    });
  });

  emitUpdateState({
    state: "installing",
    version: currentVersion,
    latestVersion,
    percent: 100,
    message: "Unpacking & installing update (your sermons & prompts stay safe)...",
  });

  execFileSync("ditto", ["-x", "-k", zipPath, unpackDir], { timeout: 60_000 });
  const entries = fs.readdirSync(unpackDir);
  const appName = entries.find((e) => e.endsWith(".app"));
  if (!appName) {
    throw new Error("Downloaded archive did not contain an .app bundle.");
  }
  const newAppPath = path.join(unpackDir, appName);
  try {
    execFileSync("xattr", ["-cr", newAppPath], { timeout: 15_000 });
  } catch {}

  const currentAppBundle = path.resolve(process.execPath, "..", "..", "..");
  let targetAppPath = currentAppBundle;
  try {
    fs.accessSync(path.dirname(currentAppBundle), fs.constants.W_OK);
  } catch {
    const userApps = path.join(os.homedir(), "Applications");
    fs.mkdirSync(userApps, { recursive: true });
    targetAppPath = path.join(userApps, appName);
  }

  await stopBackendGracefully();

  const swapScript = path.join(tmpRoot, "swap-and-relaunch.sh");
  const scriptContent = `#!/usr/bin/env bash
set -euo pipefail
sleep 1
rm -rf "${targetAppPath}.old"
if [ -d "${targetAppPath}" ]; then
  mv "${targetAppPath}" "${targetAppPath}.old"
fi
mv "${newAppPath}" "${targetAppPath}"
rm -rf "${targetAppPath}.old"
xattr -cr "${targetAppPath}" >/dev/null 2>&1 || true
open -n "${targetAppPath}"
rm -rf "${tmpRoot}" >/dev/null 2>&1 || true
`;
  fs.writeFileSync(swapScript, scriptContent, { mode: 0o755 });

  const child = spawn("bash", [swapScript], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();

  isQuitting = true;
  setTimeout(() => app.quit(), 250);
  return { ok: true };
}

async function downloadAndInstallUpdate(): Promise<{ ok: boolean; error?: string; openedExternal?: boolean }> {
  try {
    if (!app.isPackaged) {
      if (latestGithubRelease?.html_url) {
        await shell.openExternal(latestGithubRelease.html_url);
        return { ok: true, openedExternal: true };
      }
      return { ok: false, error: "Self-update runs in packaged desktop builds. Opening GitHub Releases instead." };
    }

    if (process.platform === "darwin" && !isMacCodeSigned()) {
      if (!latestGithubRelease) {
        await checkUpdatesUnified();
      }
      if (!latestGithubRelease) {
        return { ok: false, error: "No GitHub Release metadata loaded." };
      }
      return await performMacZipUpdate(latestGithubRelease);
    }

    if (updateDownloadedViaElectronUpdater) {
      await stopBackendGracefully();
      isQuitting = true;
      autoUpdater.quitAndInstall(false, true);
      return { ok: true };
    }

    emitUpdateState({
      state: "downloading",
      version: app.getVersion(),
      latestVersion: latestGithubRelease?.tag_name?.replace(/^v/i, ""),
      percent: 0,
      message: "Starting update download...",
    });

    await autoUpdater.downloadUpdate();
    await stopBackendGracefully();
    isQuitting = true;
    autoUpdater.quitAndInstall(false, true);
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitUpdateState({
      state: "error",
      version: app.getVersion(),
      error: msg,
    });
    return { ok: false, error: msg };
  }
}

function createWindow(): BrowserWindow {
  const state = loadWindowState();
  const win = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 940,
    minHeight: 620,
    title: "Ambo AI",
    backgroundColor: "#F7F8FA",
    show: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (state.isMaximized) {
    win.maximize();
  }

  win.on("resize", () => saveWindowState(win));
  win.on("move", () => saveWindowState(win));
  win.on("close", () => saveWindowState(win));

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http://127.0.0.1:") || url.startsWith("http://localhost:")) {
      return { action: "allow" };
    }
    void shell.openExternal(url);
    return { action: "deny" };
  });

  win.webContents.on("will-navigate", (event, url) => {
    if (
      url.startsWith("data:") ||
      (serverUrl && url.startsWith(serverUrl)) ||
      url.startsWith("http://127.0.0.1:") ||
      url.startsWith("http://localhost:")
    ) {
      return;
    }
    event.preventDefault();
    void shell.openExternal(url);
  });

  win.webContents.session.on("will-download", (_event, item) => {
    item.once("done", (_ev, downloadState) => {
      if (downloadState === "completed") {
        sendToRenderer("ambo:download-completed", {
          fileName: item.getFilename(),
          savedPath: item.getSavePath(),
        });
      }
    });
  });

  void win.loadURL(getLoadingScreenDataUrl());
  return win;
}

function registerIpcHandlers(): void {
  ipcMain.handle("ambo:get-version", () => app.getVersion());

  ipcMain.handle("ambo:pick-folder", async (_event, customTitle?: string) => {
    if (!mainWindow) return { cancelled: true };
    const result = await dialog.showOpenDialog(mainWindow, {
      title: customTitle || "Choose Folder for Ambo AI",
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { cancelled: true };
    }
    return { cancelled: false, path: result.filePaths[0] };
  });

  ipcMain.handle("ambo:pick-media-file", async (_event, customTitle?: string) => {
    if (!mainWindow) return { cancelled: true };
    const result = await dialog.showOpenDialog(mainWindow, {
      title: customTitle || "Choose Video or Audio File",
      properties: ["openFile"],
      filters: [
        {
          name: "Video & Audio",
          extensions: [
            "mp4",
            "mov",
            "m4v",
            "mkv",
            "webm",
            "avi",
            "mxf",
            "mts",
            "m2ts",
            "mp3",
            "wav",
            "m4a",
            "aac",
            "flac",
            "ogg",
          ],
        },
        { name: "All Files", extensions: ["*"] },
      ],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { cancelled: true };
    }
    const filePath = result.filePaths[0];
    let sizeBytes = 0;
    try {
      sizeBytes = fs.statSync(filePath).size;
    } catch {}
    return {
      cancelled: false,
      path: filePath,
      fileName: path.basename(filePath),
      sizeBytes,
    };
  });

  ipcMain.handle("ambo:reveal-in-folder", async (_event, targetPath: string) => {
    if (!targetPath || !targetPath.trim()) return false;
    const resolved = path.resolve(
      targetPath.startsWith("~/") || targetPath.startsWith("~\\")
        ? path.join(os.homedir(), targetPath.slice(2))
        : targetPath
    );
    if (!fs.existsSync(resolved)) {
      const parent = path.dirname(resolved);
      if (fs.existsSync(parent)) {
        await shell.openPath(parent);
        return true;
      }
      return false;
    }
    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      await shell.openPath(resolved);
    } else {
      shell.showItemInFolder(resolved);
    }
    return true;
  });

  ipcMain.handle("ambo:open-data-folder", async () => {
    const dir = getActiveDataDir();
    fs.mkdirSync(dir, { recursive: true });
    await shell.openPath(dir);
    return true;
  });

  ipcMain.handle("ambo:check-for-updates", async () => checkUpdatesUnified());
  ipcMain.handle("ambo:download-and-install-update", async () => downloadAndInstallUpdate());

  ipcMain.handle("ambo:quit-app", async () => {
    isQuitting = true;
    await stopBackendGracefully();
    app.quit();
  });
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    buildAppMenu();
    registerIpcHandlers();
    wireAutoUpdaterEvents();

    mainWindow = createWindow();
    mainWindow.on("closed", () => {
      mainWindow = null;
    });

    try {
      serverUrl = await startBackendIfNeeded();
      if (mainWindow && !mainWindow.isDestroyed()) {
        await mainWindow.loadURL(serverUrl);
      }
      // Quietly check GitHub Releases a few seconds after launch
      setTimeout(() => {
        void checkUpdatesUnified().catch(() => {});
      }, 4500);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      dialog.showErrorBox("Ambo AI Startup Error", msg);
      app.quit();
    }
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0 && serverUrl) {
      mainWindow = createWindow();
      void mainWindow.loadURL(serverUrl);
    }
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  app.on("before-quit", (event) => {
    if (!isQuitting && serverProcess) {
      event.preventDefault();
      isQuitting = true;
      void stopBackendGracefully().finally(() => {
        app.quit();
      });
    }
  });
}
