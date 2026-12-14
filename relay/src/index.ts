import { RelayRoom } from "./room";
import { searchWeb } from "./search";
import { FeedbackBox } from "./feedback";

export { RelayRoom, FeedbackBox };

/**
 * QwenFree 用の中継 Worker。
 *
 * - NVIDIA NIM（OpenAI互換）へのプロキシ: GET /v1/models, POST /v1/chat/completions
 * - Web 検索: GET /search?q=... （上流は固定。タイトル・URL・スニペットの JSON を返す）
 * - マルチユーザー部屋 API: /room/:code/{messages,memory,presence}
 * - ルームのマルチゲーム: /room/:code/game（GET 同期 / POST share_game・set_state・send_event・clear_game）
 * - フィードバック: POST /feedback（FEEDBACK_GLOBAL に保存）
 *
 * セキュリティ:
 * - 許可 Origin（room-chat / qwenfree-spin のサイト）以外は 403
 * - 上流 URL は固定（入力から URL を受け付けない = SSRF 防止）
 * - API キーはクライアント指定 > 環境変数。値は一切返さない
 * - IP 単位のレート制限、ボディサイズ・JSON バリデーション
 */

/** 中継を許可するフロントエンドの Origin（このどちらかと完全一致した場合のみ許可） */
const ALLOWED_ORIGINS = new Set([
  "https://room-chat.natlium0000.workers.dev",
  "https://qwenfree-spin.natlium0000.workers.dev",
]);
const NVIDIA_BASE = "https://integrate.api.nvidia.com/v1";

/** API のリクエストボディ上限（2MB） */
const MAX_API_BODY_BYTES = 2 * 1024 * 1024;
/** ルーム API のリクエストボディ上限（32KB） */
const MAX_ROOM_BODY_BYTES = 32 * 1024;
/** ルームゲーム API のボディ上限（share_game のHTML 200KB + JSON の余裕） */
const MAX_GAME_BODY_BYTES = 240 * 1024;

const RATE_MODELS = { limit: 60, windowMs: 60_000 };
const RATE_CHAT = { limit: 20, windowMs: 60_000 };
const RATE_ROOM_WRITE = { limit: 120, windowMs: 60_000 };
/** ゲームの状態書き込みは対戦中に増えるので専用の枠（GET は数えない） */
const RATE_GAME_WRITE = { limit: 240, windowMs: 60_000 };
const RATE_SEARCH = { limit: 20, windowMs: 60_000 };
const RATE_FEEDBACK = { limit: 6, windowMs: 60_000 };

/** フィードバック本文の上限（文字数）とボディ上限 */
const MAX_FEEDBACK_CHARS = 4000;
const MAX_FEEDBACK_BODY_BYTES = 16 * 1024;
const FEEDBACK_KINDS = new Set(["bug", "request", "ui", "model"]);

/**
 * 無制限（32768）で上げた max_tokens を上流が拒否したときに、順に下げて再試行する値。
 * 2026-12-14 の確認では GLM / MiniMax / Mistral はいずれも 32768 を受け付けたが、
 * モデル側の上限が変わってもアーティファクトが切れないように保険を置く。
 */
const MAX_TOKEN_FALLBACKS = [16384, 8192];

/** 検索クエリの長さ制限 */
const MIN_QUERY_CHARS = 1;
const MAX_QUERY_CHARS = 200;
/** 検索 API のボディ上限（4KB） */
const MAX_SEARCH_BODY_BYTES = 4 * 1024;

const ROOM_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{8,12}$/;
const ROOM_PATH_PATTERN = /^\/room\/([^/]+)\/(messages|memory|presence|game)$/;

interface Env {
  RELAY_ROOM: DurableObjectNamespace;
  FEEDBACK_GLOBAL: DurableObjectNamespace;
  NVIDIA_API_KEY?: string;
}

/** すべてのレスポンスに共通で付けるセキュリティヘッダー */
const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

function corsHeaders(origin: string): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin,
    "Vary": "Origin",
  };
}

function preflightHeaders(origin: string): Record<string, string> {
  return {
    ...corsHeaders(origin),
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Connect-Password",
    "Access-Control-Max-Age": "86400",
  };
}

function withHeaders(base: Record<string, string>, extra: Record<string, string>): Headers {
  const headers = new Headers();
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
  for (const [k, v] of Object.entries(base)) headers.set(k, v);
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return headers;
}

function json(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  const headers = withHeaders({ "Content-Type": "application/json; charset=utf-8" }, extra);
  return new Response(JSON.stringify(body), { status, headers });
}

function errorJson(status: number, message: string, extra: Record<string, string> = {}): Response {
  return json({ error: { message } }, status, extra);
}

/** クライアント IP（Cloudflare が付けるヘッダー） */
function clientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}

/** 単純な固定窓レート制限（Worker インスタンス単位のベストエフォート） */
const buckets = new Map<string, { start: number; count: number }>();

function isRateLimited(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  if (buckets.size > 10_000) {
    for (const [k, b] of buckets) {
      if (now - b.start >= windowMs) buckets.delete(k);
    }
  }
  const bucket = buckets.get(key);
  if (!bucket || now - bucket.start >= windowMs) {
    buckets.set(key, { start: now, count: 1 });
    return false;
  }
  bucket.count += 1;
  return bucket.count > limit;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** ボディを読み、サイズ上限と JSON 妥当性を検証して返す */
async function readJsonBody(request: Request, maxBytes: number): Promise<unknown> {
  const declared = Number(request.headers.get("content-length") || "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpError(413, "リクエストが大きすぎます。");
  }
  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new HttpError(413, "リクエストが大きすぎます。");
  }
  const text = new TextDecoder().decode(buffer);
  if (!text) throw new HttpError(400, "JSON ボディが必要です。");
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "JSON の形式が正しくありません。");
  }
}

function isChatBody(value: unknown): value is { model: string; messages: unknown[] } {
  if (!value || typeof value !== "object") return false;
  const body = value as Record<string, unknown>;
  return typeof body.model === "string" && body.model.length > 0 && Array.isArray(body.messages);
}

/** クライアントの Authorization ヘッダー（Bearer のみ受け付ける） */
function clientAuthorization(request: Request): string | null {
  const auth = request.headers.get("Authorization");
  if (!auth) return null;
  return /^Bearer\s+\S+/i.test(auth.trim()) ? auth.trim() : null;
}

/**
 * 上流のエラー応答を、内部情報を含まない形に整える。
 * detail だけを取り出す版（max_tokens 超過のときだけ再試行したいので、本文を先に読む）。
 */
async function upstreamDetail(upstream: Response): Promise<string> {
  let detail = "";
  try {
    const text = await upstream.text();
    try {
      const data = JSON.parse(text) as Record<string, unknown>;
      const error = data.error as Record<string, unknown> | undefined;
      detail =
        (typeof data.detail === "string" && data.detail) ||
        (typeof data.message === "string" && data.message) ||
        (error && typeof error.message === "string" && error.message) ||
        "";
    } catch {
      detail = text;
    }
  } catch {
    /* 本文は読めなくてもよい */
  }
  return String(detail).replace(/\s+/g, " ").slice(0, 240);
}

/** 上流のエラー応答を、内部情報を含まない形に整える */
async function upstreamErrorResponse(upstream: Response, extra: Record<string, string>): Promise<Response> {
  const detail = await upstreamDetail(upstream);
  const status = upstream.status >= 500 ? 502 : upstream.status;
  return errorJson(status, "上流 API がエラーを返しました。" + (detail ? " " + detail : ""), extra);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const originOk = ALLOWED_ORIGINS.has(origin);

    // プリフライト
    if (request.method === "OPTIONS") {
      if (!originOk) return errorJson(403, "許可されていない Origin です。");
      return new Response(null, { status: 204, headers: withHeaders(preflightHeaders(origin), {}) });
    }

    // 本番リクエストも Origin 完全一致のみ許可
    if (!originOk) return errorJson(403, "許可されていない Origin です。");

    const cors = corsHeaders(origin);

    try {
      if (url.pathname === "/v1/models") {
        if (request.method !== "GET") return errorJson(405, "GET のみ利用できます。", cors);
        return await handleModels(request, env, cors);
      }

      if (url.pathname === "/v1/chat/completions") {
        if (request.method !== "POST") return errorJson(405, "POST のみ利用できます。", cors);
        return await handleChat(request, env, cors);
      }

      if (url.pathname === "/search") {
        if (request.method !== "GET" && request.method !== "POST") {
          return errorJson(405, "GET / POST のみ利用できます。", cors);
        }
        return await handleSearch(request, url, cors);
      }

      if (url.pathname === "/feedback") {
        if (request.method !== "POST") return errorJson(405, "POST のみ利用できます。", cors);
        return await handleFeedback(request, env, cors);
      }

      const roomMatch = url.pathname.match(ROOM_PATH_PATTERN);
      if (roomMatch) {
        return await handleRoom(request, env, roomMatch[1], roomMatch[2], cors);
      }

      return errorJson(404, "Not found", cors);
    } catch (err) {
      if (err instanceof HttpError) return errorJson(err.status, err.message, cors);
      // 内部情報・スタックトレースは返さない
      return errorJson(500, "サーバーエラーが発生しました。", cors);
    }
  },
} satisfies ExportedHandler<Env>;

async function handleModels(request: Request, env: Env, cors: Record<string, string>): Promise<Response> {
  const ip = clientIp(request);
  if (isRateLimited("models:" + ip, RATE_MODELS.limit, RATE_MODELS.windowMs)) {
    return errorJson(429, "リクエストが多すぎます。しばらく待ってください。", cors);
  }

  const auth = clientAuthorization(request) || (env.NVIDIA_API_KEY ? "Bearer " + env.NVIDIA_API_KEY : "");
  if (!auth) return errorJson(503, "サーバーの API キーが未設定です。", cors);

  const upstream = await fetch(NVIDIA_BASE + "/models", {
    method: "GET",
    headers: { Authorization: auth, Accept: "application/json" },
  });
  if (!upstream.ok) return upstreamErrorResponse(upstream, cors);

  const text = await upstream.text();
  const headers = withHeaders({ "Content-Type": "application/json; charset=utf-8" }, cors);
  return new Response(text, { status: 200, headers });
}

async function handleChat(request: Request, env: Env, cors: Record<string, string>): Promise<Response> {
  const ip = clientIp(request);
  if (isRateLimited("chat:" + ip, RATE_CHAT.limit, RATE_CHAT.windowMs)) {
    return errorJson(429, "リクエストが多すぎます。しばらく待ってください。", cors);
  }

  const body = await readJsonBody(request, MAX_API_BODY_BYTES);
  if (!isChatBody(body)) {
    return errorJson(400, "model と messages が必要です。", cors);
  }

  const auth = clientAuthorization(request) || (env.NVIDIA_API_KEY ? "Bearer " + env.NVIDIA_API_KEY : "");
  if (!auth) return errorJson(503, "サーバーの API キーが未設定です。", cors);

  // 上流 URL は固定（入力から URL を受け付けない）
  const accept = request.headers.get("Accept") || "text/event-stream";
  const callUpstream = (payload: unknown) =>
    fetch(NVIDIA_BASE + "/chat/completions", {
      method: "POST",
      headers: {
        Authorization: auth,
        "Content-Type": "application/json",
        Accept: accept,
      },
      body: JSON.stringify(payload),
    });

  let payload = body as Record<string, unknown>;
  let upstream = await callUpstream(payload);

  /* max_tokens が大きすぎて上流が 400 / 422 を返したときは、小さい値で自動再試行する
     （アプリは無制限時に 32768 を送るため、モデル側の上限が下がっても本文が切れない）。 */
  for (let retry = 0; !upstream.ok && retry < MAX_TOKEN_FALLBACKS.length; retry += 1) {
    if (upstream.status !== 400 && upstream.status !== 422) break;
    const detail = await upstreamDetail(upstream);
    const requested = typeof payload.max_tokens === "number" ? (payload.max_tokens as number) : 0;
    const next = MAX_TOKEN_FALLBACKS.find((v) => v < requested);
    if (!next || !/max_tokens|max tokens|token/i.test(detail)) {
      return errorJson(upstream.status, "上流 API がエラーを返しました。" + (detail ? " " + detail : ""), cors);
    }
    payload = { ...payload, max_tokens: next };
    upstream = await callUpstream(payload);
  }

  if (!upstream.ok) return upstreamErrorResponse(upstream, cors);

  const headers = withHeaders(
    {
      "Content-Type": upstream.headers.get("Content-Type") || "text/event-stream; charset=utf-8",
      "X-Accel-Buffering": "no",
    },
    cors,
  );
  // SSE ストリーミングをそのまま透過
  return new Response(upstream.body, { status: upstream.status, headers });
}

/**
 * GET /search?q=... または POST /search { q }
 *
 * - Origin は呼び出し元の完全一致のみ（不一致は fetch 入口で 403）
 * - IP 単位 20/分のレート制限
 * - クエリは 1〜200 文字
 * - 上流は search.ts で固定（リクエストから URL を受け付けない）
 * - 返すのはタイトル・http(s) の URL・スニペットだけ
 */
async function handleSearch(request: Request, url: URL, cors: Record<string, string>): Promise<Response> {
  const ip = clientIp(request);
  if (isRateLimited("search:" + ip, RATE_SEARCH.limit, RATE_SEARCH.windowMs)) {
    return errorJson(429, "検索が多すぎます。少し待ってから試してください。", cors);
  }

  let rawQuery = "";
  if (request.method === "GET") {
    rawQuery = url.searchParams.get("q") || "";
  } else {
    const body = await readJsonBody(request, MAX_SEARCH_BODY_BYTES);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return errorJson(400, "JSON オブジェクトが必要です。", cors);
    }
    const q = (body as Record<string, unknown>).q;
    if (typeof q !== "string") return errorJson(400, "q（検索語）が必要です。", cors);
    rawQuery = q;
  }

  // 制御文字を除いて 1 行にする
  const query = rawQuery
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (query.length < MIN_QUERY_CHARS) {
    return errorJson(400, "検索語を入力してください。", cors);
  }
  if (query.length > MAX_QUERY_CHARS) {
    return errorJson(400, `検索語は ${MAX_QUERY_CHARS} 文字までです。`, cors);
  }

  const outcome = await searchWeb(query);
  return json(
    {
      query,
      source: outcome.source,
      count: outcome.results.length,
      results: outcome.results,
    },
    200,
    cors,
  );
}

/**
 * POST /feedback — アプリからのバグ報告・要望を保存する。
 *
 * - Origin 完全一致（fetch 入口）、IP 単位 6/分のレート制限
 * - 種類は bug / request / ui / model の 4 つ、本文 1〜4000 文字、ボディ 16KB まで
 * - 本文は HTML として描画しないのでエスケープせず、JSON のまま DO に保存する
 * - IP アドレスは保存しない（国だけを残す）
 */
async function handleFeedback(request: Request, env: Env, cors: Record<string, string>): Promise<Response> {
  const ip = clientIp(request);
  if (isRateLimited("feedback:" + ip, RATE_FEEDBACK.limit, RATE_FEEDBACK.windowMs)) {
    return errorJson(429, "送信が多すぎます。しばらく待ってからお試しください。", cors);
  }

  const raw = await readJsonBody(request, MAX_FEEDBACK_BODY_BYTES);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return errorJson(400, "JSON オブジェクトが必要です。", cors);
  }
  const rec = raw as Record<string, unknown>;

  const kind = typeof rec.kind === "string" ? rec.kind.trim().toLowerCase() : "";
  if (!FEEDBACK_KINDS.has(kind)) {
    return errorJson(400, "kind（種類）が正しくありません。", cors);
  }

  const text = typeof rec.body === "string"
    ? rec.body.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim()
    : "";
  if (!text) return errorJson(400, "内容（body）が必要です。", cors);
  if (text.length > MAX_FEEDBACK_CHARS) {
    return errorJson(413, `内容は ${MAX_FEEDBACK_CHARS} 文字までです。`, cors);
  }

  let context = "{}";
  if (rec.context && typeof rec.context === "object" && !Array.isArray(rec.context)) {
    try {
      context = JSON.stringify(rec.context).slice(0, 6000);
    } catch {
      context = "{}";
    }
  }

  const country = (request.cf as IncomingRequestCfProperties | undefined)?.country || "";
  const stub = env.FEEDBACK_GLOBAL.get(env.FEEDBACK_GLOBAL.idFromName("global"));
  const saved = await stub.fetch(
    new Request("https://feedback.internal/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind, body: text, context, country }),
    }),
  );

  if (!saved.ok) return errorJson(502, "フィードバックを保存できませんでした。", cors);
  const data = (await saved.json().catch(() => null)) as { id?: string; count?: number } | null;
  return json(
    { ok: true, id: data?.id || "", count: typeof data?.count === "number" ? data.count : null },
    200,
    cors,
  );
}

async function handleRoom(
  request: Request,
  env: Env,
  rawCode: string,
  kind: string,
  cors: Record<string, string>,
): Promise<Response> {
  const code = rawCode.trim().toUpperCase();
  if (!ROOM_CODE_PATTERN.test(code)) {
    return errorJson(400, "ルームコードの形式が正しくありません。", cors);
  }
  if (request.method !== "GET" && request.method !== "POST") {
    return errorJson(405, "GET / POST のみ利用できます。", cors);
  }

  const isGame = kind === "game";
  const bodyLimit = isGame ? MAX_GAME_BODY_BYTES : MAX_ROOM_BODY_BYTES;

  if (request.method === "POST") {
    const ip = clientIp(request);
    const rate = isGame ? RATE_GAME_WRITE : RATE_ROOM_WRITE;
    if (isRateLimited((isGame ? "gamewrite:" : "roomwrite:") + ip, rate.limit, rate.windowMs)) {
      return errorJson(429, "送信が多すぎます。しばらく待ってください。", cors);
    }
    const declared = Number(request.headers.get("content-length") || "0");
    if (Number.isFinite(declared) && declared > bodyLimit) {
      return errorJson(413, "リクエストが大きすぎます。", cors);
    }
  }

  const stub = env.RELAY_ROOM.get(env.RELAY_ROOM.idFromName(code));
  const target = new URL(request.url);
  target.pathname = `/room/${code}/${kind}`;
  const doResponse = await stub.fetch(new Request(target.toString(), request));

  // DO の応答に CORS / セキュリティヘッダーを付けて返す
  const headers = new Headers(doResponse.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
  for (const [k, v] of Object.entries(cors)) headers.set(k, v);
  return new Response(doResponse.body, { status: doResponse.status, headers });
}
