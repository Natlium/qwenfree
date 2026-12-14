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
 * v6.1 マルチゲーム:
 *   GET  /room/:code/game[?since=N&sv=V&code=1]
 *     -> { game: { id, title, host, updatedAt, version } | null,
 *          stateVersion, state?  (sv と違うときだけ),
 *          events: [{ seq, from, payload, at }], lastSeq, members: string[], code? }
 *   POST /room/:code/game  body: { action: "share_game" | "set_state" | "send_event" | "clear_game", ... }
 *
 * 放置された部屋は 30 分の無操作で Alarm が発火し、全データ（ゲームを含む）を削除する。
 */

const IDLE_TTL_MS = 30 * 60 * 1000;

const MAX_NAME_CHARS = 24;
const MAX_MESSAGE_CHARS = 4000;
const MAX_MESSAGES = 200;
const MAX_MEMORY_CHARS = 200;
const MAX_MEMORY_ITEMS = 50;
const MAX_STATUS_CHARS = 200;
const MAX_THINKING_CHARS = 600;
/** 生成中の本文（ルームの他メンバーの画面に流す抜粋）の上限 */
const MAX_PARTIAL_CHARS = 1200;
const MAX_BODY_BYTES = 32 * 1024;
/** share_game（アーティファクトHTML）だけは大きいので別枠 */
const MAX_GAME_BODY_BYTES = 240 * 1024;
const MAX_GAME_CODE_BYTES = 200 * 1024;
const MAX_GAME_TITLE_CHARS = 120;
const MAX_GAME_ID_CHARS = 64;
const MAX_STATE_BYTES = 64 * 1024;
const MAX_EVENT_BYTES = 8 * 1024;
const MAX_EVENTS = 60;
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

/** UTF-8 でのバイト数（コードのサイズ上限判定用） */
function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * 共有状態 / イベントのペイロードを検証して JSON 文字列にする。
 * 関数・undefined・循環参照を含む値は JSON 化の時点で落ちる（400 を返す）。
 */
function stringifyJsonValue(raw: unknown, maxBytes: number, label: string): string {
  if (raw === undefined) throw new BadRequest(400, label + " が必要です。");
  let json: string;
  try {
    json = JSON.stringify(raw);
  } catch {
    throw new BadRequest(400, label + " は JSON にできる値にしてください。");
  }
  if (typeof json !== "string") throw new BadRequest(400, label + " は JSON にできる値にしてください。");
  if (byteLength(json) > maxBytes) {
    throw new BadRequest(400, label + " は " + Math.round(maxBytes / 1024) + "KB までです。");
  }
  return json;
}

function parseJsonSafe(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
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
  text?: string;
}

interface GameRow extends Record<string, unknown> {
  id: string;
  title: string;
  code: string;
  host: string;
  updated_at: number;
  version: number;
}

interface GameStateRow extends Record<string, unknown> {
  json: string;
  version: number;
}

interface GameEventRow extends Record<string, unknown> {
  seq: number;
  from_name: string;
  payload: string;
  at: number;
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
      thinking TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL DEFAULT ''
    )`);
    // v6.4: 生成中の本文を共有する列を足す（既存の部屋のテーブルにも後から追加する）
    const presenceCols = this.sql
      .exec<{ name: string }>("PRAGMA table_info(presence)")
      .toArray()
      .map((r) => r.name);
    if (!presenceCols.includes("text")) {
      this.sql.exec("ALTER TABLE presence ADD COLUMN text TEXT NOT NULL DEFAULT ''");
    }
    // v6.1: ルームで遊ぶゲーム（1 部屋 1 ゲーム）
    this.sql.exec(`CREATE TABLE IF NOT EXISTS game (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      code TEXT NOT NULL,
      host TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      version INTEGER NOT NULL DEFAULT 1
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS game_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      json TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 0,
      at INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS game_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      from_name TEXT NOT NULL,
      payload TEXT NOT NULL,
      at INTEGER NOT NULL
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
      if (kind === "game") {
        if (method === "GET") return this.getGame(url);
        if (method === "POST") return await this.postGame(request);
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

  private memberNames(): string[] {
    const since = Date.now() - PRESENCE_FRESH_MS;
    return this.sql
      .exec<PresenceRow>("SELECT name, at FROM presence WHERE at >= ? ORDER BY at DESC", since)
      .toArray()
      .map((r) => r.name);
  }

  private getPresence(): Response {
    const since = Date.now() - PRESENCE_FRESH_MS;
    const rows = this.sql
      .exec<PresenceRow>(
        "SELECT name, at, typing, generating, status, thinking, text FROM presence WHERE at >= ?",
        since,
      )
      .toArray();
    const members: Record<string, { at: number; typing: boolean; generating: boolean; status: string; thinking: string; text: string }> = {};
    for (const row of rows) {
      members[row.name] = {
        at: row.at,
        typing: row.typing === 1,
        generating: row.generating === 1,
        status: row.status,
        thinking: row.thinking,
        text: row.text || "",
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
    const text = cleanText(body.text, MAX_PARTIAL_CHARS, false);
    const at = Date.now();

    this.sql.exec(
      `INSERT INTO presence (name, at, typing, generating, status, thinking, text)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         at = excluded.at,
         typing = excluded.typing,
         generating = excluded.generating,
         status = excluded.status,
         thinking = excluded.thinking,
         text = excluded.text`,
      name,
      at,
      typing,
      generating,
      status,
      thinking,
      text,
    );
    // 古い在室情報を掃除
    this.sql.exec("DELETE FROM presence WHERE at < ?", at - PRESENCE_FRESH_MS);
    await this.touch();
    return json({ ok: true });
  }

  // ----------------------------------------------------------------- game

  private currentGame(): { id: string; title: string; host: string; updatedAt: number; version: number } | null {
    const row = this.sql
      .exec<GameRow>("SELECT id, title, host, updated_at, version FROM game LIMIT 1")
      .toArray()[0];
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      host: row.host,
      updatedAt: row.updated_at,
      version: row.version,
    };
  }

  private getGame(url: URL): Response {
    const sinceRaw = Number(url.searchParams.get("since") ?? "0");
    const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : 0;
    const svRaw = Number(url.searchParams.get("sv") ?? "-1");
    const sv = Number.isFinite(svRaw) ? Math.floor(svRaw) : -1;
    const wantCode = url.searchParams.get("code") === "1";

    const game = this.currentGame();
    if (!game) {
      return json({ game: null, stateVersion: 0, events: [], lastSeq: 0, members: this.memberNames() });
    }

    const stateRow = this.sql
      .exec<GameStateRow>("SELECT json, version FROM game_state WHERE id = 1")
      .toArray()[0];
    const stateVersion = stateRow ? stateRow.version : 0;

    const events = this.sql
      .exec<GameEventRow>(
        "SELECT seq, from_name, payload, at FROM game_events WHERE seq > ? ORDER BY seq ASC LIMIT ?",
        since,
        MAX_EVENTS,
      )
      .toArray()
      .map((r) => ({ seq: r.seq, from: r.from_name, payload: parseJsonSafe(r.payload), at: r.at }));

    const lastSeq = this.sql
      .exec<{ m: number | null }>("SELECT MAX(seq) AS m FROM game_events")
      .toArray()[0]?.m ?? 0;

    const body: Record<string, unknown> = {
      game,
      stateVersion,
      events,
      lastSeq,
      members: this.memberNames(),
    };
    // 状態は「クライアントが持っている版と違うとき」だけ返す（高頻度ポーリングを軽くする）
    if (stateRow && sv !== stateVersion) body.state = parseJsonSafe(stateRow.json);
    if (wantCode) {
      const codeRow = this.sql.exec<{ code: string }>("SELECT code FROM game LIMIT 1").toArray()[0];
      body.code = codeRow ? codeRow.code : "";
    }
    return json(body);
  }

  private async postGame(request: Request): Promise<Response> {
    const body = (await this.readJson(request, MAX_GAME_BODY_BYTES)) as Record<string, unknown>;
    const action = typeof body.action === "string" ? body.action : "";

    if (action === "share_game") {
      const title = cleanText(body.title, MAX_GAME_TITLE_CHARS, false) || "ルームゲーム";
      const host = cleanText(body.host, MAX_NAME_CHARS, false) || "?";
      const rawCode = body.code;
      if (typeof rawCode !== "string" || !rawCode.trim()) {
        throw new BadRequest(400, "code（ゲームのHTML）が必要です。");
      }
      if (byteLength(rawCode) > MAX_GAME_CODE_BYTES) {
        throw new BadRequest(413, "ゲームが大きすぎます（" + Math.round(MAX_GAME_CODE_BYTES / 1024) + "KB まで）。");
      }
      const id = cleanText(body.id, MAX_GAME_ID_CHARS, false) || "game-" + Date.now().toString(36);
      const at = Date.now();

      this.sql.exec("DELETE FROM game");
      this.sql.exec("DELETE FROM game_state");
      this.sql.exec("DELETE FROM game_events");
      this.sql.exec(
        "INSERT INTO game (id, title, code, host, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)",
        id,
        title,
        rawCode,
        host,
        at,
      );
      await this.touch();
      return json({
        ok: true,
        game: { id, title, host, updatedAt: at, version: 1 },
        stateVersion: 0,
        lastSeq: 0,
        members: this.memberNames(),
      });
    }

    if (action === "set_state") {
      if (!this.currentGame()) throw new BadRequest(409, "ゲームがありません。");
      const stateJson = stringifyJsonValue(body.state, MAX_STATE_BYTES, "state");
      const at = Date.now();
      const current = this.sql
        .exec<GameStateRow>("SELECT json, version FROM game_state WHERE id = 1")
        .toArray()[0];
      const nextVersion = (current ? current.version : 0) + 1;
      this.sql.exec(
        `INSERT INTO game_state (id, json, version, at) VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET json = excluded.json, version = excluded.version, at = excluded.at`,
        stateJson,
        nextVersion,
        at,
      );
      await this.touch();
      return json({ ok: true, stateVersion: nextVersion, at });
    }

    if (action === "send_event") {
      if (!this.currentGame()) throw new BadRequest(409, "ゲームがありません。");
      const from = cleanText(body.from, MAX_NAME_CHARS, false) || "?";
      const payloadJson = stringifyJsonValue(body.payload, MAX_EVENT_BYTES, "payload");
      const at = Date.now();
      this.sql.exec(
        "INSERT INTO game_events (from_name, payload, at) VALUES (?, ?, ?)",
        from,
        payloadJson,
        at,
      );
      this.sql.exec(
        "DELETE FROM game_events WHERE seq NOT IN (SELECT seq FROM game_events ORDER BY seq DESC LIMIT ?)",
        MAX_EVENTS,
      );
      const seq = this.sql
        .exec<{ s: number | null }>("SELECT last_insert_rowid() AS s")
        .toArray()[0]?.s ?? 0;
      await this.touch();
      return json({ ok: true, seq, at });
    }

    if (action === "clear_game") {
      this.sql.exec("DELETE FROM game");
      this.sql.exec("DELETE FROM game_state");
      this.sql.exec("DELETE FROM game_events");
      await this.touch();
      return json({ ok: true });
    }

    throw new BadRequest(400, "action が正しくありません。");
  }

  // -------------------------------------------------------------- helpers

  private async readJson(request: Request, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
    const declared = Number(request.headers.get("content-length") || "0");
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new BadRequest(413, "リクエストが大きすぎます。");
    }
    const buffer = await request.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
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
      // 30 分以上操作がなければ部屋のデータをすべて削除する（ゲームも含む）
      this.sql.exec("DELETE FROM messages");
      this.sql.exec("DELETE FROM memory");
      this.sql.exec("DELETE FROM presence");
      this.sql.exec("DELETE FROM game");
      this.sql.exec("DELETE FROM game_state");
      this.sql.exec("DELETE FROM game_events");
      await this.ctx.storage.delete("lastActive");
    } else {
      await this.ctx.storage.setAlarm(last + IDLE_TTL_MS);
    }
  }
}
