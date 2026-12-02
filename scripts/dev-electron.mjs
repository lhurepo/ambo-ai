import { spawn } from "child_process";
import http from "http";
import path from "path";
import { createRequire } from "module";
import { fileURLToPath } from "url";

const require = createRequire(import.meta.url);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const port = process.env.PORT || "3000";
const devUrl = `http://127.0.0.1:${port}`;

function waitForUrl(url, timeoutMs = 45_000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (Date.now() - start > timeoutMs) {
        return reject(new Error(`Timed out waiting for ${url}`));
      }
      const req = http.get(`${url}/api/system/health`, { timeout: 1500 }, (res) => {
        res.resume();
        if (res.statusCode && res.statusCode < 500) resolve();
        else setTimeout(tick, 400);
      });
      req.on("error", () => setTimeout(tick, 400));
      req.on("timeout", () => {
        req.destroy();
        setTimeout(tick, 400);
      });
    };
    tick();
  });
}

const nextProc = spawn(
  process.platform === "win32" ? "pnpm.cmd" : "pnpm",
  ["exec", "next", "dev", "-H", "127.0.0.1", "-p", port],
  {
    cwd: rootDir,
    stdio: "inherit",
    env: {
      ...process.env,
      AMBO_DESKTOP: "1",
    },
  }
);

const electronBin = require("electron");
await waitForUrl(devUrl);

const electronProc = spawn(electronBin, [path.join(rootDir, "dist-electron", "main.cjs")], {
  cwd: rootDir,
  stdio: "inherit",
  env: {
    ...process.env,
    AMBO_DESKTOP: "1",
    AMBO_DEV_URL: devUrl,
  },
});

const cleanup = () => {
  try {
    nextProc.kill("SIGTERM");
  } catch {}
  try {
    electronProc.kill("SIGTERM");
  } catch {}
};

process.on("SIGINT", cleanup);
process.on("SIGTERM", cleanup);

electronProc.on("exit", (code) => {
  cleanup();
  process.exit(code ?? 0);
});
