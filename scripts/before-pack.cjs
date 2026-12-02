const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

exports.default = async function beforePack() {
  const rootDir = path.resolve(__dirname, "..");
  const stageStandalone = path.join(rootDir, "build-stage", "standalone");

  if (!fs.existsSync(path.join(stageStandalone, "server.js"))) {
    const mod = await import(pathToFileURL(path.join(__dirname, "prepare-standalone.mjs")).href);
    await mod.prepareStandalone({ skipNextBuild: false });
  }
};
