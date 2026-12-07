import assert from "assert";
import { execFileSync, spawn } from "child_process";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(rootDir, "dist");
const useSystemNode = process.argv.includes("--use-system-node");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

function findPackagedTargets() {
  if (process.platform === "darwin") {
    const macDirs = fs
      .readdirSync(distDir)
      .filter((d) => d === "mac" || d.startsWith("mac-"))
      .map((d) => {
        const expectedArch = d === "mac-arm64" ? "arm64" : d === "mac" || d === "mac-x64" ? "x64" : process.arch;
        const appDir = path.join(distDir, d, "Ambo AI.app");
        const resourcesDir = path.join(appDir, "Contents", "Resources");
        return {
          name: d,
          expectedArch,
          appDir,
          electronBin: path.join(appDir, "Contents", "MacOS", "Ambo AI"),
          resourcesDir,
        };
      })
      .filter((t) => fs.existsSync(t.appDir));

    if (macDirs.length === 0) {
      throw new Error(`No packaged .app found under ${distDir}`);
    }
    return macDirs;
  }

  if (process.platform === "win32") {
    const winDir = path.join(distDir, "win-unpacked");
    if (!fs.existsSync(winDir)) {
      throw new Error(`Missing unpacked Windows build at ${winDir}`);
    }
    return [
      {
        name: "win-unpacked",
        expectedArch: "x64",
        appDir: winDir,
        electronBin: path.join(winDir, "Ambo AI.exe"),
        resourcesDir: path.join(winDir, "resources"),
      },
    ];
  }

  const linuxDir = path.join(distDir, "linux-unpacked");
  if (!fs.existsSync(linuxDir)) {
    throw new Error(`Missing unpacked Linux build at ${linuxDir}`);
  }
  return [
    {
      name: "linux-unpacked",
      expectedArch: "x64",
      appDir: linuxDir,
      electronBin: path.join(linuxDir, "amboai"),
      resourcesDir: path.join(linuxDir, "resources"),
    },
  ];
}

function verifyMacBundles(targets) {
  for (const t of targets) {
    const sigDir = path.join(t.appDir, "Contents", "_CodeSignature");
    assert.ok(fs.existsSync(sigDir), `Missing Contents/_CodeSignature in ${t.appDir}`);

    execFileSync("codesign", ["--verify", "--deep", "--strict", "--verbose=2", t.appDir], {
      stdio: "inherit",
    });

    const ffmpegBin = path.join(t.resourcesDir, "bin", "ffmpeg");
    assert.ok(fs.existsSync(ffmpegBin), `Missing bundled ffmpeg at ${ffmpegBin}`);
    const fileOut = execFileSync("file", [ffmpegBin], { encoding: "utf8" });
    if (t.expectedArch === "arm64") {
      assert.ok(/arm64/i.test(fileOut), `Expected arm64 ffmpeg in ${t.name}, got: ${fileOut}`);
    } else if (t.expectedArch === "x64") {
      assert.ok(/x86_64/i.test(fileOut), `Expected x86_64 ffmpeg in ${t.name}, got: ${fileOut}`);
    }
    console.log(`[smoke] Verified macOS signature & ${t.expectedArch} binaries for ${t.name}`);
  }
}

async function stopProc(proc) {
  if (!proc || proc.killed || proc.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
      resolve();
    }, 5000);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      proc.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

async function runRuntimeSmoke(target) {
  const standDir = path.join(target.resourcesDir, "standalone");
  const serverJs = path.join(standDir, "server.js");
  assert.ok(fs.existsSync(serverJs), `Missing standalone server.js at ${serverJs}`);

  const execBin = useSystemNode ? process.execPath : target.electronBin;
  assert.ok(fs.existsSync(execBin), `Missing runtime binary at ${execBin}`);

  const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), "ambo-smoke-"));
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let logs = "";

  const proc = spawn(execBin, [serverJs], {
    cwd: standDir,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      NODE_ENV: "production",
      HOSTNAME: "127.0.0.1",
      PORT: String(port),
      AMBO_DESKTOP: "1",
      AMBO_USER_DATA_DIR: tmpUserData,
      AMBO_RESOURCES_DIR: target.resourcesDir,
      AMBO_APP_DIR: standDir,
      AMBO_FONTS_DIR: path.join(target.resourcesDir, "fonts"),
      AMBO_BRAND_DIR: path.join(standDir, "public", "brand", "garden"),
      AMBO_PYTHON_WORKER_DIR: path.join(target.resourcesDir, "python-worker"),
      AMBO_BIN_DIR: path.join(target.resourcesDir, "bin"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  proc.stdout.on("data", (d) => (logs += d.toString()));
  proc.stderr.on("data", (d) => (logs += d.toString()));

  try {
    let health = null;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) {
        throw new Error(`Server exited early (${proc.exitCode}):\n${logs}`);
      }
      try {
        const res = await fetch(`${baseUrl}/api/system/health`);
        if (res.ok) {
          health = await res.json();
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }

    assert.ok(health, `Health endpoint timed out:\n${logs}`);
    assert.strictEqual(health.ok, true, "Expected health.ok === true");
    assert.strictEqual(health.dbReady, true, "Expected health.dbReady === true");
    console.log("[smoke] Health OK:", health);

    const rootRes = await fetch(`${baseUrl}/`, { redirect: "manual" });
    assert.strictEqual(rootRes.status, 307, `Expected / to redirect to /dashboard, got ${rootRes.status}`);
    assert.ok(
      (rootRes.headers.get("location") || "").endsWith("/dashboard"),
      `Unexpected root redirect location: ${rootRes.headers.get("location")}`
    );

    for (const route of ["/dashboard", "/settings", "/prompt-library"]) {
      const pageRes = await fetch(`${baseUrl}${route}`);
      const html = await pageRes.text();
      assert.strictEqual(pageRes.status, 200, `Route ${route} returned ${pageRes.status}\n${logs}`);
      assert.ok(!html.includes("Application error"), `Route ${route} rendered Next Application error!`);
    }
    console.log("[smoke] App routes rendered cleanly without Application error");

    const sampleRes = await fetch(`${baseUrl}/api/sermons/sample`, { method: "POST" });
    assert.strictEqual(sampleRes.status, 200, "Sample sermon POST failed");
    const { sermonId } = await sampleRes.json();
    assert.ok(sermonId, "Expected sermonId");

    let detail = null;
    const pollEnd = Date.now() + 90_000;
    while (Date.now() < pollEnd) {
      const dRes = await fetch(`${baseUrl}/api/sermons/${sermonId}`);
      assert.strictEqual(dRes.status, 200);
      detail = await dRes.json();
      if (detail.sermon.status === "completed") break;
      if (detail.sermon.status === "error") {
        throw new Error(`Sample sermon failed: ${detail.sermon.errorMessage}`);
      }
      await new Promise((r) => setTimeout(r, 750));
    }
    assert.strictEqual(detail.sermon.status, "completed", "Sample sermon pipeline did not finish");
    assert.ok(detail.clips.length > 0, "Expected sample clips > 0");
    console.log(`[smoke] Sample sermon completed OK (${detail.clips.length} clips)`);

    const mediaRes = await fetch(`${baseUrl}/api/sermons/${sermonId}/media`, {
      headers: { Range: "bytes=0-1023" },
    });
    assert.strictEqual(mediaRes.status, 206, `Expected HTTP 206 Range media stream, got ${mediaRes.status}`);
    console.log("[smoke] Sample media Range streaming OK (206)");

    const editedText = "## Smoke Test Edited Overview\n\nVerified SQLite persistence.";
    const editRes = await fetch(`${baseUrl}/api/sermons/${sermonId}/assets/regenerate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ assetType: "overview", manualContent: editedText }),
    });
    assert.strictEqual(editRes.status, 200, "Manual asset edit failed");
    const afterEdit = await (await fetch(`${baseUrl}/api/sermons/${sermonId}`)).json();
    assert.strictEqual(afterEdit.assets.overview, editedText, "Edited asset did not persist");
    console.log("[smoke] Manual edit persistence OK");

    const pdfRes = await fetch(`${baseUrl}/api/sermons/${sermonId}/pdf`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        documentTitle: "Smoke Test Guide",
        sections: [{ assetType: "overview", title: "Overview", content: "Grace and peace." }],
        includeNoteLines: false,
      }),
    });
    assert.strictEqual(pdfRes.status, 200, "PDF generation failed");
    const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
    assert.strictEqual(pdfBuf.subarray(0, 5).toString("ascii"), "%PDF-", "Expected %PDF- header");
    console.log(`[smoke] PDF export OK (${pdfBuf.length} bytes)`);

    const zipRes = await fetch(`${baseUrl}/api/system/backup?format=zip`);
    assert.strictEqual(zipRes.status, 200, "Backup ZIP failed");
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    assert.strictEqual(zipBuf.readUInt32LE(0), 0x04034b50, "Expected ZIP magic header");
    console.log(`[smoke] Backup ZIP OK (${zipBuf.length} bytes)`);

    await stopProc(proc);
  } finally {
    await stopProc(proc).catch(() => {});
    fs.rmSync(tmpUserData, { recursive: true, force: true });
  }
}

const targets = findPackagedTargets();
if (process.platform === "darwin") {
  verifyMacBundles(targets);
}

// Run full runtime smoke test on the native host architecture target
const nativeTarget = targets.find((t) => t.expectedArch === process.arch) || targets[0];
console.log(`[smoke] Booting ${nativeTarget.name} (${useSystemNode ? "node" : "electron"})...`);
await runRuntimeSmoke(nativeTarget);
console.log("[smoke] ALL PACKAGED SMOKE CHECKS PASSED!");
