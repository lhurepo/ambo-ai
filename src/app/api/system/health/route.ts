import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { getAppRootDir, getDataDir } from "@/lib/paths";

export async function GET() {
  let dataDirReady = false;
  try {
    const dir = getDataDir();
    fs.mkdirSync(dir, { recursive: true });
    dataDirReady = fs.existsSync(dir);
  } catch {}

  let version = "1.1.0";
  try {
    const pkgPath = path.join(getAppRootDir(), "package.json");
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      if (pkg?.version) version = String(pkg.version);
    }
  } catch {}

  return NextResponse.json({
    ok: true,
    app: "amboai",
    version,
    dataDirReady,
  });
}
