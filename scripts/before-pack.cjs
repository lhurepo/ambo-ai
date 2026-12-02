const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

const ARCH_NAMES = {
  0: "ia32",
  1: "x64",
  2: "armv7l",
  3: "arm64",
  4: "universal",
};

exports.default = async function beforePack(context) {
  const rootDir = path.resolve(__dirname, "..");
  const stageStandalone = path.join(rootDir, "build-stage", "standalone");
  const targetArch = ARCH_NAMES[context.arch] || process.arch;
  const mod = await import(pathToFileURL(path.join(__dirname, "prepare-standalone.mjs")).href);

  if (!fs.existsSync(path.join(stageStandalone, "server.js"))) {
    await mod.prepareStandalone({ skipNextBuild: false, targetArch });
    return;
  }

  if (targetArch !== "universal") {
    await mod.rebuildBetterSqliteForElectron(stageStandalone, targetArch);
  }
};
