const fs = require("fs");
const path = require("path");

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

  if (context.electronPlatformName !== "win32") {
    const binDir = path.join(resourcesDir, "bin");
    if (fs.existsSync(binDir)) {
      for (const file of fs.readdirSync(binDir)) {
        try {
          fs.chmodSync(path.join(binDir, file), 0o755);
        } catch {}
      }
    }
  }
};
