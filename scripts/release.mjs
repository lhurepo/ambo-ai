import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkgPath = path.join(rootDir, "package.json");

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const bumpArg = args.find((a) => !a.startsWith("--")) || "patch";

const status = execFileSync("git", ["status", "--porcelain"], {
  cwd: rootDir,
  encoding: "utf8",
}).trim();
if (status && !dryRun) {
  console.error("Working tree has uncommitted changes. Commit or stash them before releasing.");
  process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
const cur = String(pkg.version || "1.1.0");
const [maj, min, pat] = cur.split(".").map((n) => parseInt(n, 10) || 0);

let nextVersion = bumpArg;
if (bumpArg === "patch") nextVersion = `${maj}.${min}.${pat + 1}`;
else if (bumpArg === "minor") nextVersion = `${maj}.${min + 1}.0`;
else if (bumpArg === "major") nextVersion = `${maj + 1}.0.0`;
else if (!/^\d+\.\d+\.\d+$/.test(bumpArg)) {
  console.error(`Invalid version bump "${bumpArg}". Use patch, minor, major, or X.Y.Z.`);
  process.exit(1);
}

const tagName = `v${nextVersion}`;
console.log(`Releasing Ambo AI: ${cur} -> ${nextVersion} (tag ${tagName})`);

if (dryRun) {
  console.log("[dry-run] Would update package.json, commit, tag, and push origin main + tag.");
  process.exit(0);
}

pkg.version = nextVersion;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");

execFileSync("git", ["add", "package.json"], { cwd: rootDir, stdio: "inherit" });
execFileSync("git", ["commit", "-m", `chore(release): ${tagName}`], {
  cwd: rootDir,
  stdio: "inherit",
});
execFileSync("git", ["tag", "-a", tagName, "-m", `Release ${tagName}`], {
  cwd: rootDir,
  stdio: "inherit",
});
execFileSync("git", ["push", "origin", "main", "--tags"], {
  cwd: rootDir,
  stdio: "inherit",
});

console.log(`\nPushed ${tagName}! GitHub Actions will build & publish installers to GitHub Releases.`);
