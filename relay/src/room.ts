import { DurableObject } from "cloudflare:workers";

/**
 * 1 つのルームコード = 1 つの Durable Object（SQLite ストレージ版）。
 *
 * フロントエンド（QwenFree）の roomFetch が呼ぶ HTTP API を実装する:
 *   GET  /room/:code/messages   -> { messages: [{ name, text, at }] }
 *   POST /room/:code/messages   -> { ok: true }   body: { name, text }
 *   GET  /room/:code/memory     -> { memory: string[] }
 *   POST /room/:code/memory     -> { ok: true }   body: { add } | { remove: index }
 *   GET  /room/:code/presence   -> { members: { [name]: { at, typing, generating, status, thinking } } }
 *   POST /room/:code/presence   -> { ok: true }   body: { name, typing, ... }
 *
 * 放置された部屋は 30 分の無操作で Alarm が発火し、全データを削除する。
 */

const IDLE_TTL_MS = 30 * 60 * 1000;

const MAX_NAME_CHARS = 24;
const MAX_MESSAGE_CHARS = 4000;
const MAX_MESSAGES = 200;
const MAX_MEMORY_CHARS = 200;
const MAX_MEMORY_ITEMS = 50;
const MAX_STATUS_CHARS = 200;
const MAX_THINKING_CHARS = 600;
const MAX_BODY_BYTES = 32 * 1024;
const PRESENCE_FRESH_MS = 10 * 60 * 1000;

/** メッセージ連投のレート制限（部屋 × IP 単位、DO インスタンス内） */
const MESSAGE_RATE = { limit: 30, windowMs: 60_000 };
const messageBuckets = new Map<string, { start: number; count: number }>();

function messageRateLimited(roomCode: string, ip: string): boolean {
  const now = Date.now();
  if (messageBuckets.size > 10_000) {
    for (const [k, b] of messageBuckets) {
      if (now - b.start >= MESSAGE_RATE.windowMs) messageBuckets.delete(k);
    }
  }
  const key = roomCode + "|" + ip;
  const bucket = messageBuckets.get(key);
  if (!bucket || now - bucket.start >= MESSAGE_RATE.windowMs) {
    messageBuckets.set(key, { start: now, count: 1 });
    return false;
  }
  bucket.count += 1;
  return bucket.count > MESSAGE_RATE.limit;
}

class BadRequest extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** 制御文字・ゼロ幅文字を取り除き、コードポイント数で上限を切る */
function cleanText(raw: unknown, maxChars: number, keepNewlines: boolean): string {
  if (typeof raw !== "string") return "";
  let text = raw.replace(/\r\n?/g, "\n");
  const pattern = keepNewlines
    ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g
    : /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
  text = text.replace(pattern, "");
  if (!keepNewlines) text = text.replace(/\n/g, " ");
  text = text.trim();
  const chars = Array.from(text);
  return chars.length > maxChars ? chars.slice(0, maxChars).join("") : text;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

interface MessageRow extends Record<string, unknown> {
  id: number;
  name: string;
  text: string;
  at: number;
}

interface MemoryRow extends Record<string, unknown> {
  id: number;
  text: string;
}

interface PresenceRow extends Record<string, unknown> {
  name: string;
  at: number;
  typing: number;
  generating: number;
  status: string;
  thinking: string;
}

export class RelayRoom extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.initSchema();
    });
  }

  private get sql() {
    return this.ctx.storage.sql;
  }

  private initSchema(): void {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      text TEXT NOT NULL,
      at INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS memory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      text TEXT NOT NULL,
      at INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS presence (
      name TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      typing INTEGER NOT NULL DEFAULT 0,
      generating INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT '',
      thinking TEXT NOT NULL DEFAULT ''
    )`);
  }

  /** 書き込みのたびに「最後の操作時刻」を更新し、30 分後の Alarm を予約する */
  private async touch(): Promise<void> {
    await this.ctx.storage.put("lastActive", Date.now());
    await this.ctx.storage.setAlarm(Date.now() + IDLE_TTL_MS);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean); // [room, code, kind]
    const kind = parts[2];
    const code = parts[1] || "";
    const method = request.method;

    try {
      if (kind === "messages") {
        if (method === "GET") return this.getMessages(code);
        if (method === "POST") return await this.postMessage(request, code);
        return json({ error: { message: "GET / POST のみ利用できます。" } }, 405);
      }
      if (kind === "memory") {
        if (method === "GET") return this.getMemory();
        if (method === "POST") return await this.postMemory(request);
        return json({ error: { message: "GET / POST のみ利用できます。" } }, 405);
      }
      if (kind === "presence") {
        if (method === "GET") return this.getPresence();
        if (method === "POST") return await this.postPresence(request);
        return json({ error: { message: "GET / POST のみ利用できます。" } }, 405);
      }
      return json({ error: { message: "Not found" } }, 404);
    } catch (err) {
      if (err instanceof BadRequest) return json({ error: { message: err.message } }, err.status);
      return json({ error: { message: "サーバーエラーが発生しました。" } }, 500);
    }
  }

  // ------------------------------------------------------------- messages

  private getMessages(code: string): Response {
    const rows = this.sql
      .exec<MessageRow>("SELECT id, name, text, at FROM messages ORDER BY id ASC LIMIT ?", MAX_MESSAGES)
      .toArray();
    return json({ messages: rows.map((r) => ({ name: r.name, text: r.text, at: r.at })) });
  }

  private async postMessage(request: Request, code: string): Promise<Response> {
    const body = await this.readJson(request);
    const name = cleanText((body as Record<string, unknown>).name, MAX_NAME_CHARS, false);
    if (!name) throw new BadRequest(400, "名前を入力してください。");
    const rawText = (body as Record<string, unknown>).text;
    if (typeof rawText !== "string") throw new BadRequest(400, "text が必要です。");
    const text = cleanText(rawText, MAX_MESSAGE_CHARS + 1, true);
    if (!text) throw new BadRequest(400, "本文が空です。");
    if (Array.from(text).length > MAX_MESSAGE_CHARS) {
      throw new BadRequest(400, "メッセージは " + MAX_MESSAGE_CHARS + " 文字までです。");
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (messageRateLimited(code, ip)) {
      throw new BadRequest(429, "送信が速すぎます。少し待ってください。");
    }

    const at = Date.now();
    this.sql.exec("INSERT INTO messages (name, text, at) VALUES (?, ?, ?)", name, text, at);
    this.sql.exec("DELETE FROM messages WHERE id NOT IN (SELECT id FROM messages ORDER BY id DESC LIMIT ?)", MAX_MESSAGES);
    await this.touch();
    return json({ ok: true });
  }

  // --------------------------------------------------------------- memory

  private getMemory(): Response {
    const rows = this.sql.exec<MemoryRow>("SELECT id, text FROM memory ORDER BY id ASC").toArray();
    return json({ memory: rows.map((r) => r.text) });
  }

  private async postMemory(request: Request): Promise<Response> {
    const body = (await this.readJson(request)) as Record<string, unknown>;

    if ("add" in body) {
      const text = cleanText(body.add, MAX_MEMORY_CHARS + 1, false);
      if (!text) throw new BadRequest(400, "メモリの内容が空です。");
      if (Array.from(text).length > MAX_MEMORY_CHARS) {
        throw new BadRequest(400, "メモリは " + MAX_MEMORY_CHARS + " 文字までです。");
      }
      const count = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM memory").toArray()[0]?.n ?? 0;
      if (count >= MAX_MEMORY_ITEMS) {
        throw new BadRequest(400, "メモリは " + MAX_MEMORY_ITEMS + " 件までです。");
      }
      this.sql.exec("INSERT INTO memory (text, at) VALUES (?, ?)", text, Date.now());
      await this.touch();
      return json({ ok: true });
    }

    if ("remove" in body) {
      const index = body.remove;
      if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
        throw new BadRequest(400, "remove は 0 以上の整数にしてください。");
      }
      const rows = this.sql.exec<MemoryRow>("SELECT id, text FROM memory ORDER BY id ASC").toArray();
      const target = rows[index];
      if (!target) throw new BadRequest(400, "そのメモリは存在しません。");
      this.sql.exec("DELETE FROM memory WHERE id = ?", target.id);
      await this.touch();
      return json({ ok: true });
    }

    throw new BadRequest(400, "add または remove が必要です。");
  }

  // ------------------------------------------------------------- presence

  private getPresence(): Response {
    const since = Date.now() - PRESENCE_FRESH_MS;
    const rows = this.sql
      .exec<PresenceRow>(
        "SELECT name, at, typing, generating, status, thinking FROM presence WHERE at >= ?",
        since,
      )
      .toArray();
    const members: Record<string, { at: number; typing: boolean; generating: boolean; status: string; thinking: string }> = {};
    for (const row of rows) {
      members[row.name] = {
        at: row.at,
        typing: row.typing === 1,
        generating: row.generating === 1,
        status: row.status,
        thinking: row.thinking,
      };
    }
    return json({ members });
  }

  private async postPresence(request: Request): Promise<Response> {
    const body = (await this.readJson(request)) as Record<string, unknown>;
    const name = cleanText(body.name, MAX_NAME_CHARS, false);
    if (!name) throw new BadRequest(400, "名前を入力してください。");

    const typing = body.typing === true ? 1 : 0;
    const generating = body.generating === true ? 1 : 0;
    const status = cleanText(body.status, MAX_STATUS_CHARS, false);
    const thinking = cleanText(body.thinking, MAX_THINKING_CHARS, false);
    const at = Date.now();

    this.sql.exec(
      `INSERT INTO presence (name, at, typing, generating, status, thinking)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         at = excluded.at,
         typing = excluded.typing,
         generating = excluded.generating,
         status = excluded.status,
         thinking = excluded.thinking`,
      name,
      at,
      typing,
      generating,
      status,
      thinking,
    );
    // 古い在室情報を掃除
    this.sql.exec("DELETE FROM presence WHERE at < ?", at - PRESENCE_FRESH_MS);
    await this.touch();
    return json({ ok: true });
  }

  // -------------------------------------------------------------- helpers

  private async readJson(request: Request): Promise<unknown> {
    const declared = Number(request.headers.get("content-length") || "0");
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      throw new BadRequest(413, "リクエストが大きすぎます。");
    }
    const buffer = await request.arrayBuffer();
    if (buffer.byteLength > MAX_BODY_BYTES) {
      throw new BadRequest(413, "リクエストが大きすぎます。");
    }
    const text = new TextDecoder().decode(buffer);
    if (!text) throw new BadRequest(400, "JSON ボディが必要です。");
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object") throw new Error("not object");
      return parsed;
    } catch {
      throw new BadRequest(400, "JSON の形式が正しくありません。");
    }
  }

  // ----------------------------------------------------------------- alarm

  async alarm(): Promise<void> {
    const last = (await this.ctx.storage.get<number>("lastActive")) || 0;
    if (Date.now() - last >= IDLE_TTL_MS) {
      // 30 分以上操作がなければ部屋のデータをすべて削除する
      this.sql.exec("DELETE FROM messages");
      this.sql.exec("DELETE FROM memory");
      this.sql.exec("DELETE FROM presence");
      await this.ctx.storage.delete("lastActive");
    } else {
      await this.ctx.storage.setAlarm(last + IDLE_TTL_MS);
    }
  }
}
