/**
 * レート制限の集約（グローバルに 1 つの Durable Object）。
 *
 * v6.5: Worker のメモリ上の Map による制限は、Cloudflare の各エッジ拠点・
 * 各インスタンスに散らばるため、拠点をまたぐと実効値が何倍にもなる。
 * ここでは SQLite の Durable Object に (scope, ip) 単位の固定窓カウンタを置き、
 * どの拠点・どのインスタンスから来たリクエストでも同じ 1 つのカウンタで数える。
 *
 * - IP はアドレスそのものではなく SHA-256 の先頭 32 文字（ハッシュ）で数える
 * - 窓は固定（windowMs ごとにリセット）。判定と加算は 1 リクエストで原子的
 * - 古い行は 1 時間より前のものをときどき掃除する
 */

interface RateRequest {
  scope?: unknown;
  ip?: unknown;
  limit?: unknown;
  windowMs?: unknown;
}

/** 行が増えすぎないよう、掃除を走らせる行数の目安 */
const PURGE_ROW_THRESHOLD = 20_000;
/** これより古い行はどの窓でも使い道がない */
const MAX_WINDOW_MS = 60 * 60 * 1000;

export class RateBox implements DurableObject {
  private state: DurableObjectState;

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  private schema(): SqlStorage {
    const sql = this.state.storage.sql;
    sql.exec(
      `CREATE TABLE IF NOT EXISTS hits (
         scope TEXT NOT NULL,
         ip TEXT NOT NULL,
         start INTEGER NOT NULL,
         count INTEGER NOT NULL,
         PRIMARY KEY (scope, ip)
       )`,
    );
    return sql;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const sql = this.schema();
    const now = Date.now();

    if (request.method !== "POST" || url.pathname !== "/rate/check") {
      return json({ ok: false, error: "not found" }, 404);
    }

    let data: RateRequest = {};
    try {
      const parsed = await request.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as RateRequest;
      }
    } catch {
      return json({ ok: false, error: "invalid json" }, 400);
    }

    const scope = typeof data.scope === "string" ? data.scope.slice(0, 48) : "";
    const ip = typeof data.ip === "string" ? data.ip.slice(0, 64) : "";
    const limit = typeof data.limit === "number" && data.limit > 0 ? Math.floor(data.limit) : 0;
    const windowMs =
      typeof data.windowMs === "number" && data.windowMs > 0 ? Math.floor(data.windowMs) : 60_000;
    if (!scope || !ip || !limit) {
      return json({ ok: false, error: "scope, ip, limit required" }, 400);
    }

    const rows = [...sql.exec("SELECT start, count FROM hits WHERE scope = ? AND ip = ?", scope, ip)];
    const row = rows.length ? (rows[0] as { start: number; count: number }) : null;
    let start = row ? Number(row.start) || 0 : 0;
    let count = row ? Number(row.count) || 0 : 0;

    if (!row || now - start >= windowMs) {
      start = now;
      count = 0;
    }
    count += 1;

    sql.exec(
      "INSERT INTO hits (scope, ip, start, count) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(scope, ip) DO UPDATE SET start = excluded.start, count = excluded.count",
      scope,
      ip,
      start,
      count,
    );

    // たまに掃除する（毎回はしない）
    if (count === 1 && Math.random() < 0.02) {
      sql.exec("DELETE FROM hits WHERE start <= ?", now - MAX_WINDOW_MS);
      const total = [...sql.exec("SELECT COUNT(*) AS n FROM hits")];
      const n = total.length ? Number((total[0] as { n: number }).n) : 0;
      if (n > PURGE_ROW_THRESHOLD) {
        sql.exec(
          "DELETE FROM hits WHERE rowid IN (SELECT rowid FROM hits ORDER BY start ASC LIMIT ?)",
          n - PURGE_ROW_THRESHOLD,
        );
      }
    }

    const limited = count > limit;
    const resetIn = Math.max(1, Math.ceil((start + windowMs - now) / 1000));
    return json(
      { ok: true, limited, count, limit, retryAfter: limited ? resetIn : 0 },
      200,
    );
  }
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  });
}
