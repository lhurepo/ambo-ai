import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import path from "path";
import fs from "fs";
import * as schema from "./schema";
import { BUILTIN_V2_PROMPTS } from "./seed-prompts";
import { getDataDir, migrateLegacyDataIfNeeded } from "../paths";

type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>;

const globalForDb = globalThis as unknown as {
  __amboSqlite?: Database.Database;
  __amboDbPath?: string;
  __amboDrizzle?: DrizzleDb;
  __amboInitialized?: boolean;
  __amboShutdownRegistered?: boolean;
};

export function getActiveDbPath(): string {
  const dataDir = getDataDir();
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
  return path.join(dataDir, "amboai.db");
}

function registerProcessShutdownHooks() {
  if (globalForDb.__amboShutdownRegistered) return;
  globalForDb.__amboShutdownRegistered = true;

  const cleanExit = () => {
    try {
      checkpointAndCloseDb();
    } catch {}
  };

  process.once("beforeExit", cleanExit);
  process.once("SIGTERM", () => {
    cleanExit();
    process.exit(0);
  });
  process.once("SIGINT", () => {
    cleanExit();
    process.exit(0);
  });
}

export function getSqliteClient(): Database.Database {
  migrateLegacyDataIfNeeded();
  const dbPath = getActiveDbPath();

  if (
    globalForDb.__amboSqlite &&
    globalForDb.__amboSqlite.open &&
    globalForDb.__amboDbPath === dbPath
  ) {
    return globalForDb.__amboSqlite;
  }

  if (globalForDb.__amboSqlite && globalForDb.__amboSqlite.open) {
    try {
      globalForDb.__amboSqlite.pragma("wal_checkpoint(TRUNCATE)");
    } catch {}
    globalForDb.__amboSqlite.close();
  }

  const sqlite = new Database(dbPath);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("synchronous = NORMAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");

  globalForDb.__amboSqlite = sqlite;
  globalForDb.__amboDbPath = dbPath;
  globalForDb.__amboDrizzle = drizzle(sqlite, { schema });
  globalForDb.__amboInitialized = false;
  registerProcessShutdownHooks();
  return sqlite;
}

function getDrizzleDb(): DrizzleDb {
  const sqlite = getSqliteClient();
  if (!globalForDb.__amboDrizzle) {
    globalForDb.__amboDrizzle = drizzle(sqlite, { schema });
  }
  return globalForDb.__amboDrizzle;
}

export const db: DrizzleDb = new Proxy({} as DrizzleDb, {
  get(_target, prop) {
    const active = getDrizzleDb();
    const val = Reflect.get(active, prop, active);
    return typeof val === "function" ? val.bind(active) : val;
  },
});

export function checkpointAndCloseDb(): void {
  const sqlite = globalForDb.__amboSqlite;
  if (sqlite && sqlite.open) {
    try {
      sqlite.pragma("wal_checkpoint(TRUNCATE)");
    } catch {}
    try {
      sqlite.close();
    } catch {}
  }
  globalForDb.__amboSqlite = undefined;
  globalForDb.__amboDbPath = undefined;
  globalForDb.__amboDrizzle = undefined;
  globalForDb.__amboInitialized = false;
}

export function reloadDbForActivePath(): void {
  checkpointAndCloseDb();
  ensureDbInitialized();
}

export function ensureDbInitialized() {
  const targetPath = getActiveDbPath();
  if (
    globalForDb.__amboInitialized &&
    globalForDb.__amboSqlite?.open &&
    globalForDb.__amboDbPath === targetPath
  ) {
    return;
  }
  const sqlite = getSqliteClient();

  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      full_name TEXT NOT NULL DEFAULT 'Pastor',
      ministry_name TEXT NOT NULL DEFAULT 'Local Church',
      ministry_website TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ai_settings (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE,
      llm_provider TEXT NOT NULL DEFAULT 'offline',
      api_key TEXT NOT NULL DEFAULT '',
      base_url TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      whisper_model TEXT NOT NULL DEFAULT 'base',
      whisper_language TEXT NOT NULL DEFAULT 'auto',
      default_caption_settings_json TEXT NOT NULL DEFAULT '{}',
      pdf_export_dir TEXT NOT NULL DEFAULT '',
      media_export_dir TEXT NOT NULL DEFAULT '',
      export_mode TEXT NOT NULL DEFAULT 'browser',
      default_pdf_design_json TEXT NOT NULL DEFAULT '{}',
      theme_preference TEXT NOT NULL DEFAULT 'light',
      default_speaker TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sermons (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      speaker TEXT NOT NULL DEFAULT '',
      topic TEXT NOT NULL DEFAULT 'Faith & Discipleship',
      series_name TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      source_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      progress INTEGER NOT NULL DEFAULT 0,
      progress_message TEXT NOT NULL DEFAULT 'Queued',
      error_message TEXT,
      media_path TEXT,
      media_mime TEXT,
      media_file_name TEXT,
      media_storage_mode TEXT NOT NULL DEFAULT 'copied',
      media_size_bytes INTEGER NOT NULL DEFAULT 0,
      is_video INTEGER NOT NULL DEFAULT 0,
      duration_sec INTEGER NOT NULL DEFAULT 0,
      youtube_url TEXT,
      thumbnail_path TEXT,
      manuscript_path TEXT,
      manuscript_file_name TEXT,
      manuscript_text TEXT,
      transcript_text TEXT,
      segments_json TEXT,
      face_track_json TEXT,
      audio_signals_json TEXT,
      pdf_state_json TEXT NOT NULL DEFAULT '{}',
      workspace_state_json TEXT NOT NULL DEFAULT '{}',
      clips_unseen INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sermon_assets (
      id TEXT PRIMARY KEY,
      sermon_id TEXT NOT NULL,
      asset_type TEXT NOT NULL,
      content TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS clips (
      id TEXT PRIMARY KEY,
      sermon_id TEXT NOT NULL,
      title TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'Teaching',
      start_ms INTEGER NOT NULL,
      end_ms INTEGER NOT NULL,
      transcript_excerpt TEXT NOT NULL DEFAULT '',
      caption_settings_json TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      render_status TEXT NOT NULL DEFAULT 'pending',
      rendered_path TEXT,
      render_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS prompts (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      title TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'user',
      drawer_tab TEXT NOT NULL DEFAULT 'user',
      body TEXT NOT NULL,
      is_builtin INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      sermon_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS generation_prompts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      asset_type TEXT NOT NULL,
      prompt_text TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      action TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sermons_user ON sermons(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_assets_sermon ON sermon_assets(sermon_id, asset_type);
    CREATE INDEX IF NOT EXISTS idx_clips_sermon ON clips(sermon_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_chat_sermon ON chat_messages(sermon_id, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_gen_prompts_user_asset ON generation_prompts(user_id, asset_type);
    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);
  `);

  for (const colSql of [
    "ALTER TABLE sermons ADD COLUMN youtube_url TEXT;",
    "ALTER TABLE sermons ADD COLUMN series_name TEXT NOT NULL DEFAULT '';",
    "ALTER TABLE sermons ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';",
    "ALTER TABLE sermons ADD COLUMN pdf_state_json TEXT NOT NULL DEFAULT '{}';",
    "ALTER TABLE sermons ADD COLUMN workspace_state_json TEXT NOT NULL DEFAULT '{}';",
    "ALTER TABLE ai_settings ADD COLUMN pdf_export_dir TEXT NOT NULL DEFAULT '';",
    "ALTER TABLE ai_settings ADD COLUMN media_export_dir TEXT NOT NULL DEFAULT '';",
    "ALTER TABLE ai_settings ADD COLUMN export_mode TEXT NOT NULL DEFAULT 'browser';",
    "ALTER TABLE ai_settings ADD COLUMN default_pdf_design_json TEXT NOT NULL DEFAULT '{}';",
    "ALTER TABLE ai_settings ADD COLUMN theme_preference TEXT NOT NULL DEFAULT 'light';",
    "ALTER TABLE ai_settings ADD COLUMN default_speaker TEXT NOT NULL DEFAULT '';",
    "ALTER TABLE sermons ADD COLUMN media_storage_mode TEXT NOT NULL DEFAULT 'copied';",
    "ALTER TABLE sermons ADD COLUMN media_size_bytes INTEGER NOT NULL DEFAULT 0;",
    "ALTER TABLE sermons ADD COLUMN audio_signals_json TEXT;",
    "ALTER TABLE clips ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}';",
  ]) {
    try {
      sqlite.exec(colSql);
    } catch {
      // Column already exists
    }
  }

  sqlite.exec("CREATE INDEX IF NOT EXISTS idx_sermons_series ON sermons(user_id, series_name);");

  // Seed built-in v2prompts idempotently
  const now = Date.now();
  const existingBuiltins = db
    .select({ id: schema.prompts.id })
    .from(schema.prompts)
    .where(eq(schema.prompts.isBuiltin, 1))
    .all();
  if (existingBuiltins.length < BUILTIN_V2_PROMPTS.length) {
    const existingSet = new Set(existingBuiltins.map((p) => p.id));
    for (const p of BUILTIN_V2_PROMPTS) {
      if (!existingSet.has(p.id)) {
        db.insert(schema.prompts)
          .values({
            id: p.id,
            userId: null,
            title: p.title,
            category: p.category,
            drawerTab: p.drawerTab,
            body: p.body,
            isBuiltin: 1,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing()
          .run();
      }
    }
  }

  globalForDb.__amboInitialized = true;
}

export async function exportSqliteBackupToFile(destPath: string): Promise<void> {
  ensureDbInitialized();
  const sqlite = getSqliteClient();
  await sqlite.backup(destPath);
}

export async function restoreSqliteFromValidatedFile(
  validatedTempPath: string
): Promise<{ preRestoreBackupPath: string }> {
  ensureDbInitialized();
  const dataDir = getDataDir();
  const dbPath = getActiveDbPath();
  const currentSqlite = getSqliteClient();
  const preRestoreBackupPath = path.join(dataDir, "amboai.db.pre-restore.bak");
  await currentSqlite.backup(preRestoreBackupPath);

  try {
    currentSqlite.pragma("wal_checkpoint(TRUNCATE)");
  } catch {}
  currentSqlite.close();

  fs.rmSync(`${dbPath}-wal`, { force: true });
  fs.rmSync(`${dbPath}-shm`, { force: true });
  fs.copyFileSync(validatedTempPath, dbPath);

  globalForDb.__amboSqlite = undefined;
  globalForDb.__amboDbPath = undefined;
  globalForDb.__amboDrizzle = undefined;
  globalForDb.__amboInitialized = false;

  ensureDbInitialized();
  return { preRestoreBackupPath };
}
