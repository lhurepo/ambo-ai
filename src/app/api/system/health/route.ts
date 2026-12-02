import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { ensureDbInitialized, getSqliteClient } from "@/lib/db";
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

  let dbReady = false;
  let dbError: string | undefined;
  try {
    ensureDbInitialized();
    const row = getSqliteClient().prepare("SELECT 1 AS ok").get() as { ok?: number } | undefined;
    dbReady = row?.ok === 1;
    if (!dbReady) {
      dbError = "SQLite health query returned unexpected result.";
    }
  } catch (err) {
    dbError = err instanceof Error ? err.message : String(err);
  }

  const ok = dataDirReady && dbReady;
  return NextResponse.json(
    {
      ok,
      app: "amboai",
      version,
      dataDirReady,
      dbReady,
      ...(dbError ? { error: dbError } : {}),
    },
    { status: ok ? 200 : 500 }
  );
}
