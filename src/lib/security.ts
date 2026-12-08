import crypto from "crypto";
import fs from "fs";
import path from "path";
import { NextResponse } from "next/server";
import { db, ensureDbInitialized } from "./db";
import { auditLogs } from "./db/schema";
import { getDataDir, getRuntimeHomeDir } from "./paths";
import { isPathWithinAllowedExportRoots } from "./local-export";

export const ALLOWED_MEDIA_EXTENSIONS = new Set([
  ".mp4",
  ".mov",
  ".m4v",
  ".webm",
  ".mkv",
  ".avi",
  ".mxf",
  ".mts",
  ".m2ts",
  ".mp3",
  ".wav",
  ".m4a",
  ".mpeg",
  ".ogg",
  ".aac",
  ".flac",
]);

export const ALLOWED_MANUSCRIPT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".pdf",
  ".docx",
  ".doc",
  ".pptx",
  ".csv",
  ".tsv",
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{3,64}$/;

let cachedKey: Buffer | null = null;
let cachedKeyPath = "";

function getEncryptionKey(): Buffer {
  const secretFile = path.join(getDataDir(), ".secret.key");
  if (cachedKey && cachedKeyPath === secretFile) return cachedKey;

  const envSecret = process.env.AMBO_SECRET_KEY;
  if (envSecret && envSecret.trim().length >= 8) {
    cachedKey = crypto.createHash("sha256").update(envSecret.trim()).digest();
    cachedKeyPath = secretFile;
    return cachedKey;
  }

  const dataDir = path.dirname(secretFile);
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
  if (fs.existsSync(secretFile)) {
    const hex = fs.readFileSync(secretFile, "utf8").trim();
    if (/^[0-9a-f]{64}$/i.test(hex)) {
      cachedKey = Buffer.from(hex, "hex");
      cachedKeyPath = secretFile;
      return cachedKey;
    }
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(secretFile, key.toString("hex"), { mode: 0o600 });
  cachedKey = key;
  cachedKeyPath = secretFile;
  return cachedKey;
}

export function encryptSecret(plain: string): string {
  const clean = plain.trim();
  if (!clean) return "";
  if (clean.startsWith("enc:v1:")) return clean;
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptSecret(stored: string): string {
  if (!stored) return "";
  if (!stored.startsWith("enc:v1:")) return stored;
  const parts = stored.split(":");
  if (parts.length !== 5) return "";
  try {
    const iv = Buffer.from(parts[2], "hex");
    const tag = Buffer.from(parts[3], "hex");
    const cipherBuf = Buffer.from(parts[4], "hex");
    const key = getEncryptionKey();
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(cipherBuf), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}

export function isValidUuid(id: string): boolean {
  return UUID_RE.test(id);
}

export function isValidResourceId(id: string): boolean {
  return UUID_RE.test(id) || SAFE_ID_RE.test(id);
}

export function assertSafeDataPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const dataRoot = path.resolve(getDataDir()) + path.sep;
  if (!resolved.startsWith(dataRoot)) {
    throw new Error("Invalid file path");
  }
  return resolved;
}

export function assertSafeMediaReadPath(targetPath: string): string {
  const raw = (targetPath || "").trim();
  if (!raw || raw.includes("\0")) {
    throw new Error("Invalid media file path");
  }
  const home = getRuntimeHomeDir();
  const expanded =
    raw === "~"
      ? home
      : raw.startsWith("~/") || raw.startsWith("~\\")
        ? path.join(home, raw.slice(2))
        : raw;
  const resolved = path.resolve(expanded);
  if (!isPathWithinAllowedExportRoots(resolved)) {
    throw new Error("Media file must be inside your Home folder or mounted drive (/Volumes).");
  }
  const ext = path.extname(resolved).toLowerCase();
  if (!ALLOWED_MEDIA_EXTENSIONS.has(ext)) {
    throw new Error(`Unsupported media file extension: ${ext || "none"}`);
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error("Media file not found on disk or external drive.");
  }
  const realResolved = fs.realpathSync(resolved);
  if (!isPathWithinAllowedExportRoots(realResolved)) {
    throw new Error("Media symlink target is outside allowed folders or drives.");
  }
  if (!fs.statSync(realResolved).isFile()) {
    throw new Error("Media file not found on disk or external drive.");
  }
  return realResolved;
}

export function isLocalLoopbackRequest(req: Request): boolean {
  const fetchSite = (req.headers.get("sec-fetch-site") || "").trim().toLowerCase();
  if (fetchSite === "cross-site") return false;
  const host = (req.headers.get("host") || "").trim().toLowerCase();
  const isLoopbackHost =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host.startsWith("localhost:") ||
    host.startsWith("127.0.0.1:");
  if (!isLoopbackHost) return false;
  const origin = (req.headers.get("origin") || "").trim();
  if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) {
    return false;
  }
  return true;
}

export function validateExternalBaseUrl(rawUrl: string, allowLocalhost = true): string {
  const clean = rawUrl.trim();
  if (!clean) return "";
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error("Invalid Base URL format.");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Base URL must use http:// or https://.");
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === "169.254.169.254" ||
    host.startsWith("169.254.") ||
    host === "metadata.google.internal" ||
    host === "0.0.0.0"
  ) {
    throw new Error("Blocked metadata or restricted network address.");
  }
  if (!allowLocalhost && (host === "localhost" || host === "127.0.0.1" || host === "::1")) {
    throw new Error("Localhost URLs are not allowed for this field.");
  }
  return clean;
}

export function safeErrorResponse(
  err: unknown,
  fallback = "Request could not be completed.",
  status = 500
) {
  console.error("[Ambo AI Error]", err);
  return NextResponse.json({ error: fallback }, { status });
}

export function logAuditEvent(userId: string | null, action: string, detail = "") {
  try {
    ensureDbInitialized();
    db.insert(auditLogs)
      .values({
        id: crypto.randomUUID(),
        userId,
        action,
        detail: detail.slice(0, 300),
        createdAt: Date.now(),
      })
      .run();
  } catch {
    // Non-blocking audit logging
  }
}
