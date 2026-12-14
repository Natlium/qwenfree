/**
 * 設定ペアリングの一時保管庫（グローバルに 1 つの Durable Object）。
 *
 * v6.5: 完全ゼロ知識化。
 * コード（8 文字）はクライアント（ブラウザ）が crypto.getRandomValues で作り、
 * 暗号鍵もクライアントで導出する。サーバーが受け取るのは
 *   - idHash: SHA-256("qwenfree-pair-id:" + code) の 16 進 64 文字
 *   - payload: AES-GCM の暗号文（iv + ciphertext の JSON 文字列）
 * だけで、コード文字列・暗号鍵・平文の設定は一切受け取らず、保存もしない。
 *
 * セキュリティ:
 * - コードも鍵も知らない（知りようがない）。保存するのは idHash だけ
 * - 有効期限 5 分・1 回読み取りで削除・期限切れは掃除
 * - 同じ IP（ハッシュで保持）が 5 回失敗すると 10 分ロック
 * - ペイロードは 40KB まで、全体で 500 件まで（古いものから捨てる）
 * - IP アドレスはそのまま保存せず、ハッシュの先頭だけを持つ
 */

/** 1 回のコードの有効期限 */
const PAIR_TTL_MS = 5 * 60 * 1000;
/** 預けられるペイロードの上限（暗号文 + iv の JSON 文字列で十分収まる大きさ） */
const MAX_PAYLOAD_BYTES = 40 * 1024;
/** 同時に預かる件数の上限 */
const MAX_PAIRS = 500;
/** 同じ IP の失敗がこの回数に達したらロック */
const FAIL_LIMIT = 5;
/** 失敗を数える窓 */
const FAIL_WINDOW_MS = 10 * 60 * 1000;
/** ロックする時間 */
const LOCK_MS = 10 * 60 * 1000;

/** idHash は SHA-256 の 16 進（64 文字）だけを受け付ける */
const ID_HASH_PATTERN = /^[a-f0-9]{64}$/;

interface PairRow {
  payload: string;
  expires: number;
}

export class PairBox implements DurableObject {
  private state: DurableObjectState;

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  private schema(): SqlStorage {
    const sql = this.state.storage.sql;
    sql.exec(
      `CREATE TABLE IF NOT EXISTS pairs (
         hash TEXT PRIMARY KEY,
         at INTEGER NOT NULL,
         expires INTEGER NOT NULL,
         payload TEXT NOT NULL
       )`,
    );
    sql.exec(
      `CREATE TABLE IF NOT EXISTS pair_guard (
         ip TEXT PRIMARY KEY,
         fails INTEGER NOT NULL,
         first_at INTEGER NOT NULL,
         locked_until INTEGER NOT NULL
       )`,
    );
    return sql;
  }

  /** 期限切れを捨て、件数が多ければ古いものから捨てる */
  private purge(sql: SqlStorage, now: number): void {
    sql.exec("DELETE FROM pairs WHERE expires <= ?", now);
    const rows = [...sql.exec("SELECT COUNT(*) AS n FROM pairs")];
    const count = rows.length ? Number((rows[0] as { n: number }).n) : 0;
    if (count > MAX_PAIRS) {
      sql.exec(
        "DELETE FROM pairs WHERE hash IN (SELECT hash FROM pairs ORDER BY at ASC LIMIT ?)",
        count - MAX_PAIRS,
      );
    }
    sql.exec("DELETE FROM pair_guard WHERE locked_until <= ? AND first_at <= ?", now, now - FAIL_WINDOW_MS);
  }

  private guard(sql: SqlStorage, ip: string): { locked: number; fails: number } {
    const rows = [...sql.exec("SELECT fails, locked_until FROM pair_guard WHERE ip = ?", ip)];
    if (!rows.length) return { locked: 0, fails: 0 };
    const row = rows[0] as { fails: number; locked_until: number };
    return { locked: Number(row.locked_until) || 0, fails: Number(row.fails) || 0 };
  }

  /** 失敗を 1 回数え、必要ならロックする。返り値はロック解除までの残り秒。 */
  private recordFailure(sql: SqlStorage, ip: string, now: number): number {
    const { locked, fails } = this.guard(sql, ip);
    if (locked > now) return Math.ceil((locked - now) / 1000);
    const rows = [...sql.exec("SELECT first_at FROM pair_guard WHERE ip = ?", ip)];
    const firstAt = rows.length ? Number((rows[0] as { first_at: number }).first_at) || now : now;
    let count = fails;
    let start = firstAt;
    if (now - start >= FAIL_WINDOW_MS) {
      count = 0;
      start = now;
    }
    count += 1;
    let lockedUntil = 0;
    if (count >= FAIL_LIMIT) {
      lockedUntil = now + LOCK_MS;
      count = 0;
      start = now;
    }
    sql.exec(
      "INSERT INTO pair_guard (ip, fails, first_at, locked_until) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(ip) DO UPDATE SET fails = excluded.fails, first_at = excluded.first_at, locked_until = excluded.locked_until",
      ip,
      count,
      start,
      lockedUntil,
    );
    return lockedUntil ? Math.ceil(LOCK_MS / 1000) : 0;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const sql = this.schema();
    const now = Date.now();

    if (request.method === "POST" && url.pathname === "/pair/create") {
      let data: Record<string, unknown> = {};
      try {
        const parsed = await request.json();
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          data = parsed as Record<string, unknown>;
        }
      } catch {
        return json({ ok: false, error: "invalid json" }, 400);
      }

      const idHash = typeof data.idHash === "string" ? data.idHash.trim().toLowerCase() : "";
      if (!ID_HASH_PATTERN.test(idHash)) {
        return json({ ok: false, error: "idHash required" }, 400);
      }
      // 平文の設定・メモリ・コード文字列は受け付けない（ゼロ知識を崩さない）
      if ("settings" in data || "memories" in data || "code" in data) {
        return json({ ok: false, error: "plaintext not accepted" }, 400);
      }

      const payload = typeof data.payload === "string" ? data.payload : "";
      if (!payload) return json({ ok: false, error: "payload required" }, 400);
      if (new TextEncoder().encode(payload).byteLength > MAX_PAYLOAD_BYTES) {
        return json({ ok: false, error: "payload too large" }, 413);
      }

      this.purge(sql, now);

      const expires = now + PAIR_TTL_MS;
      // 同じ idHash（＝同じコード）が残っていれば上書きする。コードはクライアントが
      // 衝突しないように作り直すので、ここは念のための置き換え。
      sql.exec(
        "INSERT INTO pairs (hash, at, expires, payload) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT(hash) DO UPDATE SET at = excluded.at, expires = excluded.expires, payload = excluded.payload",
        idHash,
        now,
        expires,
        payload,
      );
      return json({ ok: true, expiresAt: expires, expiresIn: Math.round(PAIR_TTL_MS / 1000) }, 200);
    }

    if (request.method === "POST" && url.pathname === "/pair/claim") {
      let data: Record<string, unknown> = {};
      try {
        const parsed = await request.json();
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          data = parsed as Record<string, unknown>;
        }
      } catch {
        return json({ ok: false, error: "invalid json", reason: "bad_request" }, 400);
      }

      const idHash = typeof data.idHash === "string" ? data.idHash.trim().toLowerCase() : "";
      const ip = typeof data.ip === "string" ? data.ip.slice(0, 64) : "";
      if (!ID_HASH_PATTERN.test(idHash) || !ip) {
        return json({ ok: false, error: "idHash required", reason: "bad_request" }, 400);
      }

      this.purge(sql, now);

      const guard = this.guard(sql, ip);
      if (guard.locked > now) {
        return lockedResponse(guard.locked - now);
      }

      const rows = [...sql.exec("SELECT payload, expires FROM pairs WHERE hash = ?", idHash)];
      if (!rows.length) {
        const wait = this.recordFailure(sql, ip, now);
        return wait ? lockedResponse(wait * 1000) : json({ ok: false, reason: "not_found" }, 404);
      }

      const row = rows[0] as unknown as PairRow;
      // 読み取りと削除の間に await を挟まない（DO は 1 リクエストずつ処理するので 1 回限りが守られる）
      sql.exec("DELETE FROM pairs WHERE hash = ?", idHash);
      sql.exec("DELETE FROM pair_guard WHERE ip = ?", ip);

      if (Number(row.expires) <= now) {
        return json({ ok: false, reason: "expired" }, 410);
      }
      return json({ ok: true, payload: row.payload, expiresAt: Number(row.expires) }, 200);
    }

    return json({ ok: false, error: "not found" }, 404);
  }
}

function lockedResponse(remainingMs: number): Response {
  return json(
    {
      ok: false,
      reason: "locked",
      retryAfter: Math.max(1, Math.ceil(remainingMs / 1000)),
      error: "試行回数が多すぎます。しばらく待ってからもう一度お試しください。",
    },
    429,
    { "Retry-After": String(Math.max(1, Math.ceil(remainingMs / 1000))) },
  );
}

function json(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: Object.assign(
      {
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
      extra,
    ),
  });
}
