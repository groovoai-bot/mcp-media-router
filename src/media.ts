import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

/**
 * Where generated media lives. Use a Railway Volume mounted at /data for
 * persistence; otherwise the files sit in the container FS and disappear on
 * each redeploy.
 */
const DB_PATH = process.env.USAGE_DB_PATH ?? "./usage.db";
export const MEDIA_DIR = process.env.MEDIA_DIR ?? join(dirname(DB_PATH), "media");

try {
  mkdirSync(MEDIA_DIR, { recursive: true });
} catch (err) {
  console.warn(`[media] could not ensure dir ${MEDIA_DIR}:`, err);
}

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "video/webm": "webm",
};

const ALLOWED_EXTS = new Set(Object.values(MIME_TO_EXT));

export interface SavedMedia {
  /** Filename only (uuid.ext). Use this in URLs/DB; not a full path. */
  filename: string;
  /** Absolute path on disk. */
  path: string;
  /** Final canonical mime. */
  mimeType: string;
  /** File size in bytes. */
  size: number;
}

export function saveMediaFromBase64(b64: string, mimeType: string): SavedMedia {
  const ext = MIME_TO_EXT[mimeType] ?? "bin";
  const filename = `${randomUUID()}.${ext}`;
  const fullPath = join(MEDIA_DIR, filename);
  const buf = Buffer.from(b64, "base64");
  writeFileSync(fullPath, buf);
  return { filename, path: fullPath, mimeType, size: buf.byteLength };
}

/**
 * Validate that a filename requested via the /media route is safe — must be
 * `<uuid>.<allowed-ext>` and nothing else. Prevents path traversal and
 * arbitrary file reads.
 */
export function isSafeMediaFilename(name: string): boolean {
  const m = name.match(/^([0-9a-f-]{36})\.([a-z0-9]+)$/);
  return Boolean(m && ALLOWED_EXTS.has(m[2]));
}
