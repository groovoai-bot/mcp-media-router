import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * SQLite-backed usage tracking.
 *
 * Each call to a generation tool inserts a row with:
 *   - tool name (generate_image / generate_video)
 *   - model slug
 *   - token counts (when available; videos may have zero token usage)
 *   - cost in USD (authoritative if OpenRouter returned it; otherwise estimated)
 *   - duration of the request and final status
 *
 * On Railway, mount a Volume at /data and set USAGE_DB_PATH=/data/usage.db so
 * the file survives redeploys. Without a Volume, the DB resets each deploy.
 */

const DB_PATH = process.env.USAGE_DB_PATH ?? "./usage.db";

try {
  mkdirSync(dirname(DB_PATH), { recursive: true });
} catch {
  // best-effort; sqlite open will fail loudly if the path is unwritable
}

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    tool TEXT NOT NULL,
    model TEXT NOT NULL,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    image_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    duration_ms INTEGER,
    status TEXT NOT NULL,
    metadata TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage(timestamp);
  CREATE INDEX IF NOT EXISTS idx_usage_model ON usage(model);
`);

const insertStmt = db.prepare(`
  INSERT INTO usage (
    timestamp, tool, model,
    prompt_tokens, completion_tokens, image_tokens, total_tokens,
    cost_usd, duration_ms, status, metadata
  )
  VALUES (
    @timestamp, @tool, @model,
    @prompt_tokens, @completion_tokens, @image_tokens, @total_tokens,
    @cost_usd, @duration_ms, @status, @metadata
  )
`);

export interface UsageRecord {
  tool: string;
  model: string;
  prompt_tokens?: number;
  completion_tokens?: number;
  image_tokens?: number;
  cost_usd: number;
  duration_ms?: number;
  status: "ok" | "error";
  metadata?: Record<string, unknown>;
}

export function recordUsage(rec: UsageRecord): void {
  const prompt = rec.prompt_tokens ?? 0;
  const completion = rec.completion_tokens ?? 0;
  const image = rec.image_tokens ?? 0;
  insertStmt.run({
    timestamp: new Date().toISOString(),
    tool: rec.tool,
    model: rec.model,
    prompt_tokens: prompt,
    completion_tokens: completion,
    image_tokens: image,
    total_tokens: prompt + completion + image,
    cost_usd: rec.cost_usd,
    duration_ms: rec.duration_ms ?? null,
    status: rec.status,
    metadata: rec.metadata ? JSON.stringify(rec.metadata) : null,
  });
}

export interface StatsQuery {
  since?: string; // ISO timestamp
  until?: string;
  group_by?: "model" | "tool" | "day" | "none";
  limit?: number;
}

export interface StatsRow {
  bucket: string; // model name / tool name / day / "total"
  calls: number;
  prompt_tokens: number;
  completion_tokens: number;
  image_tokens: number;
  total_tokens: number;
  cost_usd: number;
}

export function queryStats(q: StatsQuery): {
  rows: StatsRow[];
  totals: StatsRow;
  range: { since: string | null; until: string | null };
} {
  const where: string[] = [];
  const params: Record<string, string> = {};
  if (q.since) {
    where.push("timestamp >= @since");
    params.since = q.since;
  }
  if (q.until) {
    where.push("timestamp <= @until");
    params.until = q.until;
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

  const groupExpr = (() => {
    switch (q.group_by ?? "model") {
      case "model":
        return "model";
      case "tool":
        return "tool";
      case "day":
        return "substr(timestamp, 1, 10)";
      case "none":
        return "'total'";
    }
  })();

  const limit = q.limit ?? 200;

  const sql = `
    SELECT
      ${groupExpr} AS bucket,
      COUNT(*) AS calls,
      COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
      COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
      COALESCE(SUM(image_tokens), 0) AS image_tokens,
      COALESCE(SUM(total_tokens), 0) AS total_tokens,
      COALESCE(SUM(cost_usd), 0) AS cost_usd
    FROM usage
    ${whereSql}
    GROUP BY bucket
    ORDER BY cost_usd DESC
    LIMIT @limit
  `;

  const rows = db
    .prepare(sql)
    .all({ ...params, limit }) as StatsRow[];

  const totalsSql = `
    SELECT
      'total' AS bucket,
      COUNT(*) AS calls,
      COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
      COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
      COALESCE(SUM(image_tokens), 0) AS image_tokens,
      COALESCE(SUM(total_tokens), 0) AS total_tokens,
      COALESCE(SUM(cost_usd), 0) AS cost_usd
    FROM usage
    ${whereSql}
  `;
  const totals = db.prepare(totalsSql).get(params) as StatsRow;

  return {
    rows,
    totals,
    range: { since: q.since ?? null, until: q.until ?? null },
  };
}
