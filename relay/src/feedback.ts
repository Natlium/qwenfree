/**
 * フィードバックの保存先（グローバルに 1 つの Durable Object）。
 *
 * アプリの「フィードバック」画面から届いた報告を、SQLite ストレージに 1 行ずつ残す。
 * 入力の検証（種類・文字数・サイズ）は呼び出し元の Worker（/feedback）で済ませてあり、
 * ここでも念のため型と長さを見る。IP アドレスは保存しない（国だけ）。
 * v6.7: 保存件数に上限（MAX_FEEDBACK）を設け、超えたら古い行から消す（ストレージ肥大化防止）。
 * 管理者用の読み出し（GET /feedback/list）は Worker がトークンを確かめてから呼ぶ。
 */
const MAX_FEEDBACK = 1000;
/** 一覧の既定件数（?limit= を省略したとき） */
const DEFAULT_LIST_LIMIT = 200;

export class FeedbackBox implements DurableObject {
  private state: DurableObjectState;

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  private schema(): SqlStorage {
    const sql = this.state.storage.sql;
    sql.exec(
      `CREATE TABLE IF NOT EXISTS feedback (
         id TEXT PRIMARY KEY,
         at INTEGER NOT NULL,
         kind TEXT NOT NULL,
         body TEXT NOT NULL,
         context TEXT NOT NULL,
         country TEXT NOT NULL
       )`,
    );
    return sql;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const sql = this.schema();

    if (request.method === "POST" && url.pathname === "/feedback") {
      let data: Record<string, unknown> = {};
      try {
        const parsed = await request.json();
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          data = parsed as Record<string, unknown>;
        }
      } catch {
        return json({ error: { message: "invalid json" } }, 400);
      }

      const kind = typeof data.kind === "string" ? data.kind.slice(0, 24) : "";
      const body = typeof data.body === "string" ? data.body.slice(0, 4000) : "";
      const context = typeof data.context === "string" ? data.context.slice(0, 6000) : "{}";
      const country = typeof data.country === "string" ? data.country.slice(0, 4) : "";
      if (!kind || !body) return json({ error: { message: "kind and body are required" } }, 400);

      const id = crypto.randomUUID();
      sql.exec(
        "INSERT INTO feedback (id, at, kind, body, context, country) VALUES (?, ?, ?, ?, ?, ?)",
        id,
        Date.now(),
        kind,
        body,
        context,
        country,
      );
      const rows = [...sql.exec("SELECT COUNT(*) AS n FROM feedback")];
      const count = rows.length ? Number((rows[0] as { n: number }).n) : 0;
      /* v6.7: 上限を超えた分は古い行から消す（同時に来ても上限を超えない） */
      if (count > MAX_FEEDBACK) {
        sql.exec(
          "DELETE FROM feedback WHERE id IN (SELECT id FROM feedback ORDER BY at ASC, rowid ASC LIMIT ?)",
          count - MAX_FEEDBACK,
        );
      }
      return json({ ok: true, id, count: Math.min(count, MAX_FEEDBACK) }, 200);
    }

    if (request.method === "GET" && url.pathname === "/feedback/count") {
      const rows = [...sql.exec("SELECT COUNT(*) AS n FROM feedback")];
      const count = rows.length ? Number((rows[0] as { n: number }).n) : 0;
      return json({ ok: true, count }, 200);
    }

    /* 管理者用の一覧（新しい順）。呼び出し元の Worker が Bearer トークンを
       確かめてからここへ来るので、ここでは件数の整形だけを行う。 */
    if (request.method === "GET" && url.pathname === "/feedback/list") {
      const requested = Number(url.searchParams.get("limit") || "0");
      const limit =
        Number.isFinite(requested) && requested > 0
          ? Math.min(Math.floor(requested), MAX_FEEDBACK)
          : DEFAULT_LIST_LIMIT;
      const rows = [
        ...sql.exec(
          "SELECT id, at, kind, body, context, country FROM feedback ORDER BY at DESC, rowid DESC LIMIT ?",
          limit,
        ),
      ];
      const items = rows.map((r) => {
        const row = r as { id: string; at: number; kind: string; body: string; context: string; country: string };
        let context: unknown = {};
        try {
          context = JSON.parse(String(row.context || "{}"));
        } catch {
          context = { raw: String(row.context || "").slice(0, 2000) };
        }
        return {
          id: String(row.id),
          at: Number(row.at) || 0,
          kind: String(row.kind),
          body: String(row.body),
          country: String(row.country || ""),
          context,
        };
      });
      const totalRows = [...sql.exec("SELECT COUNT(*) AS n FROM feedback")];
      const total = totalRows.length ? Number((totalRows[0] as { n: number }).n) : 0;
      return json({ ok: true, count: total, limit, items }, 200);
    }

    return json({ error: { message: "not found" } }, 404);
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
