import { build } from "esbuild";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(rootDir, "dist-electron");
fs.mkdirSync(outDir, { recursive: true });

await Promise.all([
  build({
    entryPoints: [path.join(rootDir, "electron", "main.ts")],
    outfile: path.join(outDir, "main.cjs"),
    bundle: true,
    platform: "node",
    target: "node20",
    format: "cjs",
    external: ["electron"],
    sourcemap: false,
    logLevel: "info",
  }),
  build({
    entryPoints: [path.join(rootDir, "electron", "preload.ts")],
    outfile: path.join(outDir, "preload.cjs"),
    bundle: true,
    platform: "node",
    target: "node20",
    format: "cjs",
    external: ["electron"],
    sourcemap: false,
    logLevel: "info",
  }),
]);

console.log("[build-electron] Compiled electron/main.ts & electron/preload.ts -> dist-electron/");
