import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { createRequire } from "module";
import { fileURLToPath } from "url";

const require = createRequire(import.meta.url);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stageDir = path.join(rootDir, "build-stage");
const standaloneSrc = path.join(rootDir, ".next", "standalone");
const staticSrc = path.join(rootDir, ".next", "static");
const publicSrc = path.join(rootDir, "public");
const fontsSrc = path.join(rootDir, "data", "fonts");
const pythonSrc = path.join(rootDir, "python-worker");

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

function findFileRecursive(dir, targetName, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      findFileRecursive(full, targetName, results);
    } else if (ent.isFile() && ent.name === targetName) {
      results.push(full);
    }
  }
  return results;
}

export async function rebuildBetterSqliteForElectron(standaloneDir, targetArch = process.arch) {
  const electronPkg = JSON.parse(
    fs.readFileSync(require.resolve("electron/package.json"), "utf8")
  );
  const electronVersion = electronPkg.version;
  const { rebuild } = await import("@electron/rebuild");

  const bsqliteRoot = path.join(standaloneDir, "node_modules", "better-sqlite3");
  if (!fs.existsSync(bsqliteRoot)) {
    // Ensure top-level node_modules/better-sqlite3 exists inside standalone for @electron/rebuild
    const rootBsqlite = fs.realpathSync(path.join(rootDir, "node_modules", "better-sqlite3"));
    fs.mkdirSync(path.dirname(bsqliteRoot), { recursive: true });
    fs.cpSync(rootBsqlite, bsqliteRoot, { recursive: true, dereference: true, force: true });
  }

  console.log(
    `[prepare-standalone] Rebuilding better-sqlite3 for Electron ${electronVersion} (${targetArch})...`
  );
  await rebuild({
    buildPath: standaloneDir,
    electronVersion,
    arch: targetArch,
    onlyModules: ["better-sqlite3"],
    force: true,
  });

  const rebuiltBinary = path.join(bsqliteRoot, "build", "Release", "better_sqlite3.node");
  if (!fs.existsSync(rebuiltBinary)) {
    throw new Error(`Rebuilt better_sqlite3.node missing at ${rebuiltBinary}`);
  }

  // Sync rebuilt binary into any traced .pnpm copies inside standalone/node_modules
  const allBindings = findFileRecursive(path.join(standaloneDir, "node_modules"), "better_sqlite3.node");
  for (const bPath of allBindings) {
    if (path.resolve(bPath) !== path.resolve(rebuiltBinary)) {
      fs.copyFileSync(rebuiltBinary, bPath);
    }
  }
  console.log(`[prepare-standalone] Synced Electron ABI binary (${allBindings.length} binding(s)).`);
}

export async function prepareStandalone({ skipNextBuild = false, targetArch = process.arch } = {}) {
  if (!skipNextBuild || !fs.existsSync(path.join(standaloneSrc, "server.js"))) {
    console.log("[prepare-standalone] Running Next.js production build...");
    execFileSync(process.platform === "win32" ? "pnpm.cmd" : "pnpm", ["run", "build"], {
      cwd: rootDir,
      stdio: "inherit",
    });
  }

  if (!fs.existsSync(path.join(standaloneSrc, "server.js"))) {
    throw new Error(`Expected Next standalone server at ${path.join(standaloneSrc, "server.js")}`);
  }

  fs.rmSync(stageDir, { recursive: true, force: true });
  const standaloneDst = path.join(stageDir, "standalone");
  fs.mkdirSync(standaloneDst, { recursive: true });

  console.log("[prepare-standalone] Staging dereferenced standalone bundle...");
  copyDereferencedSync(standaloneSrc, standaloneDst);

  // Defensive fallback: if standalone was traced from a non-hoisted pnpm virtual store,
  // inspect .pnpm buckets in standaloneSrc (where owner dirs are real dirs and peer/transitive
  // siblings are symlinks). Hoist each owner & missing dep to top-level node_modules, and nest
  // any conflicting dependency version under its owner package so peers (e.g. readable-stream
  // 2.3.8 for lazystream vs 4.8.0) never shadow one another.
  const standaloneNm = path.join(standaloneDst, "node_modules");
  const srcPnpmDir = path.join(standaloneSrc, "node_modules", ".pnpm");
  const dstPnpmDir = path.join(standaloneNm, ".pnpm");
  if (fs.existsSync(srcPnpmDir)) {
    const readPkgVersion = (pkgDir) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")).version || "";
      } catch {
        return "";
      }
    };
    const listPkgEntries = (nmDir) => {
      const out = [];
      if (!fs.existsSync(nmDir)) return out;
      for (const ent of fs.readdirSync(nmDir)) {
        if (ent === ".pnpm" || ent === ".bin") continue;
        const full = path.join(nmDir, ent);
        if (ent.startsWith("@")) {
          for (const sub of fs.readdirSync(full)) {
            out.push({ pkgName: `${ent}/${sub}`, srcPath: path.join(full, sub) });
          }
        } else {
          out.push({ pkgName: ent, srcPath: full });
        }
      }
      return out;
    };

    const buckets = [];
    const globalNm = path.join(srcPnpmDir, "node_modules");
    for (const item of listPkgEntries(globalNm)) {
      const target = path.join(standaloneNm, item.pkgName);
      if (!fs.existsSync(target)) copyDereferencedSync(item.srcPath, target);
    }

    for (const storeName of fs.readdirSync(srcPnpmDir)) {
      if (storeName === "node_modules") continue;
      const nmDir = path.join(srcPnpmDir, storeName, "node_modules");
      if (!fs.existsSync(nmDir)) continue;
      const entries = listPkgEntries(nmDir);
      const owners = [];
      const siblings = [];
      for (const item of entries) {
        if (!fs.lstatSync(item.srcPath).isSymbolicLink()) {
          owners.push(item);
          const target = path.join(standaloneNm, item.pkgName);
          if (!fs.existsSync(target)) copyDereferencedSync(item.srcPath, target);
        } else {
          siblings.push(item);
        }
      }
      buckets.push({ owners, siblings });
    }

    for (const { owners, siblings } of buckets) {
      for (const dep of siblings) {
        const topTarget = path.join(standaloneNm, dep.pkgName);
        if (!fs.existsSync(topTarget)) {
          copyDereferencedSync(dep.srcPath, topTarget);
          continue;
        }
        const topVer = readPkgVersion(topTarget);
        const depVer = readPkgVersion(dep.srcPath);
        if (topVer && depVer && topVer !== depVer) {
          for (const owner of owners) {
            const nestedTarget = path.join(standaloneNm, owner.pkgName, "node_modules", dep.pkgName);
            if (!fs.existsSync(nestedTarget)) {
              copyDereferencedSync(dep.srcPath, nestedTarget);
            }
          }
        }
      }
    }
    fs.rmSync(dstPnpmDir, { recursive: true, force: true });
  } else if (fs.existsSync(dstPnpmDir)) {
    fs.rmSync(dstPnpmDir, { recursive: true, force: true });
  }

  // Never bundle developer local database, uploads, or renders into the installer
  fs.rmSync(path.join(standaloneDst, "data"), { recursive: true, force: true });
  fs.rmSync(path.join(standaloneDst, "dist"), { recursive: true, force: true });
  fs.rmSync(path.join(standaloneDst, "dist-electron"), { recursive: true, force: true });
  fs.rmSync(path.join(standaloneDst, "build-stage"), { recursive: true, force: true });

  // Ensure complete pdfkit package (entrypoints, package.json, standard-fonts, data)
  // exists at top-level node_modules/pdfkit and every traced .pnpm pdfkit copy.
  const rootPdfkitDir = path.resolve(path.dirname(require.resolve("pdfkit")), "..");
  const topLevelPdfkit = path.join(standaloneDst, "node_modules", "pdfkit");
  fs.rmSync(topLevelPdfkit, { recursive: true, force: true });
  copyDereferencedSync(rootPdfkitDir, topLevelPdfkit);

  const pdfkitEntries = findFileRecursive(path.join(standaloneDst, "node_modules"), "pdfkit.node.mjs");
  for (const entry of pdfkitEntries) {
    const pkgDir = path.resolve(path.dirname(entry), "..");
    if (path.resolve(pkgDir) !== path.resolve(topLevelPdfkit)) {
      copyDereferencedSync(rootPdfkitDir, pkgDir);
    }
  }

  // Ensure static & public assets are present in standalone
  if (fs.existsSync(staticSrc)) {
    fs.cpSync(staticSrc, path.join(standaloneDst, ".next", "static"), {
      recursive: true,
      dereference: true,
      force: true,
    });
  }
  if (fs.existsSync(publicSrc)) {
    fs.cpSync(publicSrc, path.join(standaloneDst, "public"), {
      recursive: true,
      dereference: true,
      force: true,
    });
  }

  // Stage Python worker scripts & requirements (never .venv or __pycache__)
  const pyDst = path.join(stageDir, "python-worker");
  fs.mkdirSync(pyDst, { recursive: true });
  for (const name of fs.readdirSync(pythonSrc)) {
    if (name.endsWith(".py") || name === "requirements.txt") {
      fs.copyFileSync(path.join(pythonSrc, name), path.join(pyDst, name));
    }
  }

  // Stage church & caption fonts
  const fontsDst = path.join(stageDir, "fonts");
  fs.mkdirSync(fontsDst, { recursive: true });
  if (fs.existsSync(fontsSrc)) {
    fs.cpSync(fontsSrc, fontsDst, { recursive: true, dereference: true, force: true });
  }

  // Stage bundled ffmpeg / ffprobe binaries
  const binDst = path.join(stageDir, "bin");
  fs.mkdirSync(binDst, { recursive: true });
  try {
    const ffmpegBin = require("ffmpeg-static");
    if (ffmpegBin && fs.existsSync(ffmpegBin)) {
      const dst = path.join(binDst, path.basename(ffmpegBin));
      fs.copyFileSync(ffmpegBin, dst);
      if (process.platform !== "win32") fs.chmodSync(dst, 0o755);
    }
  } catch (e) {
    console.warn("[prepare-standalone] ffmpeg-static warning:", e.message);
  }
  try {
    const ffprobeMod = require("ffprobe-static");
    if (ffprobeMod?.path && fs.existsSync(ffprobeMod.path)) {
      const dst = path.join(binDst, path.basename(ffprobeMod.path));
      fs.copyFileSync(ffprobeMod.path, dst);
      if (process.platform !== "win32") fs.chmodSync(dst, 0o755);
    }
  } catch (e) {
    console.warn("[prepare-standalone] ffprobe-static warning:", e.message);
  }

  await rebuildBetterSqliteForElectron(standaloneDst, targetArch);
  console.log("[prepare-standalone] Stage ready at build-stage/");
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  const skipNextBuild = process.argv.includes("--skip-next-build");
  const archFlag = process.argv.find((a) => a.startsWith("--arch="));
  const targetArch = archFlag ? archFlag.split("=")[1] : process.arch;
  prepareStandalone({ skipNextBuild, targetArch }).catch((err) => {
    console.error("[prepare-standalone] Failed:", err);
    process.exit(1);
  });
}
