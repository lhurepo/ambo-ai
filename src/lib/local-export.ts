import fs from "fs";
import path from "path";
import { getDataDir, getRuntimeHomeDir, getRuntimeTmpDir } from "./paths";

export function formatHomeDisplayPath(absPath: string): string {
  const home = getRuntimeHomeDir();
  const clean = path.resolve(absPath);
  if (home && (clean === home || clean.startsWith(home + path.sep))) {
    return "~" + clean.slice(home.length);
  }
  return clean;
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function isPathWithinAllowedExportRoots(absPath: string): boolean {
  const home = path.resolve(getRuntimeHomeDir());
  const resolved = path.resolve(absPath);
  const tmpRoot = path.resolve(getRuntimeTmpDir());
  const dataRoot = path.resolve(getDataDir());
  const baseRoots = [home, tmpRoot, dataRoot, "/Volumes", "/tmp", "/media", "/mnt"];
  const allowedRoots = Array.from(
    new Set(baseRoots.flatMap((r) => [path.resolve(r), safeRealpath(r)]))
  );
  if (process.platform === "win32") {
    // Allow user-chosen local or external Windows drives (e.g. D:\Sermons)
    if (/^[a-zA-Z]:\\/.test(resolved) && !resolved.toLowerCase().startsWith("c:\\windows")) {
      return true;
    }
  }
  return allowedRoots.some(
    (root) => resolved === root || resolved.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
  );
}

/**
 * Expands leading `~/`, validates the folder is within the user's home directory,
 * `/Volumes/` (external Mac drives), or `/tmp/`, and creates it if missing.
 */
export function validateAndResolveExportDir(rawPath: string): {
  absDir: string;
  displayDir: string;
} {
  const trimmed = (rawPath || "").trim();
  if (!trimmed) {
    return { absDir: "", displayDir: "" };
  }
  if (trimmed.includes("\0")) {
    throw new Error("Invalid folder path.");
  }

  const home = getRuntimeHomeDir();
  let expanded = trimmed;
  if (expanded === "~") {
    expanded = home;
  } else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = path.join(home, expanded.slice(2));
  }

  const absDir = path.resolve(expanded);
  if (!isPathWithinAllowedExportRoots(absDir)) {
    throw new Error(
      "Export folder must be inside your Home folder (e.g. ~/Downloads or ~/Desktop) or /Volumes."
    );
  }

  fs.mkdirSync(absDir, { recursive: true });
  return {
    absDir,
    displayDir: formatHomeDisplayPath(absDir),
  };
}

function getUniqueTargetPath(absDir: string, rawFileName: string): string {
  const safeBase = path.basename(rawFileName).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_") || "export";
  const ext = path.extname(safeBase);
  const stem = ext ? safeBase.slice(0, -ext.length) : safeBase;

  let candidate = path.join(absDir, safeBase);
  let counter = 2;
  while (fs.existsSync(candidate) && counter < 500) {
    candidate = path.join(absDir, `${stem} (${counter})${ext}`);
    counter += 1;
  }
  return candidate;
}

export function saveBufferToExportDir(
  rawDir: string,
  fileName: string,
  buf: Buffer
): { savedPath: string; displayPath: string; fileName: string } {
  const { absDir } = validateAndResolveExportDir(rawDir);
  if (!absDir) {
    throw new Error("No export folder is configured.");
  }
  const target = getUniqueTargetPath(absDir, fileName);
  fs.writeFileSync(target, buf);
  return {
    savedPath: target,
    displayPath: formatHomeDisplayPath(target),
    fileName: path.basename(target),
  };
}

export function copyFileToExportDir(
  rawDir: string,
  fileName: string,
  srcPath: string
): { savedPath: string; displayPath: string; fileName: string } {
  const { absDir } = validateAndResolveExportDir(rawDir);
  if (!absDir) {
    throw new Error("No export folder is configured.");
  }
  const target = getUniqueTargetPath(absDir, fileName);
  fs.copyFileSync(srcPath, target);
  return {
    savedPath: target,
    displayPath: formatHomeDisplayPath(target),
    fileName: path.basename(target),
  };
}

export function createDatedExportSubfolder(
  rawBaseDir: string,
  folderTitle: string
): { absDir: string; displayDir: string } {
  const { absDir: baseAbs } = validateAndResolveExportDir(rawBaseDir);
  if (!baseAbs) {
    throw new Error("No export folder is configured.");
  }

  const today = new Date().toISOString().slice(0, 10);
  const safeTitle =
    folderTitle
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 64) || "Sermon Launch Pack";

  const baseName = `${today} - ${safeTitle}`;
  let candidate = path.join(baseAbs, baseName);
  let counter = 2;
  while (fs.existsSync(candidate) && counter < 200) {
    candidate = path.join(baseAbs, `${baseName} (${counter})`);
    counter += 1;
  }

  if (!isPathWithinAllowedExportRoots(candidate)) {
    throw new Error("Invalid export subfolder.");
  }
  fs.mkdirSync(candidate, { recursive: true });
  return {
    absDir: candidate,
    displayDir: formatHomeDisplayPath(candidate),
  };
}
