import { RelayRoom } from "./room";
import { searchWeb } from "./search";
import { fetchWeather } from "./weather";
import { fetchNews } from "./news";
import { FeedbackBox } from "./feedback";
import { PairBox } from "./pair";
import { RateBox } from "./rate";
import { ReadUrlError, readUrl } from "./readurl";

export { RelayRoom, FeedbackBox, PairBox, RateBox };

/**
 * QwenFree 用の中継 Worker。
 *
 * - 上流（OpenAI互換。2026-12-15 から TokenHarbor）へのプロキシ: GET /v1/models, POST /v1/chat/completions
 * - Groq（2026-12-15 に標準へ統合）: モデル ID の "groq/" 接頭辞で振り分け、Groq の OpenAI 互換 API へ転送
 * - Web 検索: GET /search?q=... （上流は固定。タイトル・URL・スニペットの JSON を返す）
 * - 天気: GET /weather?q=... （Open-Meteo の地名検索＋予報。API キー不要・上流固定）
 * - ニュース: GET /news?q=... （Google News RSS → NHK / Yahoo の順。上流固定）
 * - マルチユーザー部屋 API: /room/:code/{messages,memory,presence}
 * - ルームのマルチゲーム: /room/:code/game（GET 同期 / POST share_game・set_state・send_event・clear_game）
 * - フィードバック: POST /feedback（FEEDBACK_GLOBAL に保存）
 * - 設定ペアリング: POST /pair/create, POST /pair/claim（1 回だけ引き継ぎ）
 *   v6.5 からは完全ゼロ知識: コードも暗号鍵もクライアントが作り、サーバーは
 *   idHash（コードのハッシュ）と AES-GCM の暗号文だけを 5 分預かる。
 *   API キーを運ぶので、許可 Origin・IP レート制限・5 回失敗でロック。
 *
 * セキュリティ:
 * - 許可 Origin（room-chat / qwenfree-spin のサイト）以外は 403
 * - 上流 URL は固定（入力から URL を受け付けない = SSRF 防止）
 * - API キーはクライアント指定 > 環境変数。値は一切返さない
 * - IP 単位のレート制限は Durable Object `RateBox` に集約（拠点・インスタンスをまたいで共有）
 * - ボディサイズ・JSON バリデーション
 */

/** 中継を許可するフロントエンドの Origin（このどちらかと完全一致した場合のみ許可） */
const ALLOWED_ORIGINS = new Set([
  "https://room-chat.natlium0000.workers.dev",
  "https://qwenfree-spin.natlium0000.workers.dev",
]);
/*
 * 上流の既定 URL（OpenAI 互換）。2026-12-15 に NVIDIA NIM から TokenHarbor へ切り替えた。
 * URL はクライアントから受け付けず、Worker の変数 UPSTREAM_BASE かこの定数だけ（SSRF 防止）。
 * 差し替えるときは wrangler.jsonc の vars.UPSTREAM_BASE を変えるか、この定数を編集する。
 */
const DEFAULT_UPSTREAM_BASE = "https://tokenharbor.ai/v1";

/** 上流 URL（https のみ受け付ける。環境変数は開発者だけが設定できる） */
function upstreamBase(env: Env): string {
  const raw = (env.UPSTREAM_BASE || "").trim().replace(/\/+$/, "");
  return /^https:\/\/[^\s]+$/i.test(raw) ? raw : DEFAULT_UPSTREAM_BASE;
}

/*
 * Groq（OpenAI 互換）の上流。2026-12-15 に標準（Default API）へ統合した。
 * URL はクライアントから受け付けず、この定数だけ（SSRF 防止）。
 * API キーは secret: wrangler secret put GROQ_API_KEY
 */
const GROQ_UPSTREAM_BASE = "https://api.groq.com/openai/v1";
/** Groq 由来のモデル ID に付ける接頭辞（中継が Groq へ振り分ける目印。ID 衝突も避ける） */
const GROQ_MODEL_PREFIX = "groq/";
/** 接頭辞を除いた Groq のモデル ID の形（上流への JSON に載せるだけなので URL には使わない） */
const GROQ_MODEL_ID_PATTERN = /^[A-Za-z0-9._:\/-]{1,120}$/;
/**
 * Groq の一覧のうち、チャット以外専用（音声認識・TTS・プロンプトガード）を外すための目印。
 * 2026-12-15 の実レスポンスでは whisper-large-v3(-turbo) / canopylabs/orpheus-* /
 * meta-llama/llama-prompt-guard-2-* / openai/gpt-oss-safeguard-20b が該当した。
 */
const GROQ_NON_CHAT_PATTERN =
  /(whisper|transcri|speech|(^|[^a-z])tts([^a-z]|$)|orpheus|playai|guard|safeguard|moderation|embed|rerank)/i;

/** Groq の API キー（サーバー側。wrangler secret put GROQ_API_KEY） */
function groqApiKey(env: Env): string {
  return (env.GROQ_API_KEY || "").trim();
}

/**
 * Groq へ送る Authorization ヘッダー。
 * サーバーの GROQ_API_KEY を優先し、未設定のときだけクライアントの Bearer を使う。
 * 利用者が設定したキー（TokenHarbor 用）を別会社の Groq へ渡さないための順序。
 */
function groqAuthorization(request: Request, env: Env): string {
  const server = groqApiKey(env);
  if (server) return "Bearer " + server;
  return clientAuthorization(request) || "";
}

/** Groq の一覧から、チャットで使えるモデルだけを残す */
function isGroqChatModel(entry: Record<string, unknown>): boolean {
  const id = typeof entry.id === "string" ? entry.id : "";
  if (!id) return false;
  if (entry.active === false) return false;
  const outputs = entry.output_modalities;
  if (Array.isArray(outputs) && outputs.length) {
    const kinds = outputs.map((m) => String(m).toLowerCase());
    if (!kinds.includes("text")) return false;
  }
  return !GROQ_NON_CHAT_PATTERN.test(id);
}

/** 上流のモデル一覧を取り出す（失敗は UpstreamModelsError にして、呼び出し側で扱う） */
class UpstreamModelsError extends Error {
  status: number;
  detail: string;
  constructor(status: number, detail: string) {
    super(detail || "models error");
    this.status = status;
    this.detail = detail;
  }
}

async function fetchUpstreamModels(base: string, auth: string): Promise<unknown[]> {
  const res = await fetch(base + "/models", {
    method: "GET",
    headers: { Authorization: auth, Accept: "application/json" },
  });
  if (!res.ok) throw new UpstreamModelsError(res.status, await upstreamDetail(res));
  const data = (await res.json().catch(() => null)) as { data?: unknown } | null;
  if (!data || !Array.isArray(data.data)) throw new UpstreamModelsError(502, "モデル一覧の形式が想定と違います。");
  return data.data;
}

/** サーバー側の API キー（新しい DEFAULT_API_KEY を優先し、旧 NVIDIA_API_KEY はフォールバック） */
function serverApiKey(env: Env): string {
  return env.DEFAULT_API_KEY || env.NVIDIA_API_KEY || "";
}

/** API のリクエストボディ上限（2MB） */
const MAX_API_BODY_BYTES = 2 * 1024 * 1024;
/** ルーム API のリクエストボディ上限（32KB） */
const MAX_ROOM_BODY_BYTES = 32 * 1024;
/** ルームゲーム API のボディ上限（share_game のHTML 200KB + JSON の余裕） */
const MAX_GAME_BODY_BYTES = 240 * 1024;

const RATE_MODELS = { limit: 60, windowMs: 60_000 };
const RATE_CHAT = { limit: 20, windowMs: 60_000 };
const RATE_ROOM_WRITE = { limit: 120, windowMs: 60_000 };
/**
 * v6.7: ルームの読み取り（GET /room/:code/{messages,memory,presence,game}）の枠。
 * アプリは 2 秒ごとに messages / presence / game の 3 本を読むので 1 クライアント 90 回/分。
 * 同じ回線で 2〜3 台使っても詰まらないよう 240 回/分にする（以前は制限なし）。
 */
const RATE_ROOM_READ = { limit: 240, windowMs: 60_000 };
/** ゲームの状態書き込みは対戦中に増えるので専用の枠（GET は数えない） */
const RATE_GAME_WRITE = { limit: 240, windowMs: 60_000 };
const RATE_SEARCH = { limit: 20, windowMs: 60_000 };
const RATE_WEATHER = { limit: 20, windowMs: 60_000 };
const RATE_NEWS = { limit: 15, windowMs: 60_000 };
/** v6.8: URL の本文取得（外部へ取りに行くので他より厳しめ） */
const RATE_READ_URL = { limit: 10, windowMs: 60_000 };
const RATE_FEEDBACK = { limit: 6, windowMs: 60_000 };
const RATE_PAIR_CREATE = { limit: 10, windowMs: 60_000 };
const RATE_PAIR_CLAIM = { limit: 15, windowMs: 60_000 };
/** 管理者用フィードバック閲覧（トークンを持っている前提なので控えめ） */
const RATE_FEEDBACK_LIST = { limit: 30, windowMs: 60_000 };

/** フィードバック本文の上限（文字数）とボディ上限 */
const MAX_FEEDBACK_CHARS = 4000;
const MAX_FEEDBACK_BODY_BYTES = 16 * 1024;
const FEEDBACK_KINDS = new Set(["bug", "request", "ui", "model"]);

/** ペアリングのリクエストボディ上限（暗号文 base64 32KB + 余裕） */
const MAX_PAIR_BODY_BYTES = 64 * 1024;
/** DO に預ける暗号文 JSON の上限（DO 側の上限と揃える） */
const MAX_PAIR_PAYLOAD_BYTES = 40 * 1024;
/** ペアリングの ID ハッシュ（SHA-256 の 16 進 64 文字）。コード自体は受け取らない */
const PAIR_ID_HASH_PATTERN = /^[a-f0-9]{64}$/;
/** base64（URL 安全な変種も許す）*/ 
const BASE64_PATTERN = /^[A-Za-z0-9+/=_-]+$/;
/** 暗号文の base64 の長さ上限（40KB の JSON に収まる範囲） */
const MAX_PAIR_CIPHERTEXT_CHARS = 44 * 1024;
const MAX_PAIR_IV_CHARS = 64;

/**
 * 無制限（32768）で上げた max_tokens を上流が拒否したときに、順に下げて再試行する値。
 * 2026-12-14 の確認では GLM / MiniMax / Mistral はいずれも 32768 を受け付けたが、
 * モデル側の上限が変わってもアーティファクトが切れないように保険を置く。
 * 2026-12-15 の Groq 追加で 16384（qwen/qwen3.8-27b）・4096（allam-2-7b）の上限が判明したため、
 * 4096 / 2048 も候補に加える（上流がエラー文に上限値を書く場合はそちらを優先する）。
 */
const MAX_TOKEN_FALLBACKS = [16384, 8192, 4096, 2048];
/** 上流エラーの本文から読み取った上限に合わせて再試行する回数の上限 */
const MAX_PARAM_RETRIES = 5;

/** 検索クエリの長さ制限 */
const MIN_QUERY_CHARS = 1;
const MAX_QUERY_CHARS = 200;
/** 検索 API のボディ上限（4KB） */
const MAX_SEARCH_BODY_BYTES = 4 * 1024;
/** 天気・ニュースの検索語の長さ制限 */
const MIN_PLACE_CHARS = 1;
const MAX_PLACE_CHARS = 80;
const MAX_NEWS_QUERY_CHARS = 120;

const ROOM_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{8,12}$/;
const ROOM_PATH_PATTERN = /^\/room\/([^/]+)\/(messages|memory|presence|game)$/;

interface Env {
  RELAY_ROOM: DurableObjectNamespace;
  FEEDBACK_GLOBAL: DurableObjectNamespace;
  PAIR_BOX: DurableObjectNamespace;
  RATE_BOX: DurableObjectNamespace;
  /** 標準 API キー（2026-12-15 から TokenHarbor。wrangler secret put DEFAULT_API_KEY） */
  DEFAULT_API_KEY?: string;
  /** 旧キー（NVIDIA NIM 時代）。DEFAULT_API_KEY が未設定のときだけ使う */
  NVIDIA_API_KEY?: string;
  /** 上流 URL の差し替え用（未設定なら DEFAULT_UPSTREAM_BASE） */
  UPSTREAM_BASE?: string;
  /** Groq の API キー（wrangler secret put GROQ_API_KEY）。標準の groq/ モデルだけに使う */
  GROQ_API_KEY?: string;
  /** v6.7: GET /feedback/list を開ける管理者トークン（wrangler secret） */
  FEEDBACK_ADMIN_TOKEN?: string;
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

/**
 * 控えめなローカル制限。Durable Object `RateBox` が一時的に使えないときだけ使う
 * ベストエフォートの保険で、通常の判定は RateBox（全拠点で共有）が行う。
 */
const fallbackBuckets = new Map<string, { start: number; count: number }>();

function isLocallyLimited(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  if (fallbackBuckets.size > 5000) {
    for (const [k, b] of fallbackBuckets) {
      if (now - b.start >= windowMs) fallbackBuckets.delete(k);
    }
  }
  const bucket = fallbackBuckets.get(key);
  if (!bucket || now - bucket.start >= windowMs) {
    fallbackBuckets.set(key, { start: now, count: 1 });
    return false;
  }
  bucket.count += 1;
  return bucket.count > limit;
}

interface RateResult {
  limited: boolean;
  retryAfter: number;
}

/**
 * IP（ハッシュ）単位のレート制限。Durable Object `RateBox` のカウンタで判定するので、
 * Cloudflare の複数拠点・複数インスタンスをまたいでも同じ値で数えられる。
 */
async function checkRate(
  env: Env,
  ip: string,
  scope: string,
  rate: { limit: number; windowMs: number },
): Promise<RateResult> {
  const ipHash = (await sha256Hex("qwenfree-rate:" + ip)).slice(0, 32);
  try {
    const stub = env.RATE_BOX.get(env.RATE_BOX.idFromName("global"));
    const res = await stub.fetch(
      new Request("https://rate.internal/rate/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope, ip: ipHash, limit: rate.limit, windowMs: rate.windowMs }),
      }),
    );
    const data = (await res.json().catch(() => null)) as
      | { ok?: boolean; limited?: boolean; retryAfter?: number }
      | null;
    if (res.ok && data && data.ok) {
      return { limited: !!data.limited, retryAfter: Math.max(1, Number(data.retryAfter) || 60) };
    }
  } catch {
    /* DO が使えないときはローカルの保険に切り替える */
  }
  return {
    limited: isLocallyLimited(scope + ":" + ipHash, rate.limit, rate.windowMs),
    retryAfter: 60,
  };
}

/** 429 の応答（Retry-After 付き） */
function tooMany(message: string, retryAfter: number, cors: Record<string, string>): Response {
  return errorJson(429, message, Object.assign({ "Retry-After": String(retryAfter) }, cors));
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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const originOk = ALLOWED_ORIGINS.has(origin);

    /* v6.7: 管理者用のフィードバック閲覧（GET /feedback/list）。
       管理スクリプト（curl 等）から叩くため Origin ヘッダーは要求せず、
       FEEDBACK_ADMIN_TOKEN との Bearer 一致だけで許可する。
       ブラウザの画面から叩かれる想定はないので CORS ヘッダーは付けない。 */
    if (url.pathname === "/feedback/list") {
      return await handleFeedbackList(request, env, url);
    }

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
        return await handleSearch(request, env, url, cors);
      }

      if (url.pathname === "/weather") {
        if (request.method !== "GET") return errorJson(405, "GET のみ利用できます。", cors);
        return await handleWeather(request, env, url, cors);
      }

      if (url.pathname === "/news") {
        if (request.method !== "GET") return errorJson(405, "GET のみ利用できます。", cors);
        return await handleNews(request, env, url, cors);
      }

      if (url.pathname === "/read-url") {
        if (request.method !== "GET") return errorJson(405, "GET のみ利用できます。", cors);
        return await handleReadUrl(request, env, url, cors);
      }

      if (url.pathname === "/feedback") {
        if (request.method !== "POST") return errorJson(405, "POST のみ利用できます。", cors);
        return await handleFeedback(request, env, cors);
      }

      if (url.pathname === "/pair/create") {
        if (request.method !== "POST") return errorJson(405, "POST のみ利用できます。", cors);
        return await handlePairCreate(request, env, cors);
      }

      if (url.pathname === "/pair/claim") {
        if (request.method !== "POST") return errorJson(405, "POST のみ利用できます。", cors);
        return await handlePairClaim(request, env, cors);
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
  const rate = await checkRate(env, clientIp(request), "models", RATE_MODELS);
  if (rate.limited) return tooMany("リクエストが多すぎます。しばらく待ってください。", rate.retryAfter, cors);

  const tokenAuth = clientAuthorization(request) || (serverApiKey(env) ? "Bearer " + serverApiKey(env) : "");
  const groqAuth = groqAuthorization(request, env);
  if (!tokenAuth && !groqAuth) return errorJson(503, "サーバーの API キーが未設定です。", cors);

  /* 2026-12-15: 標準（Default API）の一覧は TokenHarbor（:free）と Groq の統合。
     Promise.allSettled で並列に取り、片方が一時エラーでももう片方は返す。 */
  const [token, groq] = await Promise.allSettled([
    tokenAuth ? fetchUpstreamModels(upstreamBase(env), tokenAuth) : Promise.reject(new UpstreamModelsError(503, "")),
    groqAuth ? fetchUpstreamModels(GROQ_UPSTREAM_BASE, groqAuth) : Promise.reject(new UpstreamModelsError(503, "")),
  ]);

  const models: unknown[] = [];
  if (token.status === "fulfilled") models.push(...token.value);
  if (groq.status === "fulfilled") {
    for (const entry of groq.value) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const model = entry as Record<string, unknown>;
      if (!isGroqChatModel(model)) continue;
      /* ID は groq/ 接頭辞付きで返す（TokenHarbor 側の ID と衝突させず、チャット時の振り分けに使う）。
         owned_by・context_window などの元の項目はそのまま残す。 */
      models.push({
        ...model,
        id: GROQ_MODEL_PREFIX + String(model.id),
        upstream_id: String(model.id),
        provider: "groq",
      });
    }
  }

  if (!models.length) {
    /* どちらからも取れなかったときだけエラー。TokenHarbor（主）のエラーを優先して返す。 */
    const failure = [token, groq].find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    const reason = failure ? failure.reason : null;
    if (reason instanceof UpstreamModelsError && reason.status !== 503) {
      const status = reason.status >= 500 ? 502 : reason.status;
      return errorJson(
        status,
        "上流 API がエラーを返しました。" + (reason.detail ? " " + reason.detail : ""),
        cors,
      );
    }
    return errorJson(502, "モデル一覧を取得できませんでした。", cors);
  }

  return json({ object: "list", data: models }, 200, cors);
}

async function handleChat(request: Request, env: Env, cors: Record<string, string>): Promise<Response> {
  const rate = await checkRate(env, clientIp(request), "chat", RATE_CHAT);
  if (rate.limited) return tooMany("リクエストが多すぎます。しばらく待ってください。", rate.retryAfter, cors);

  const body = await readJsonBody(request, MAX_API_BODY_BYTES);
  if (!isChatBody(body)) {
    return errorJson(400, "model と messages が必要です。", cors);
  }

  /* "groq/" で始まるモデルは Groq へ、それ以外は TokenHarbor（UPSTREAM_BASE）へ転送する。 */
  const isGroq = body.model.startsWith(GROQ_MODEL_PREFIX);
  const targetModel = isGroq ? body.model.slice(GROQ_MODEL_PREFIX.length) : body.model;
  if (!targetModel || (isGroq && !GROQ_MODEL_ID_PATTERN.test(targetModel))) {
    return errorJson(400, "モデル名が正しくありません。", cors);
  }

  const auth = isGroq
    ? groqAuthorization(request, env)
    : clientAuthorization(request) || (serverApiKey(env) ? "Bearer " + serverApiKey(env) : "");
  if (!auth) {
    return errorJson(503, isGroq ? "サーバーの Groq キーが未設定です。" : "サーバーの API キーが未設定です。", cors);
  }

  // 上流 URL は固定（入力から URL を受け付けない）
  const accept = request.headers.get("Accept") || "text/event-stream";
  const upstreamBaseUrl = isGroq ? GROQ_UPSTREAM_BASE : upstreamBase(env);
  const callUpstream = (payload: unknown) =>
    fetch(upstreamBaseUrl + "/chat/completions", {
      method: "POST",
      headers: {
        Authorization: auth,
        "Content-Type": "application/json",
        Accept: accept,
      },
      body: JSON.stringify(payload),
    });

  let payload: Record<string, unknown> = { ...(body as Record<string, unknown>), model: targetModel };
  if (isGroq) {
    /* chat_template_kwargs は TokenHarbor / NIM 向けの項目で、Groq は 400（property unsupported）を返す。 */
    delete payload.chat_template_kwargs;
  }

  let upstream = await callUpstream(payload);
  /* エラー本文は 1 度読むと消えるので、再試行のたびに覚えておき、最後の応答に添える */
  let failureDetail = "";

  /* パラメータが上流に合わないときの自動再試行（2026-12-15 に Groq で実測した 2 種類）。
     1) max_tokens がモデルの上限を超える: エラー文の上限値（または MAX_TOKEN_FALLBACKS）まで下げる。
        例: qwen/qwen3.8-27b は 16384、allam-2-7b は 4096 が上限。
     2) 未対応のパラメータ（reasoning_effort など）: その項目を外して 1 度だけやり直す。
     アプリは無制限時に 32768 を送るため、これが無いとモデル側の上限が低いモデルで本文が返らない。 */
  for (let retry = 0; !upstream.ok && retry < MAX_PARAM_RETRIES; retry += 1) {
    if (upstream.status !== 400 && upstream.status !== 422) break;
    const detail = await upstreamDetail(upstream);
    failureDetail = detail;

    const unsupported =
      /(?:property|parameter)\s+['"`]([A-Za-z0-9_]+)['"`]\s+is\s+(?:unsupported|not supported)/i.exec(detail) ||
      /(?:unsupported|unknown|unrecognized|unexpected)\s+(?:property|parameter)\s*[: ]\s*['"`]?([A-Za-z0-9_]+)/i.exec(detail);
    if (unsupported) {
      const key = unsupported[1];
      if (key !== "model" && key !== "messages" && key in payload) {
        delete payload[key];
        upstream = await callUpstream(payload);
        failureDetail = "";
        continue;
      }
    }

    const requested = Number(payload.max_tokens) || 0;
    if (requested > 0 && /max_tokens|max tokens|token/i.test(detail)) {
      const stated = /max_tokens`?[^0-9]{0,48}?(\d{2,7})/i.exec(detail);
      const statedLimit = stated ? Number(stated[1]) : 0;
      const next = statedLimit > 0 && statedLimit < requested
        ? statedLimit
        : MAX_TOKEN_FALLBACKS.find((v) => v < requested) || 0;
      if (next > 0) {
        payload = { ...payload, max_tokens: next };
        upstream = await callUpstream(payload);
        failureDetail = "";
        continue;
      }
    }

    break;
  }

  if (!upstream.ok) {
    const detail = failureDetail || (await upstreamDetail(upstream));
    /* Groq: 無料枠はモデルごとの TPM / 回数の上限が低く、しばらく待つと回復する。
       英語の生メッセージだけだと分かりにくいので日本語で案内する。 */
    if (isGroq && upstream.status === 429) {
      const wait = Number(upstream.headers.get("retry-after") || "0");
      const hint = Number.isFinite(wait) && wait > 0
        ? Math.ceil(wait) + " 秒ほど待つと回復します。"
        : "少し待ってからもう一度お試しください。";
      return errorJson(
        429,
        "Groq の利用上限（1 分あたりのリクエスト数・トークン量）に達しました。" + hint + (detail ? " " + detail : ""),
        Object.assign({ "Retry-After": String(Number.isFinite(wait) && wait > 0 ? Math.ceil(wait) : 20) }, cors),
      );
    }
    /* TokenHarbor: プラン／残高のないキーで有料モデルを呼ぶと 402 balance_zero が返る。
       英語の生メッセージだけだと何を直せばいいか分からないので、
       無料ルート（:free）があるモデルならその ID も添えて日本語で案内する。 */
    if (upstream.status === 402) {
      const free = /use model ["']?([A-Za-z0-9._:-]+:free)/i.exec(detail);
      const hint = free
        ? "無料版の「" + free[1] + "」なら使えます。"
        : "モデルを「:free」付きの無料モデルに変えるか、TokenHarbor で残高を追加してください。";
      return errorJson(
        402,
        "この標準 API キーのアカウントには有効なプラン・残高がありません（TokenHarbor）。" + hint,
        cors,
      );
    }
    const status = upstream.status >= 500 ? 502 : upstream.status;
    return errorJson(status, "上流 API がエラーを返しました。" + (detail ? " " + detail : ""), cors);
  }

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
async function handleSearch(
  request: Request,
  env: Env,
  url: URL,
  cors: Record<string, string>,
): Promise<Response> {
  const rate = await checkRate(env, clientIp(request), "search", RATE_SEARCH);
  if (rate.limited) return tooMany("検索が多すぎます。少し待ってから試してください。", rate.retryAfter, cors);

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
 * GET /weather?q=地名
 *
 * - Origin 完全一致（fetch 入口）、IP 単位 20/分
 * - 地名は 1〜80 文字（制御文字は落として 1 行に）
 * - 上流は weather.ts で固定（Open-Meteo。リクエストから URL を受け付けない）
 * - 返すのは地点・現在の天気・12 時間分・7 日分だけ（上流の生データは返さない）
 */
/**
 * v6.8: GET /read-url?url=... — ページを取得して本文テキストを返す。
 * SSRF 対策（スキーム・ポート・内部 IP・リダイレクト各ホップ・サイズ・時間）は readurl.ts 側。
 * レート制限は他の取得系と同じく RateBox（IP 単位・全拠点で共有）。
 */
async function handleReadUrl(
  request: Request,
  env: Env,
  url: URL,
  cors: Record<string, string>,
): Promise<Response> {
  const rate = await checkRate(env, clientIp(request), "readurl", RATE_READ_URL);
  if (rate.limited) return tooMany("ページの読み込みが多すぎます。少し待ってから試してください。", rate.retryAfter, cors);

  const target = (url.searchParams.get("url") || "").trim();
  if (!target) return errorJson(400, "url（読みたいページの URL）が必要です。", cors);

  try {
    const result = await readUrl(target);
    return json(
      {
        url: result.url,
        final_url: result.finalUrl,
        title: result.title,
        text: result.text,
        chars: result.chars,
        truncated: result.truncated,
        content_type: result.contentType,
        redirects: result.hops,
      },
      200,
      cors,
    );
  } catch (err) {
    if (err instanceof ReadUrlError) return errorJson(err.status, err.message, cors);
    // 内部の詳細（ホスト名・IP・スタック）は返さない
    return errorJson(502, "ページを読み込めませんでした。", cors);
  }
}

async function handleWeather(
  request: Request,
  env: Env,
  url: URL,
  cors: Record<string, string>,
): Promise<Response> {
  const rate = await checkRate(env, clientIp(request), "weather", RATE_WEATHER);
  if (rate.limited) return tooMany("天気の取得が多すぎます。少し待ってから試してください。", rate.retryAfter, cors);

  const query = (url.searchParams.get("q") || "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (query.length < MIN_PLACE_CHARS) {
    return errorJson(400, "地名を入力してください。", cors);
  }
  if (query.length > MAX_PLACE_CHARS) {
    return errorJson(400, `地名は ${MAX_PLACE_CHARS} 文字までです。`, cors);
  }

  const weather = await fetchWeather(query);
  if (!weather) {
    return errorJson(404, "その地名の天気が見つかりませんでした。", cors);
  }
  return json(
    {
      query,
      place: weather.place,
      current: weather.current,
      hourly: weather.hourly,
      daily: weather.daily,
    },
    200,
    cors,
  );
}

/**
 * GET /news?q=検索語
 *
 * - Origin 完全一致（fetch 入口）、IP 単位 15/分
 * - 検索語は空（＝トップニュース）か 120 文字まで
 * - 上流は news.ts で固定（Google News RSS → NHK → Yahoo）
 * - 返すのは見出し・https の URL・配信元・日時だけ
 */
async function handleNews(
  request: Request,
  env: Env,
  url: URL,
  cors: Record<string, string>,
): Promise<Response> {
  const rate = await checkRate(env, clientIp(request), "news", RATE_NEWS);
  if (rate.limited) return tooMany("ニュースの取得が多すぎます。少し待ってから試してください。", rate.retryAfter, cors);

  const query = (url.searchParams.get("q") || "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (query.length > MAX_NEWS_QUERY_CHARS) {
    return errorJson(400, `検索語は ${MAX_NEWS_QUERY_CHARS} 文字までです。`, cors);
  }

  const outcome = await fetchNews(query);
  return json(
    {
      query,
      source: outcome.source,
      count: outcome.items.length,
      matched: outcome.matched,
      items: outcome.items,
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
  const rate = await checkRate(env, clientIp(request), "feedback", RATE_FEEDBACK);
  if (rate.limited) return tooMany("送信が多すぎます。しばらく待ってからお試しください。", rate.retryAfter, cors);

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

/**
 * GET /feedback/list — 保存済みのフィードバックを新しい順に返す（管理者専用）。
 *
 * - 管理者トークン（環境変数 FEEDBACK_ADMIN_TOKEN）との Bearer 一致だけで許可する。
 *   トークンは固定長で比べるため、先に両方を SHA-256 にしてから XOR で比較する
 * - 不一致・未設定は 401（どちらも同じ応答で、設定の有無を外から探れない）
 * - `?limit=` で件数を指定できる（既定 200、上限は FeedbackBox と同じ 1000）
 */
async function handleFeedbackList(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "GET") return errorJson(405, "GET のみ利用できます。");

  const expected = env.FEEDBACK_ADMIN_TOKEN || "";
  const authHeader = request.headers.get("Authorization") || "";
  const given = (/^Bearer\s+(\S+)/i.exec(authHeader.trim()) || [])[1] || "";
  if (!expected || !given || !(await constantTimeEqual(given, expected))) {
    return errorJson(401, "認証が必要です。");
  }

  const rate = await checkRate(env, clientIp(request), "feedbacklist", RATE_FEEDBACK_LIST);
  if (rate.limited) return tooMany("読み出しが多すぎます。しばらく待ってください。", rate.retryAfter, {});

  const requested = Number(url.searchParams.get("limit") || "0");
  const limit = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), 1000) : 200;

  const stub = env.FEEDBACK_GLOBAL.get(env.FEEDBACK_GLOBAL.idFromName("global"));
  const res = await stub.fetch(
    new Request("https://feedback.internal/feedback/list?limit=" + encodeURIComponent(String(limit))),
  );
  const data = (await res.json().catch(() => null)) as
    | { ok?: boolean; count?: number; items?: unknown[] }
    | null;
  if (!res.ok || !data || !data.ok) {
    return errorJson(502, "フィードバックを読み出せませんでした。");
  }
  return json(
    {
      ok: true,
      count: typeof data.count === "number" ? data.count : 0,
      limit,
      items: Array.isArray(data.items) ? data.items : [],
    },
    200,
  );
}

/**
 * 長さに左右されない文字列比較。両方を SHA-256（32 バイト固定）にしてから
 * すべてのバイトを XOR で見るので、一致しない先頭位置による時間差が出ない。
 */
async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x[i] ^ y[i];
  return diff === 0;
}

/**
 * POST /pair/create — クライアントが作った idHash と暗号文を 5 分だけ預かる。
 *
 * - 受け取るのは { idHash, iv, ciphertext } だけ。コード文字列・暗号鍵・平文の設定は
 *   受け取らない（クライアント側で AES-GCM に暗号化済み）。平文らしき項目が来たら 400
 * - Origin 完全一致（fetch 入口）、IP 単位 10/分（RateBox）
 * - body 64KB・暗号文 44K 文字（base64）まで
 * - 返すのは期限だけ。コードはクライアントが知っているので返す必要がない
 */
async function handlePairCreate(request: Request, env: Env, cors: Record<string, string>): Promise<Response> {
  const rate = await checkRate(env, clientIp(request), "paircreate", RATE_PAIR_CREATE);
  if (rate.limited) return tooMany("発行が多すぎます。少し待ってからお試しください。", rate.retryAfter, cors);

  const raw = await readJsonBody(request, MAX_PAIR_BODY_BYTES);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return errorJson(400, "JSON オブジェクトが必要です。", cors);
  }
  const rec = raw as Record<string, unknown>;

  // ゼロ知識を崩さないため、平文の設定・メモリ・コードは受け付けない
  if ("settings" in rec || "memories" in rec || "code" in rec) {
    return errorJson(400, "設定は端末側で暗号化してから送ってください。", cors);
  }

  const idHash = typeof rec.idHash === "string" ? rec.idHash.trim().toLowerCase() : "";
  if (!PAIR_ID_HASH_PATTERN.test(idHash)) {
    return errorJson(400, "idHash（コードのハッシュ）が必要です。", cors);
  }

  const iv = typeof rec.iv === "string" ? rec.iv : "";
  const ciphertext = typeof rec.ciphertext === "string" ? rec.ciphertext : "";
  if (!iv || !ciphertext) {
    return errorJson(400, "iv と ciphertext が必要です。", cors);
  }
  if (iv.length > MAX_PAIR_IV_CHARS || ciphertext.length > MAX_PAIR_CIPHERTEXT_CHARS) {
    return errorJson(413, "引き継ぐ設定が大きすぎます。メモリを外して試してください。", cors);
  }
  if (!BASE64_PATTERN.test(iv) || !BASE64_PATTERN.test(ciphertext)) {
    return errorJson(400, "iv と ciphertext は base64 で送ってください。", cors);
  }

  const payload = JSON.stringify({ iv, ciphertext });
  if (new TextEncoder().encode(payload).byteLength > MAX_PAIR_PAYLOAD_BYTES) {
    return errorJson(413, "引き継ぐ設定が大きすぎます。メモリを外して試してください。", cors);
  }

  const stub = env.PAIR_BOX.get(env.PAIR_BOX.idFromName("global"));
  const saved = await stub.fetch(
    new Request("https://pair.internal/pair/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idHash, payload }),
    }),
  );
  const data = (await saved.json().catch(() => null)) as
    | { ok?: boolean; expiresAt?: number; expiresIn?: number }
    | null;
  if (!saved.ok || !data || !data.ok) {
    return errorJson(502, "ペアリングコードを発行できませんでした。", cors);
  }

  return json(
    {
      ok: true,
      expiresAt: Number(data.expiresAt) || 0,
      expiresIn: Number(data.expiresIn) || 300,
    },
    200,
    cors,
  );
}

/**
 * POST /pair/claim — idHash を 1 回だけ引き換え、預けられた暗号文を返す。
 *
 * - Origin 完全一致（fetch 入口）、IP 単位 15/分（RateBox）、同じ IP の 5 回失敗で 10 分ロック
 * - 返すのは { iv, ciphertext } だけ。復号はクライアントがコードから導出した鍵で行う
 * - 使った／期限切れの idHash は DO 側で即座に消える
 */
async function handlePairClaim(request: Request, env: Env, cors: Record<string, string>): Promise<Response> {
  const rate = await checkRate(env, clientIp(request), "pairclaim", RATE_PAIR_CLAIM);
  if (rate.limited) return tooMany("読み込みが多すぎます。少し待ってからお試しください。", rate.retryAfter, cors);

  const raw = await readJsonBody(request, 4 * 1024);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return errorJson(400, "JSON オブジェクトが必要です。", cors);
  }
  const rec = raw as Record<string, unknown>;
  const idHash = typeof rec.idHash === "string" ? rec.idHash.trim().toLowerCase() : "";
  if (!PAIR_ID_HASH_PATTERN.test(idHash)) {
    return errorJson(400, "コードは 8 文字です。入力をもう一度確認してください。", cors);
  }

  const ipHash = await sha256Hex(clientIp(request));
  const stub = env.PAIR_BOX.get(env.PAIR_BOX.idFromName("global"));
  const claimed = await stub.fetch(
    new Request("https://pair.internal/pair/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idHash, ip: ipHash.slice(0, 32) }),
    }),
  );

  const data = (await claimed.json().catch(() => null)) as
    | { ok?: boolean; payload?: string; reason?: string; retryAfter?: number; error?: string }
    | null;

  if (!claimed.ok || !data || !data.ok) {
    const reason = data && data.reason ? data.reason : "not_found";
    if (claimed.status === 429) {
      const retry = Math.max(1, Number(data && data.retryAfter) || 60);
      return json(
        {
          ok: false,
          reason: "locked",
          retryAfter: retry,
          error: "試行回数が多すぎます。" + Math.ceil(retry / 60) + " 分ほど待ってからもう一度お試しください。",
        },
        429,
        Object.assign({ "Retry-After": String(retry) }, cors),
      );
    }
    if (claimed.status === 410 || reason === "expired") {
      return json(
        { ok: false, reason: "expired", error: "コードの有効期限（5 分）が切れています。もう一度発行してください。" },
        410,
        cors,
      );
    }
    return json(
      { ok: false, reason: "not_found", error: "コードが見つかりません。期限切れか、すでに使われています。" },
      404,
      cors,
    );
  }

  let sealed: { iv?: unknown; ciphertext?: unknown } = {};
  try {
    sealed = JSON.parse(String(data.payload || "{}"));
  } catch {
    sealed = {};
  }
  const iv = typeof sealed.iv === "string" ? sealed.iv : "";
  const ciphertext = typeof sealed.ciphertext === "string" ? sealed.ciphertext : "";
  if (!iv || !ciphertext) {
    return errorJson(502, "預けられた設定を読み出せませんでした。", cors);
  }
  return json({ ok: true, iv, ciphertext, expiresAt: 0 }, 200, cors);
}

/** IP のハッシュ（ペアリングのロックで IP そのものを残さないため） */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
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
    const rate = isGame ? RATE_GAME_WRITE : RATE_ROOM_WRITE;
    const verdict = await checkRate(
      env,
      clientIp(request),
      isGame ? "gamewrite" : "roomwrite",
      rate,
    );
    if (verdict.limited) {
      return tooMany("送信が多すぎます。しばらく待ってください。", verdict.retryAfter, cors);
    }
    const declared = Number(request.headers.get("content-length") || "0");
    if (Number.isFinite(declared) && declared > bodyLimit) {
      return errorJson(413, "リクエストが大きすぎます。", cors);
    }
  } else {
    /* v6.7: 読み取り（ポーリング）にも枠を置く。以前は GET が無制限で、
       同じ回線から回し続ければ DO の読み出しをいくらでも増やせた。 */
    const readVerdict = await checkRate(env, clientIp(request), "roomread", RATE_ROOM_READ);
    if (readVerdict.limited) {
      return tooMany("読み出しが多すぎます。しばらく待ってください。", readVerdict.retryAfter, cors);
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
