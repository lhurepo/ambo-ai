const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const ARCH_NAMES = {
  0: "ia32",
  1: "x64",
  2: "armv7l",
  3: "arm64",
  4: "universal",
};

function copyDereferencedSync(src, dest) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      copyDereferencedSync(path.join(src, name), path.join(dest, name));
    }
  } else if (st.isFile()) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    if ((st.mode & 0o111) !== 0 && process.platform !== "win32") {
      try {
        fs.chmodSync(dest, st.mode);
      } catch {}
    }
  }
}

function stageArchMediaBinaries(rootDir, resourcesDir, platform, targetArch) {
  if (!platform || targetArch === "universal") return;

  const binDir = path.join(resourcesDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });

  const ext = platform === "win32" ? ".exe" : "";
  const destFfmpeg = path.join(binDir, `ffmpeg${ext}`);
  const destFfprobe = path.join(binDir, `ffprobe${ext}`);

  // 1. Arch-matched ffprobe binary from ffprobe-static
  const srcFfprobe = path.join(
    rootDir,
    "node_modules",
    "ffprobe-static",
    "bin",
    platform,
    targetArch,
    `ffprobe${ext}`
  );
  if (fs.existsSync(srcFfprobe)) {
    fs.rmSync(destFfprobe, { force: true });
    fs.copyFileSync(srcFfprobe, destFfprobe);
    if (platform !== "win32") fs.chmodSync(destFfprobe, 0o755);
    console.log(`[after-pack] Staged ${platform}-${targetArch} ffprobe -> ${destFfprobe}`);
  }

  // 2. Arch-matched ffmpeg binary (host fast-copy or ffmpeg-static downloader for cross-arch targets)
  if (platform === process.platform && targetArch === process.arch) {
    try {
      const hostFfmpeg = require("ffmpeg-static");
      if (hostFfmpeg && fs.existsSync(hostFfmpeg)) {
        fs.rmSync(destFfmpeg, { force: true });
        fs.copyFileSync(hostFfmpeg, destFfmpeg);
        if (platform !== "win32") fs.chmodSync(destFfmpeg, 0o755);
        console.log(`[after-pack] Staged host ${platform}-${targetArch} ffmpeg -> ${destFfmpeg}`);
      }
    } catch (e) {
      console.warn("[after-pack] ffmpeg-static warning:", e.message);
    }
  } else {
    try {
      const installScript = path.join(rootDir, "node_modules", "ffmpeg-static", "install.js");
      if (fs.existsSync(installScript)) {
        fs.rmSync(destFfmpeg, { force: true });
        console.log(`[after-pack] Fetching ${platform}-${targetArch} ffmpeg binary...`);
        execFileSync(process.execPath, [installScript], {
          cwd: path.dirname(installScript),
          env: {
            ...process.env,
            CI: "1",
            FFMPEG_BIN: destFfmpeg,
            npm_config_platform: platform,
            npm_config_arch: targetArch,
          },
          stdio: "inherit",
        });
        if (platform !== "win32" && fs.existsSync(destFfmpeg)) {
          fs.chmodSync(destFfmpeg, 0o755);
        }
      }
    } catch (e) {
      console.warn(`[after-pack] Cross-arch ffmpeg fetch (${platform}-${targetArch}) warning:`, e.message);
    }
  }

  if (platform !== "win32") {
    for (const file of fs.readdirSync(binDir)) {
      try {
        fs.chmodSync(path.join(binDir, file), 0o755);
      } catch {}
    }
  }
}

exports.default = async function afterPack(context) {
  const rootDir = path.resolve(__dirname, "..");
  const srcNodeModules = path.join(rootDir, "build-stage", "standalone", "node_modules");

  const resourcesDir =
    context.electronPlatformName === "darwin"
      ? path.join(
          context.appOutDir,
          `${context.packager.appInfo.productFilename}.app`,
          "Contents",
          "Resources"
        )
      : path.join(context.appOutDir, "resources");

  const destStandalone = path.join(resourcesDir, "standalone");
  const destNodeModules = path.join(destStandalone, "node_modules");

  if (!fs.existsSync(srcNodeModules)) {
    throw new Error(`[after-pack] Missing staged standalone node_modules at ${srcNodeModules}`);
  }

  console.log(`[after-pack] Copying dereferenced standalone node_modules -> ${destNodeModules}`);
  fs.rmSync(destNodeModules, { recursive: true, force: true });
  copyDereferencedSync(srcNodeModules, destNodeModules);

  const targetArch = ARCH_NAMES[context.arch] || process.arch;
  stageArchMediaBinaries(rootDir, resourcesDir, context.electronPlatformName, targetArch);
};
