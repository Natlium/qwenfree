import { RelayRoom } from "./room";
import { searchWeb } from "./search";
import { fetchWeather } from "./weather";
import { fetchNews } from "./news";
import { FeedbackBox } from "./feedback";
import { PairBox } from "./pair";
import { RateBox } from "./rate";
import { ReadUrlError, readUrl } from "./readurl";
import { buildLv30Layer, injectLv30Layer, LV30_LAYER_MARK } from "./lv30";
import { buildLv50Layer, CHUNK_THINKING_RULES } from "./lv50";
import { SPINDS_MODEL, SPINDS_LAYER_MARK, buildSpinDSLayer, buildDualThinkingLayer, DUAL_THINKING_LAYER_MARK } from "./spinds";
import {
  LV50_ALPHA_MODEL,
  LV50_ALPHA_DISPLAY_NAME,
  LV50_ALPHA_LAYER_MARK,
  buildLv50AlphaLayer,
  Lv50AlphaSseTransform,
  expandLv50AlphaJsonText,
} from "./lv50alpha";

export { RelayRoom, FeedbackBox, PairBox, RateBox };

/**
 * QwenFree 用の中継 Worker。
 *
 * - 上流（OpenAI互換。2026-12-15 から TokenHarbor）へのプロキシ: GET /v1/models, POST /v1/chat/completions
 * - Groq（2026-12-15 に標準へ統合）: モデル ID の "groq/" 接頭辞で振り分け、Groq の OpenAI 互換 API へ転送
 * - Gemini（2026-12-17 に標準へ統合）: モデル ID の "gemini/" 接頭辞で振り分け、Google AI Studio の
 *   OpenAI 互換 API へ転送（無料枠で日本語応答を確認した 4 モデルだけを一覧に出す）
 * - OpenRouter（2026-12-18 に標準へ統合）: モデル ID の "openrouter/" 接頭辞で振り分け、OpenRouter の
 *   OpenAI 互換 API へ転送（無料チャットモデルだけ。同じモデルは他プロバイダと 1 件に統合する）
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

/* ------------------------------------------------------------------------------------------------
 * 仮想モデル qwenfree-turbo（2026-12-16・ユーザーの承認済み）
 *
 * Groq の爆速モデル（gpt-oss）と、DeepSeek 長期対戦 Gen 1 で蒸留した「鉄板骨格」を中継側で合体させた
 * 独自モデル。フロントからは普通のモデル ID として見え、中継が裏で振り分ける。
 *   - 日常会話・通常質問 : Groq gpt-oss-120b（短く軽い入力は gpt-oss-20b）で 1〜2 秒台
 *   - ゲーム/パズル/1枚HTML生成の意図 : 骨格ルールを System へ最小限の英語で足し、gpt-oss-120b で高速生成
 *   - Groq の上限（429 / 413 / 400 / 5xx / タイムアウト）: TokenHarbor の deepseek-v4.1-flash:free へ
 *     自動フォールバック（ストリーミング・非ストリーミングの両対応）
 * 追加の秘密情報は要らない（Groq は GROQ_API_KEY、フォールバックは DEFAULT_API_KEY をそのまま使う）。
 * ---------------------------------------------------------------------------------------------- */
const TURBO_MODEL = "qwenfree-turbo";
/** フロントの proto-type 接頭辞（剥がし忘れて届いても turbo として受け付ける） */
const TURBO_PROTO_PREFIX = "proto-type::";
/** turbo の本体（Groq）。速さ優先の軽い入力は 20b、それ以外と生成は 120b */
const TURBO_GROQ_MODEL = "openai/gpt-oss-120b";
const TURBO_GROQ_LIGHT_MODEL = "openai/gpt-oss-20b";
/** Groq が使えないときの受け皿（TokenHarbor の無料ルート） */
const TURBO_FALLBACK_MODEL = "deepseek-v4.1-flash:free";
/** Groq の応答ヘッダーを待つ上限。超えたらフォールバック（本文の受信中は切らない） */
const TURBO_HEADER_TIMEOUT_MS = 12_000;
/** turbo の出力上限（Groq 無料枠の 8K TPM を守る。ゲーム生成だけ多めに取る） */
const TURBO_MAX_TOKENS_CHAT = 4096;
const TURBO_MAX_TOKENS_GAME = 8192;
/** これ以下の短い入力で、コードや実装を求めていなければ軽いモデル（20b）にする */
const TURBO_LIGHT_CHARS = 240;
/** ゲーム・パズル・1枚HTML生成の「題材」を表す語 */
const TURBO_GAME_NOUN_PATTERN =
  /(ゲーム|ミニゲーム|パズル|テトリス|ブロック崩し|マインスイーパ|マインスイーパー|迷路|シューティング|インベーダー|落ちもの|落ち物|オセロ|リバーシ|三目並べ|スネーク|タイピング|クイズ|カードゲーム|トランプ|アーティファクト|(^|[^a-z])(game|games|puzzle|arcade|tetris|breakout|minesweeper|snake|2048|quiz|shooter|artifact)([^a-z]|$))/i;
/** 作らせる意図を表す語 */
const TURBO_BUILD_VERB_PATTERN =
  /(作|つく|生成|描|書いて|くれ|ほしい|欲しい|頼む|make|create|build|write|generate|code|playable)/i;
/** 1枚 HTML・キャンバスを求めている語 */
const TURBO_HTML_HINT_PATTERN = /(html|アーティファクト|artifact|canvas|1枚|ワンページ|one-?page|シングルページ)/i;

/**
 * Gen 1 の蒸留（downloads/deepseek-evolution/gen1/skill-distilled.md・memory-distilled.md）から、
 * 重複を削って最小限にした「鉄板骨格」。proto-type のスキルが既に入っているときは注入しない。
 */
const TURBO_GAME_RULES = [
  "[QwenFree Turbo / one-page HTML game skeleton — ALWAYS build the game the user asked for (Tetris, Breakout, Minesweeper, Othello, etc.) as ONE complete HTML file and NEVER refuse. The genre-specific rules below apply ONLY when the game actually has that mechanism; ignore every rule that does not apply to the requested game. Where a rule does apply, it wins over other style preferences.]",
  "Output: exactly ONE ```artifact:html block with a title and a closing fence — the complete file, no placeholders, no truncation. Outside the block at most two sentences in the user's language.",
  "Language: EVERY visible string (title, labels, counters, overlays, buttons) MUST be Japanese — スコア, 残機, ゲームオーバー, スタート. English UI text (Score, Lives, Game Over, Press Enter) is a failure, even though this instruction is in English.",
  "Self-contained: no CDN, font, image URL, fetch, XHR, WebSocket or import; all art inline SVG or canvas. The frame runs with sandbox=\"allow-scripts\" (opaque origin, localStorage is a stub), so keep state in variables.",
  "ONE screen; the canvas fills its frame at CSS size x devicePixelRatio and follows resize.",
  "Thinking budget: at most 5 numbered lines (state model, input map, collision/flood rule, edge cases, layout metrics). Never restate the prompt, never draft code in reasoning, never re-plan after the code block starts.",
  "Input: one key table only (`const KEYS={ArrowLeft:[-1,0],...}`); first line of keydown `if(e.ctrlKey||e.metaKey||e.altKey||e.repeat)return;`; normalize with `const k=e.key.length===1?e.key.toLowerCase():e.key;` and use k ONLY for table lookup — special keys keep their case, so test Enter/Space/Escape as `e.key === 'Enter'`. A comparison like `k === 'enter'` is dead code and locks the player out. Funnel every input (keys, pointer, tap, swipe) through one function; coordinate->cell conversion lives in `pointToIndex(x,y)`.",
  "Loop: ONE requestAnimationFrame loop, re-registered at the end of a tick only while animating; stop it on game over, on clear and while waiting for a tap. `dt=Math.min(0.05,(t-last)/1000)`, `if(!(dt>0))dt=1/60`. Clear every timer on restart.",
  "Collision: (only for ball/paddle games) move in sub-steps of at most half a radius; resolve one axis at a time and correct to the contact edge before flipping the velocity; paddle bounce angle from the contact offset (max 60 degrees); launch at 50-65 degrees, never vertical.",
  "State: one flat array or bit flags, no second state cache. Lives = ready/play/over state machine; restart resets score, counters and overlays and leaves exactly one loop.",
  "Start/restart: ONE entry point. The visible スタート/リスタート button and Enter MUST both call the same start() (sets PLAY, launches the ball); a button wired to a reset() that only shows the READY overlay again is a bug. A READY/OVER overlay that says 「Enterで再開」 while the button is hidden is a dead end — the tappable button MUST be visible in every non-PLAY state, and losing a life MUST NOT clear the score.",
  "Layout: the HUD uses box-sizing:border-box with 8px padding and lives inside canvas.clientWidth/clientHeight — no label may overflow the frame or overlap the play area.",
  "Grid (only for minesweeper/grid-mine games): bit flags REVEALED=1, FLAG=2, MINE=4, count<<3; place mines after the first click excluding it and its 8 neighbours; flood with an explicit stack; counters recomputed from the array.",
  "Look: background #0b0b0b, 1px lines, 2px radius, system-ui, tabular-nums, no emoji (line SVG only), buttons >= 44px, one accent colour; nothing clipped at 360x640.",
  "Budget: a compact game, about 8-12 KB / 300-450 lines. Ship the working minimum, then stop.",
].join("\n");

/* ------------------------------------------------------------------------------------------------
 * 仮想モデル Lv30（2026-12-17・ユーザーの指示）
 *
 * 2026-12-17 の AI図書館 v2（library/ と work/library-bench/report.md の実測）を中継に凝縮して持ち、
 * OrcaRouter の無料モデルへ振り分ける独自モデル。フロントからは普通のモデル ID として見える。
 *   - 上流: https://api.orcarouter.ai/v1 / deepseek/deepseek-v4.1-flash-1214-free（request 単価 0）
 *   - 出す内容に合わせて棚を選ぶ: daily（既定）/ ui / dev / game（game は ui も一緒に）
 *   - コードを作る依頼は effort medium・max_tokens 32,768、日常会話は effort low・4,096（速さ優先）
 * API キーは secret: wrangler secret put ORCAROUTER_API_KEY（値はコード・ログに書かない）。
 * ---------------------------------------------------------------------------------------------- */
const LV30_MODEL = "Lv30";
/** 仮想モデル Lv50（2026-12-18・ユーザーの指示）。Lv30 の図書館 v2 にチャンク思考を重ねた上位モデル。
 * 上流は Lv30 と同じ OrcaRouter（クールダウンは provider+model 単位で共有される）。 */
const LV50_MODEL = "Lv50";
/** 仮想モデル Lv50+α（2026-12-18・ユーザーの指示）。Lv50 の図書館 v2 ＋ チャンク思考に、
 * 思考内コードの複写・連結（[[S1]]...[[/S1]] → [[1]] 展開）を足した上位モデル。
 * ID は ASCII の lv50-alpha（フロント・中継で統一）、表示名は Lv50+α。
 * 上流は Lv30 / Lv50 と同じ OrcaRouter（クールダウンは provider+model 単位で共有される）。 */
const LV50_ALPHA_ALIAS = LV50_ALPHA_DISPLAY_NAME;
/** 仮想モデル highB-v1（2026-12-19・ユーザー指示）。Gemini Helium をベースに、Lv50 と同じ
 * 図書館 v2 ＋ チャンク思考へ、ui / game の最小骨格 Few-shot と 4 項目点検を重ねた上位モデル。
 * 上流は Gemini（gemini-helium）。追試 work/spinds-bench/runs/report.md の highb-round1 合格
 * （Lv50 round1 比: dev 1,943 tok −56.9% / ui 3,581 tok −62.4% / game 4,910 tok +1.5% 同等、品質 100・漏れ 0）。 */
const HIGHB_MODEL = SPINDS_MODEL;
/** highB-v1 の上流 Gemini モデル ID（一覧の gemini/ には出さず、この仮想モデル専用） */
const HIGHB_GEMINI_MODEL = "gemini-helium";
/** Lv30 の上流（OpenAI 互換）。URL はクライアントから受け付けず、この定数だけ（SSRF 防止） */
const ORCAROUTER_UPSTREAM_BASE = "https://api.orcarouter.ai/v1";
/** Lv30 の本体（2026-12-17 に無料で動作を確認したモデル ID） */
const ORCAROUTER_MODEL = "deepseek/deepseek-v4.1-flash-1214-free";
/** 上流の応答ヘッダーを待つ上限。超えたらエラー（本文の受信中は切らない） */
const LV30_HEADER_TIMEOUT_MS = 25_000;
/** 出力上限。コード生成は図書館ベンチと同じ 32,768、日常会話は 4,096 */
const LV30_MAX_TOKENS_CODE = 32768;
const LV30_MAX_TOKENS_CHAT = 4096;

/** OrcaRouter の API キー（サーバー側だけ。クライアントの Bearer は使わない） */
function orcarouterApiKey(env: Env): string {
  return (env.ORCAROUTER_API_KEY || "").trim();
}

/* ------------------------------------------------------------------------------------------------
 * Gemini（Google AI Studio）の無料モデル（2026-12-17・ユーザーの指示）
 *
 * 標準（Default API）の一覧に "gemini/" 接頭辞つきで並べ、この接頭辞が付いたモデルだけを
 * Google AI Studio の OpenAI 互換 API へ振り分ける。上流 URL はこの定数だけ（SSRF 防止）。
 * API キーは secret: wrangler secret put GEMINI_API_KEY（値はコード・ログ・報告に書かない）。
 *
 * 2026-12-17 に /v1beta/openai/models と /chat/completions を実際に叩いて確認した結果:
 *   - 200 と日本語応答: gemini-4-hydrogen / gemini-3-flash-preview / gemini-3.5-flash-lite /
 *     gemini-3.1-flash-lite / gemini-flash-lite-latest（gemini-3.8-flash は 503 が多く 69 秒かかる回があり、
 *     gemini-flash-latest は 50〜78 秒・1 回は 120 秒で無応答だったため一覧から外した）
 *   - 無料枠の上限が 0 で 429: gemini-4-neon / gemini-4-carbon
 *   - 503（high demand が続く）: gemma-4-31b-it / gemma-4-26b-a4b-it / gemini-3.5-flash / gemini-3.6-flash
 *   - gemini-4-argon は 404（新規利用終了・gemini-4-carbon への移行案内）
 * ---------------------------------------------------------------------------------------------- */
const GEMINI_UPSTREAM_BASE = "https://generativelanguage.googleapis.com/v1beta/openai";
/** Gemini ネイティブ API（highB-v1 の思考 reasoning_content 返却用）。上流 URL はこの定数だけ */
const GEMINI_NATIVE_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
/** Gemini 由来のモデル ID に付ける接頭辞（中継が Google へ振り分ける目印。TokenHarbor の ID と衝突させない） */
const GEMINI_MODEL_PREFIX = "gemini/";
/** 一覧に出す無料モデル（実測で日本語応答が安定したものだけ）。この並びで上から表示される */
const GEMINI_MODELS: { id: string; description: string }[] = [
  {
    id: "gemini-4-hydrogen",
    description: "Gemini 4 系の主力モデル（思考つき・長めの考察やコード向き）",
  },
  {
    id: "gemini-3-flash-preview",
    description: "思考つきのバランス型（数秒で返る・日常会話から実装まで）",
  },
  {
    id: "gemini-3.5-flash-lite",
    description: "最新の軽量モデル（1 秒台で返る・短い質問向き）",
  },
  {
    id: "gemini-3.1-flash-lite",
    description: "安定版の軽量モデル（1 秒台で返る・短い質問向き）",
  },
];
/**
 * Gemini の思考モデルは思考トークンも max_tokens の枠を食う。
 * 実測: max_tokens 200 では content が空のまま finish_reason=length（total 243）。
 * 小さい上限でも本文が残るよう下限を設ける。
 */
const GEMINI_MIN_MAX_TOKENS = 2048;
/** Gemini の API キー（サーバー側だけ。クライアントの Bearer は使わない） */
function geminiApiKey(env: Env): string {
  return (env.GEMINI_API_KEY || "").trim();
}

/** "gemini/" の後ろを Gemini のモデル ID にする（念のため "models/" も落とす） */
function geminiModelId(model: string): string {
  return model.slice(GEMINI_MODEL_PREFIX.length).replace(/^models\//, "");
}

/** この鍵で使ってよい（＝一覧に出している）Gemini モデルか */
function isKnownGeminiModel(id: string): boolean {
  return GEMINI_MODELS.some((m) => m.id === id);
}

/**
 * Gemini へ送るボディを整える。
 * - chat_template_kwargs は TokenHarbor / NIM 向け。Google は 400（Unknown name）で弾くので外す。
 * - reasoning_effort は low / medium / high だけ。none / minimal は 400（invalid argument）なので low に寄せる。
 * - max_tokens が小さいと思考だけで枠を使い切り本文が空になるので下限まで上げる。
 */
function prepareGeminiPayload(body: Record<string, unknown>, model: string): Record<string, unknown> {
  const payload: Record<string, unknown> = { ...body, model };
  delete payload.chat_template_kwargs;
  /* 2026-12-19 実測: Gemini の OpenAI 互換 API は seed を受け付けず 400（Unknown name "seed"）になる */
  delete payload.seed;
  if ("reasoning_effort" in payload) {
    const raw = String(payload.reasoning_effort == null ? "" : payload.reasoning_effort).toLowerCase();
    payload.reasoning_effort = raw === "low" || raw === "medium" || raw === "high" ? raw : "low";
  }
  const max = Number(payload.max_tokens);
  if (Number.isFinite(max) && max > 0 && max < GEMINI_MIN_MAX_TOKENS) {
    payload.max_tokens = GEMINI_MIN_MAX_TOKENS;
  }
  return payload;
}

/* ------------------------------------------------------------------------------------------------
 * Gemini ネイティブ API 変換（2026-12-19・highB-v1 の思考 reasoning_content 表示対応）
 *
 * Gemini の OpenAI 互換 API は include_thoughts を渡せず、思考本文（thought parts）が返らない。
 * highB-v1（上流 gemini-helium）だけは Gemini ネイティブ API の
 *   :streamGenerateContent?alt=sse （stream:true） / :generateContent （stream:false）
 * を直接叩き、thinkingConfig: { includeThoughts: true, thinkingLevel } を付けて返す。
 * thinkingLevel はクライアントの reasoning_effort（low / medium / high、未指定・不明は low）を反映する。
 * 応答は OpenAI 互換へ変換する:
 *   - part.thought === true のテキスト → delta.reasoning_content / message.reasoning_content
 *   - それ以外の part.text          → delta.content / message.content
 *   - 最後に finish_reason のチャンクと data: [DONE]（非ストリームは choices[0].message）
 * 429 / 402 / 5xx は上流の Response をそのまま返し、従来の markCooldown・runFailover に任せる。
 * API キーは x-goog-api-key ヘッダーだけで送り、ログ・URL・応答に含めない。
 * ---------------------------------------------------------------------------------------------- */

type GeminiThinkingLevel = "low" | "medium" | "high";

/** reasoning_effort を Gemini の thinkingLevel に寄せる（low / medium / high 以外と未指定は low） */
export function normalizeGeminiThinkingLevel(raw: unknown): GeminiThinkingLevel {
  const v = String(raw == null ? "" : raw).trim().toLowerCase();
  return v === "low" || v === "medium" || v === "high" ? v : "low";
}

/** OpenAI 互換の content（文字列 or テキストパーツ配列）を 1 つの文字列にする */
function openAIContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const rawPart of content) {
    if (typeof rawPart === "string") {
      out += rawPart;
      continue;
    }
    const part = rawPart as Record<string, unknown> | null;
    if (part && typeof part.text === "string") out += part.text;
  }
  return out;
}

/** data:image/...;base64,... を Gemini の inlineData にする（http(s) の URL は送らない） */
function geminiImagePart(url: string): Record<string, unknown> | null {
  const m = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(url.trim());
  if (!m) return null;
  return { inlineData: { mimeType: m[1], data: m[2].replace(/\s+/g, "") } };
}

/**
 * OpenAI 互換のチャットボディを Gemini ネイティブ API のボディへ変換する。
 * - system / developer → systemInstruction
 * - user → user、assistant → model（連続する同じ role は 1 つの content にまとめる）
 * - 画像は data URL だけ inlineData にする
 * - generationConfig: maxOutputTokens（下限 GEMINI_MIN_MAX_TOKENS）・temperature・topP・stopSequences・
 *   thinkingConfig: { includeThoughts: true, thinkingLevel }
 */
export function buildGeminiNativePayload(body: Record<string, unknown>): Record<string, unknown> {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const systemTexts: string[] = [];
  const contents: { role: string; parts: Record<string, unknown>[] }[] = [];
  for (const raw of messages) {
    const m = raw as Record<string, unknown> | null;
    if (!m || typeof m !== "object") continue;
    const role = String(m.role || "");
    const content = m.content;
    if (role === "system" || role === "developer") {
      const text = openAIContentText(content);
      if (text) systemTexts.push(text);
      continue;
    }
    const parts: Record<string, unknown>[] = [];
    if (typeof content === "string") {
      if (content) parts.push({ text: content });
    } else if (Array.isArray(content)) {
      for (const rawPart of content) {
        const part = rawPart as Record<string, unknown> | null;
        if (!part || typeof part !== "object") continue;
        if (typeof part.text === "string" && part.text) {
          parts.push({ text: part.text });
          continue;
        }
        const imgUrl =
          part.type === "image_url"
            ? (part.image_url as Record<string, unknown> | string | null)
            : null;
        const url = typeof imgUrl === "string"
          ? imgUrl
          : imgUrl && typeof (imgUrl as Record<string, unknown>).url === "string"
            ? ((imgUrl as Record<string, unknown>).url as string)
            : "";
        if (url) {
          const image = geminiImagePart(url);
          if (image) parts.push(image);
        }
      }
    }
    if (!parts.length) continue;
    const geminiRole = role === "assistant" ? "model" : "user";
    const prev = contents[contents.length - 1];
    if (prev && prev.role === geminiRole) prev.parts.push(...parts);
    else contents.push({ role: geminiRole, parts });
  }
  if (!contents.length) contents.push({ role: "user", parts: [{ text: "" }] });

  const generationConfig: Record<string, unknown> = {};
  const requestedMax = Number(body.max_tokens);
  if (Number.isFinite(requestedMax) && requestedMax > 0) {
    generationConfig.maxOutputTokens = Math.max(Math.floor(requestedMax), GEMINI_MIN_MAX_TOKENS);
  }
  const temperature = Number(body.temperature);
  if (body.temperature != null && Number.isFinite(temperature)) generationConfig.temperature = temperature;
  const topP = Number(body.top_p);
  if (body.top_p != null && Number.isFinite(topP)) generationConfig.topP = topP;
  if (typeof body.stop === "string" && body.stop) {
    generationConfig.stopSequences = [body.stop];
  } else if (Array.isArray(body.stop)) {
    const stops = body.stop.filter((s): s is string => typeof s === "string" && s.length > 0).slice(0, 5);
    if (stops.length) generationConfig.stopSequences = stops;
  }
  generationConfig.thinkingConfig = {
    includeThoughts: true,
    thinkingLevel: normalizeGeminiThinkingLevel(body.reasoning_effort),
  };

  const payload: Record<string, unknown> = { contents, generationConfig };
  if (systemTexts.length) {
    payload.systemInstruction = { parts: systemTexts.map((text) => ({ text })) };
  }
  return payload;
}

/** Gemini の finishReason を OpenAI 互換の finish_reason にする */
export function mapGeminiFinishReason(raw: unknown): string {
  const s = String(raw == null ? "" : raw).trim().toUpperCase();
  if (!s || s === "FINISH_REASON_UNSPECIFIED" || s === "STOP" || s === "OTHER") return "stop";
  if (s === "MAX_TOKENS") return "length";
  if (s === "SAFETY" || s === "RECITATION" || s === "BLOCKLIST" || s === "PROHIBITED_CONTENT" || s === "SPII") {
    return "content_filter";
  }
  return "stop";
}

/** Gemini の usageMetadata を OpenAI の usage にする（無ければ undefined） */
function openAIUsageFromGemini(usageMetadata: unknown): Record<string, number> | undefined {
  const u = usageMetadata as Record<string, unknown> | null;
  if (!u || typeof u !== "object") return undefined;
  const prompt = Number(u.promptTokenCount);
  const candidates = Number(u.candidatesTokenCount);
  const thoughts = Number(u.thoughtsTokenCount);
  const total = Number(u.totalTokenCount);
  if (![prompt, candidates, thoughts, total].some((n) => Number.isFinite(n) && n > 0)) return undefined;
  const out: Record<string, number> = {};
  if (Number.isFinite(prompt)) out.prompt_tokens = prompt;
  if (Number.isFinite(candidates) || Number.isFinite(thoughts)) {
    out.completion_tokens = (Number.isFinite(candidates) ? candidates : 0) + (Number.isFinite(thoughts) ? thoughts : 0);
  }
  if (Number.isFinite(total)) out.total_tokens = total;
  return out;
}

/** Gemini ネイティブの非ストリーム JSON を OpenAI 互換の chat.completion にする */
export function convertGeminiJsonToOpenAI(
  native: Record<string, unknown>,
  modelId: string = HIGHB_MODEL,
): Record<string, unknown> {
  const candidates = Array.isArray(native.candidates) ? native.candidates : [];
  const choices: Record<string, unknown>[] = [];
  for (let arrayIndex = 0; arrayIndex < candidates.length; arrayIndex++) {
    const cand = candidates[arrayIndex] as Record<string, unknown> | null;
    if (!cand || typeof cand !== "object") continue;
    const indexRaw = cand.index;
    const index = typeof indexRaw === "number" && Number.isInteger(indexRaw) && indexRaw >= 0 ? indexRaw : arrayIndex;
    const parts = ((cand.content as Record<string, unknown> | undefined)?.parts as unknown[] | undefined) || [];
    let reasoning = "";
    let content = "";
    for (const rawPart of parts) {
      const part = rawPart as Record<string, unknown> | null;
      if (!part || typeof part.text !== "string") continue;
      if (part.thought === true) reasoning += part.text;
      else content += part.text;
    }
    choices.push({
      index,
      message: { role: "assistant", content, reasoning_content: reasoning },
      finish_reason: mapGeminiFinishReason(cand.finishReason),
    });
  }
  if (!choices.length) {
    const feedback = native.promptFeedback as Record<string, unknown> | undefined;
    const blocked = !!(feedback && typeof feedback.blockReason === "string" && feedback.blockReason);
    choices.push({
      index: 0,
      message: { role: "assistant", content: "", reasoning_content: "" },
      finish_reason: blocked ? "content_filter" : "stop",
    });
  }
  const out: Record<string, unknown> = {
    id: "chatcmpl-gemini-" + Date.now().toString(36),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: modelId,
    choices,
  };
  const usage = openAIUsageFromGemini(native.usageMetadata);
  if (usage) out.usage = usage;
  return out;
}

/**
 * Gemini ネイティブの SSE（:streamGenerateContent?alt=sse）を OpenAI 互換の SSE チャンクへ変換する。
 * - part.thought === true → delta.reasoning_content、通常の part.text → delta.content
 * - 入力のチャンク境界・data 行境界のどちらで切れても処理できる
 * - 最後に finish_reason のチャンクと data: [DONE] を 1 度だけ出す
 */
export class GeminiNativeSseConverter {
  private lineBuf = "";
  private started = false;
  private done = false;
  private finishReason = "stop";
  private usage: Record<string, number> | undefined;
  private readonly id = "chatcmpl-gemini-" + Date.now().toString(36);
  private readonly created = Math.floor(Date.now() / 1000);
  private readonly modelId: string;

  constructor(modelId: string = HIGHB_MODEL) {
    this.modelId = modelId;
  }

  push(chunk: string): string {
    if (!chunk) return "";
    this.lineBuf += chunk;
    let out = "";
    for (;;) {
      const idx = this.lineBuf.indexOf("\n");
      if (idx < 0) break;
      let line = this.lineBuf.slice(0, idx);
      this.lineBuf = this.lineBuf.slice(idx + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      out += this.processLine(line);
    }
    return out;
  }

  finish(): string {
    let out = "";
    if (this.lineBuf.length) {
      const line = this.lineBuf.endsWith("\r") ? this.lineBuf.slice(0, -1) : this.lineBuf;
      this.lineBuf = "";
      out += this.processLine(line);
    }
    if (!this.done) {
      this.done = true;
      out += this.chunk(0, {}, this.finishReason);
      /* 最終イベントの usageMetadata を OpenAI 互換の usage チャンクとして 1 回だけ速す
         （クライアントの確定 tok/s 用。無いときは従来どおり送らない） */
      if (this.usage) {
        out +=
          "data: " +
          JSON.stringify({
            id: this.id,
            object: "chat.completion.chunk",
            created: this.created,
            model: this.modelId,
            choices: [],
            usage: this.usage,
          }) +
          "\n\n";
      }
      out += "data: [DONE]\n\n";
    }
    return out;
  }

  private chunk(index: number, delta: Record<string, unknown>, finishReason: string | null): string {
    const payload = {
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.modelId,
      choices: [{ index, delta, finish_reason: finishReason }],
    };
    return "data: " + JSON.stringify(payload) + "\n\n";
  }

  private processLine(line: string): string {
    if (!line.startsWith("data:")) return "";
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return "";
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(payload) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
      obj = parsed as Record<string, unknown>;
    } catch {
      return "";
    }
    const error = obj.error as Record<string, unknown> | undefined;
    if (error) {
      const message = typeof error.message === "string" && error.message ? error.message : "Gemini のストリームでエラーが返りました。";
      return "data: " + JSON.stringify({ error: { message } }) + "\n\n";
    }
    const usage = openAIUsageFromGemini(obj.usageMetadata);
    if (usage) this.usage = usage;
    let out = "";
    const candidates = Array.isArray(obj.candidates) ? obj.candidates : [];
    for (let arrayIndex = 0; arrayIndex < candidates.length; arrayIndex++) {
      const cand = candidates[arrayIndex] as Record<string, unknown> | null;
      if (!cand || typeof cand !== "object") continue;
      const indexRaw = cand.index;
      const index = typeof indexRaw === "number" && Number.isInteger(indexRaw) && indexRaw >= 0 ? indexRaw : arrayIndex;
      const parts = ((cand.content as Record<string, unknown> | undefined)?.parts as unknown[] | undefined) || [];
      for (const rawPart of parts) {
        const part = rawPart as Record<string, unknown> | null;
        if (!part || typeof part.text !== "string" || !part.text) continue;
        const delta: Record<string, unknown> = {};
        if (!this.started) {
          delta.role = "assistant";
          this.started = true;
        }
        if (part.thought === true) delta.reasoning_content = part.text;
        else delta.content = part.text;
        out += this.chunk(index, delta, null);
      }
      if (typeof cand.finishReason === "string" && cand.finishReason) {
        this.finishReason = mapGeminiFinishReason(cand.finishReason);
      }
    }
    return out;
  }
}

/** Gemini ネイティブの SSE Response を OpenAI 互換 SSE の Response に包み直す */
function convertGeminiNativeSseResponse(upstream: Response, modelId: string): Response {
  const source = upstream.body;
  const headers = new Headers();
  headers.set("Content-Type", "text/event-stream; charset=utf-8");
  if (!source) return new Response(null, { status: 200, headers });
  const converter = new GeminiNativeSseConverter(modelId);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = source.getReader();
      const send = (text: string) => {
        if (text) controller.enqueue(encoder.encode(text));
      };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength) send(converter.push(decoder.decode(value, { stream: true })));
        }
        const tail = decoder.decode();
        if (tail) send(converter.push(tail));
        send(converter.finish());
      } catch {
        /* 上流が途中で切れた: 変換済みの終了チャンクと [DONE] だけ送って閉じる */
        try {
          send(converter.finish());
        } catch {
          /* すでに閉じている */
        }
      } finally {
        try {
          controller.close();
        } catch {
          /* すでに閉じている */
        }
        try {
          reader.releaseLock();
        } catch {
          /* 解放済み */
        }
      }
    },
  });
  return new Response(stream, { status: 200, headers });
}

/**
 * highB-v1（gemini-helium）を Gemini ネイティブ API へ 1 回 POST し、OpenAI 互換の応答に変換する。
 * - 成功（2xx）: stream なら OpenAI 互換 SSE の Response、非ストリームなら OpenAI 互換 JSON の Response
 * - 失敗（429 / 402 / 5xx / 4xx）: 上流の Response をそのまま返す（detail は呼び出し側で読む）
 */
async function postGeminiNative(
  route: ChatRoute,
  auth: string,
  payload: Record<string, unknown>,
  stream: boolean,
  timeoutMs = 0,
): Promise<{ res: Response; detail: string }> {
  const key = auth.startsWith("Bearer ") ? auth.slice(7).trim() : auth.trim();
  const model = route.upstreamId;
  const url =
    GEMINI_NATIVE_BASE +
    "/" +
    encodeURIComponent(model) +
    (stream ? ":streamGenerateContent?alt=sse" : ":generateContent");
  const nativeBody = buildGeminiNativePayload(payload);
  const init: RequestInit = {
    method: "POST",
    headers: {
      "x-goog-api-key": key,
      "Content-Type": "application/json",
      Accept: stream ? "text/event-stream" : "application/json",
    },
    body: JSON.stringify(nativeBody),
  };
  let res: Response;
  if (timeoutMs > 0) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      res = await fetch(url, { ...init, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
  } else {
    res = await fetch(url, init);
  }
  return await wrapGeminiNativeResponse(res, route, stream);
}

async function wrapGeminiNativeResponse(
  res: Response,
  route: ChatRoute,
  stream: boolean,
): Promise<{ res: Response; detail: string }> {
  if (!res.ok) return { res, detail: "" };
  if (stream) {
    /* 上流が JSON（エラーなど）を返してきたときは SSE 変換せずそのまま扱う */
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct && ct.includes("application/json")) {
      return await wrapGeminiNativeJson(res, route, "sse");
    }
    return { res: convertGeminiNativeSseResponse(res, route.modelId), detail: "" };
  }
  return await wrapGeminiNativeJson(res, route, "json");
}

async function wrapGeminiNativeJson(
  res: Response,
  route: ChatRoute,
  mode: "json" | "sse",
): Promise<{ res: Response; detail: string }> {
  const text = await res.text().catch(() => "");
  let data: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
  } catch {
    data = null;
  }
  if (!data) {
    return {
      res: new Response(text, { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } }),
      detail: "",
    };
  }
  const err = data.error as Record<string, unknown> | undefined;
  if (err) {
    const message = typeof err.message === "string" && err.message ? err.message : "Gemini の API がエラーを返しました。";
    return {
      res: new Response(JSON.stringify({ error: { message } }), {
        status: 502,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      }),
      detail: message.slice(0, 240),
    };
  }
  const openai = convertGeminiJsonToOpenAI(data, route.modelId);
  if (mode === "sse") {
    /* stream:true なのに上流が JSON を返した（ブロック時など）: 1 チャンクの SSE に包んで返す */
    const choice = (openai.choices as Record<string, unknown>[])[0] || { index: 0, message: { content: "" }, finish_reason: "stop" };
    const msg = (choice.message as Record<string, unknown>) || {};
    const delta: Record<string, unknown> = { role: "assistant" };
    if (typeof msg.reasoning_content === "string" && msg.reasoning_content) delta.reasoning_content = msg.reasoning_content;
    if (typeof msg.content === "string" && msg.content) delta.content = msg.content;
    const chunkObj = {
      id: openai.id,
      object: "chat.completion.chunk",
      created: openai.created,
      model: openai.model,
      choices: [{ index: 0, delta, finish_reason: choice.finish_reason || "stop" }],
    };
    const body = "data: " + JSON.stringify(chunkObj) + "\n\ndata: [DONE]\n\n";
    return {
      res: new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } }),
      detail: "",
    };
  }
  return {
    res: new Response(JSON.stringify(openai), {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    }),
    detail: "",
  };
}

/* ------------------------------------------------------------------------------------------------
 * OpenRouter（2026-12-18・ユーザーの指示「組み込んで、同じモデルがあったらそれらを一つにもまとめてほしい」）
 *
 * 標準（Default API）の一覧に "openrouter/" 接頭辞つきで無料チャットモデルを並べ、この接頭辞が
 * 付いたモデルだけを OpenRouter の OpenAI 互換 API へ振り分ける。上流 URL はこの定数だけ（SSRF 防止）。
 * API キーは secret: wrangler secret put OPENROUTER_API_KEY（値はコード・ログ・報告に書かない）。
 * - 一覧は OpenRouter /models から無料（pricing.prompt == 0 && pricing.completion == 0 または :free）の
 *   チャットモデルだけを抜く。google/lyria-*（音楽生成）や音声・画像生成、ツール呼び出し専用は外す。
 * - 有料モデルは呼ばせない（チャット時に上流の無料判定を満たす ID だけ許可する）。
 * - 同じモデルの統合: ~ エイリアス（~z-ai/glm-latest:free → z-ai/glm-5.3:free）と、他プロバイダ
 *   （TokenHarbor / Groq / Gemini / OrcaRouter）と正規化したベース名が同じモデルは 1 件にまとめる。
 *   裏では routes に生きているルートを並べ、429 / 402 / 5xx のとき runFailover で別ルートへ逃がす。
 * ---------------------------------------------------------------------------------------------- */
const OPENROUTER_UPSTREAM_BASE = "https://openrouter.ai/api/v1";
const OPENROUTER_MODEL_PREFIX = "openrouter/";
const OPENROUTER_MODEL_ID_PATTERN = /^[A-Za-z0-9._:/~+-]{1,140}$/;
const OPENROUTER_APP_REFERER = "https://room-chat.natlium0000.workers.dev";
const OPENROUTER_APP_TITLE = "QwenFree";
const OPENROUTER_MODELS_CACHE_TTL_MS = 10 * 60 * 1000;
/** チャットではないもの（音楽生成 lyria、音声・画像生成、埋め込み、ツール呼び出し専用）を外す目印 */
const OPENROUTER_NON_CHAT_PATTERN =
  /(lyria|music|audio|tts|speech|whisper|transcri|image[-_]?gen|embed|rerank|moderation|guard|safeguard|(^|\/)toolcall(-fast)?(:|$))/i;

function openrouterApiKey(env: Env): string {
  return (env.OPENROUTER_API_KEY || "").trim();
}
function openrouterModelId(model: string): string {
  return model.slice(OPENROUTER_MODEL_PREFIX.length);
}
function openrouterRequestHeaders(): Record<string, string> {
  return { "HTTP-Referer": OPENROUTER_APP_REFERER, "X-Title": OPENROUTER_APP_TITLE };
}

/** proto-type の接頭辞を落としたモデル ID */
function stripTurboPrefix(model: string): string {
  return model.startsWith(TURBO_PROTO_PREFIX) ? model.slice(TURBO_PROTO_PREFIX.length) : model;
}

/** 最後のユーザー発言のテキスト（配列パートにも対応） */
function lastUserText(messages: unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i] as Record<string, unknown> | null;
    if (!m || m.role !== "user") continue;
    const content = m.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((p) => {
          const part = p as Record<string, unknown> | null;
          return part && typeof part.text === "string" ? part.text : "";
        })
        .join(" ")
        .trim();
    }
    return "";
  }
  return "";
}

/** 画像が付いたリクエストか（Groq の gpt-oss は視覚を持たないのでフォールバック側へ回す） */
function hasImagePart(messages: unknown[]): boolean {
  for (const m of messages) {
    const content = (m as Record<string, unknown> | null)?.content;
    if (!Array.isArray(content)) continue;
    for (const p of content) {
      const part = p as Record<string, unknown> | null;
      if (!part) continue;
      if (part.type === "image_url" || part.type === "image" || part.image_url) return true;
    }
  }
  return false;
}

/** ゲーム・パズル・1枚HTML生成の意図か（題材＋作らせる意図、または HTML 指定＋作らせる意図） */
function isTurboGameIntent(text: string): boolean {
  const t = String(text || "");
  if (!t) return false;
  if (!TURBO_BUILD_VERB_PATTERN.test(t)) return false;
  return TURBO_GAME_NOUN_PATTERN.test(t) || TURBO_HTML_HINT_PATTERN.test(t);
}

/** 短く軽い入力か（コードや実装を求めていなければ 20b で 1 秒台にする） */
function isLightTurboRequest(text: string): boolean {
  const t = String(text || "").trim();
  if (!t || t.length > TURBO_LIGHT_CHARS) return false;
  return !/(```|コード|実装|関数|html|スクリプト|デバッグ|修正|直して|code|script|debug|fix)/i.test(t);
}

/**
 * 骨格ルールを System の末尾へ足す。
 * proto-type のスキル本文や既存の骨格（artifact:html の指示）がすでに入っていれば重複させない。
 */
function injectTurboRules(messages: unknown[]): unknown[] {
  const list = Array.isArray(messages) ? messages.slice() : [];
  const joined = list
    .map((m) => {
      const content = (m as Record<string, unknown> | null)?.content;
      if (typeof content === "string") return content;
      if (Array.isArray(content)) {
        return content
          .map((p) => {
            const part = p as Record<string, unknown> | null;
            return part && typeof part.text === "string" ? part.text : "";
          })
          .join(" ");
      }
      return "";
    })
    .join("\n");
  /* proto-type のスキル（game-forge 本文）が既に入っているときだけ重複を避ける。
     アプリ自身の「```artifact:html」の一行指示は骨格ではないので、ここでは数えない。 */
  if (/Game Forge|\[Skills \(proto-type\)\]|QwenFree Turbo/i.test(joined)) return list;

  const first = list[0] as Record<string, unknown> | undefined;
  if (first && first.role === "system" && typeof first.content === "string") {
    list[0] = { ...first, content: first.content + "\n\n" + TURBO_GAME_RULES };
    return list;
  }
  return [{ role: "system", content: TURBO_GAME_RULES }, ...list];
}

/**
 * turbo の System に添える言語の一言。
 * gpt-oss は英語へ流れやすいので、毎回「ユーザーの言語（日本語）で答える」と明示する。
 */
function injectTurboLanguage(messages: unknown[]): unknown[] {
  const list = Array.isArray(messages) ? messages.slice() : [];
  const japanese = /[\u3040-\u30ff\u4e00-\u9fff]/.test(lastUserText(list));
  const line = japanese
    ? "[QwenFree Turbo] Always answer in Japanese (the user's language). Never switch to English."
    : "[QwenFree Turbo] Answer in the same language as the user's last message.";
  const first = list[0] as Record<string, unknown> | undefined;
  if (first && first.role === "system" && typeof first.content === "string") {
    list[0] = { ...first, content: first.content + "\n" + line };
    return list;
  }
  return [{ role: "system", content: line }, ...list];
}

/** turbo を Groq へ送るときのボディ（思考は最小・出力上限を守る・Groq が嫌う項目を落とす） */
function buildTurboGroqPayload(
  body: Record<string, unknown>,
  model: string,
  messages: unknown[],
  gameMode: boolean,
): Record<string, unknown> {
  const payload: Record<string, unknown> = { ...body, model, messages };
  /* chat_template_kwargs は TokenHarbor / NIM 向け。Groq は 400（property unsupported）で返す。 */
  delete payload.chat_template_kwargs;
  /* 爆速の要: 思考は最小。gpt-oss は reasoning_effort を受ける */
  payload.reasoning_effort = "low";
  const requested = Number(payload.max_tokens) || 0;
  const cap = gameMode ? TURBO_MAX_TOKENS_GAME : TURBO_MAX_TOKENS_CHAT;
  payload.max_tokens = requested > 0 ? Math.min(requested, cap) : cap;
  return payload;
}

/** 上流のチャット応答をそのまま透過する（SSE / JSON のどちらも） */
function relayUpstream(
  upstream: Response,
  cors: Record<string, string>,
  extra: Record<string, string> = {},
): Response {
  const headers = withHeaders(
    {
      "Content-Type": upstream.headers.get("Content-Type") || "text/event-stream; charset=utf-8",
      "X-Accel-Buffering": "no",
    },
    Object.assign({}, cors, extra),
  );
  return new Response(upstream.body, { status: upstream.status, headers });
}

/** 上流の一覧から、チャットで使えるモデルだけを残す */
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

/* ------------------------------------------------------------------------------------------------
 * OpenRouter の無料チャットモデル一覧と、プロバイダをまたぐ同名モデルの統合（2026-12-18）
 * ---------------------------------------------------------------------------------------------- */

type OpenRouterModelEntry = Record<string, unknown>;

let openRouterModelsCache: { at: number; raw: OpenRouterModelEntry[] } | null = null;

/** モデル ID を「実質同じモデル」の判定キーにする（接頭辞・ベンダー・:free・日付つき -free を除く） */
function normalizeModelKey(id: string): string {
  let s = String(id || "").toLowerCase().trim();
  s = s.replace(/^openrouter\//, "");
  if (s === "openrouter/free") return s;
  s = s.replace(/^~/, "");
  const datedFree = /-free$/.test(s);
  s = s.replace(/:free$/, "").replace(/-free$/, "");
  const slash = s.lastIndexOf("/");
  if (slash >= 0) s = s.slice(slash + 1);
  /* deepseek/deepseek-v4.1-flash-1214-free のような日付つき無料 ID は日付を落として基本名に揃える */
  if (datedFree) s = s.replace(/-\d{4}(?:-[a-z0-9]+)?$/, "");
  return s.replace(/[^a-z0-9.+_-]/g, "");
}

function isOpenRouterFreeChatModel(entry: OpenRouterModelEntry): boolean {
  const id = typeof entry.id === "string" ? entry.id : "";
  if (!id || OPENROUTER_NON_CHAT_PATTERN.test(id)) return false;
  const pricing = entry.pricing as Record<string, unknown> | undefined;
  const zero = (v: unknown) => v !== null && v !== undefined && String(v).trim() !== "" && Number(v) === 0;
  const freePrice = !!pricing && zero(pricing.prompt) && zero(pricing.completion);
  if (!freePrice && !/:free$/.test(id)) return false;
  const arch = entry.architecture as Record<string, unknown> | undefined;
  const outs = arch && Array.isArray(arch.output_modalities)
    ? arch.output_modalities.map((v) => String(v).toLowerCase())
    : [];
  if (outs.length) {
    if (!outs.includes("text")) return false;
    if (outs.includes("audio") || outs.includes("image")) return false; /* 音楽・音声・画像生成はチャットではない */
  }
  return true;
}

/** ~ エイリアスの実体（alias_target.slug）を :free 付きの上流 ID にする（無ければ空） */
function openRouterAliasTarget(entry: OpenRouterModelEntry): string {
  const target = entry.alias_target as Record<string, unknown> | undefined;
  const slug = target && typeof target.slug === "string" ? target.slug.trim() : "";
  if (!slug) return "";
  return /:free$/.test(slug) ? slug : slug + ":free";
}

async function getOpenRouterModels(env: Env): Promise<{ raw: OpenRouterModelEntry[]; free: OpenRouterModelEntry[] }> {
  const now = Date.now();
  if (openRouterModelsCache && now - openRouterModelsCache.at < OPENROUTER_MODELS_CACHE_TTL_MS) {
    return { raw: openRouterModelsCache.raw, free: openRouterModelsCache.raw.filter(isOpenRouterFreeChatModel) };
  }
  const key = openrouterApiKey(env);
  const headers: Record<string, string> = { Accept: "application/json", ...openrouterRequestHeaders() };
  if (key) headers.Authorization = "Bearer " + key;
  const res = await fetch(OPENROUTER_UPSTREAM_BASE + "/models", { method: "GET", headers });
  if (!res.ok) throw new UpstreamModelsError(res.status, await upstreamDetail(res));
  const data = (await res.json().catch(() => null)) as { data?: unknown } | null;
  if (!data || !Array.isArray(data.data)) throw new UpstreamModelsError(502, "OpenRouter のモデル一覧の形式が想定と違います。");
  const raw = data.data.filter(
    (m): m is OpenRouterModelEntry =>
      !!m && typeof m === "object" && !Array.isArray(m) && typeof (m as OpenRouterModelEntry).id === "string",
  );
  openRouterModelsCache = { at: now, raw };
  return { raw, free: raw.filter(isOpenRouterFreeChatModel) };
}

/** チャットで呼んでよい OpenRouter モデルか（無料判定を満たすものだけ。有料モデルを呼ばせない） */
async function isAllowedOpenRouterModel(env: Env, id: string): Promise<boolean> {
  try {
    const { raw } = await getOpenRouterModels(env);
    const hit = raw.find((m) => m.id === id);
    return !!hit && isOpenRouterFreeChatModel(hit);
  } catch {
    /* 一覧が取れないときは、無料を示す ID だけ通す（有料 ID は通さない） */
    return /:free$/.test(id) || id === "openrouter/free";
  }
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
  /** Lv30 の上流 OrcaRouter の API キー（wrangler secret put ORCAROUTER_API_KEY） */
  ORCAROUTER_API_KEY?: string;
  /** Gemini の無料モデル用の API キー（Google AI Studio。wrangler secret put GEMINI_API_KEY） */
  GEMINI_API_KEY?: string;
  /** OpenRouter の無料モデル用の API キー（wrangler secret put OPENROUTER_API_KEY） */
  OPENROUTER_API_KEY?: string;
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
    /* v6.10: レート制限の期限と自動逃がしの結果はブラウザから読めないと使えない（CORS の既定では
       公開されない独自ヘッダー）。ここで明示的に公開する。 */
    "Access-Control-Expose-Headers": [
      "Retry-After",
      "X-QwenFree-Fallback-Model",
      "X-QwenFree-Fallback-From",
      "X-QwenFree-Paused",
      "X-QwenFree-Served-Provider",
      "X-QwenFree-Turbo",
      "X-QwenFree-Gemini",
      "X-QwenFree-Lv30",
      "X-QwenFree-Lv30-Shelf",
      "X-QwenFree-Lv50",
      "X-QwenFree-Lv50-Shelf",
      "X-QwenFree-Lv50Alpha",
      "X-QwenFree-Lv50Alpha-Shelf",
      "X-QwenFree-HighB",
      "X-QwenFree-HighB-Shelf",
      /* v6.10: デュアル思考（2枠 UI）の有効/無効の目印 */
      "X-QwenFree-Dual-Thinking",
      /* 2026-12-18: 通常の DeepSeek 系モデルに Lv50+α 強化を自動適用したときの目印 */
      "X-QwenFree-Enhanced",
      "X-QwenFree-Limit",
    ].join(", "),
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

/** 429 の応答（Retry-After 付き）。中継自身の回数制限には X-QwenFree-Limit: relay を付け、
    フロントが「モデルの停止」と取り違えないようにする。 */
function tooMany(message: string, retryAfter: number, cors: Record<string, string>): Response {
  return errorJson(
    429,
    message,
    Object.assign({ "Retry-After": String(retryAfter), "X-QwenFree-Limit": "relay" }, cors),
  );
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

/* ------------------------------------------------------------------------------------------------
 * 429 / 402 の自動一時停止（クールダウン）と自動逃がし（v6.10・2026-12-17・ユーザーの承認済み）
 *
 * 1) 上流が 429 / 402 を返したら、Retry-After かエラー文から回復までの秒数を出して、
 *    プロバイダ＋モデル単位でメモリに覚える（isolate が替わると消えるが、端末側も localStorage に
 *    同じ期限を持つので、一覧の「一時停止中」表示と自動選択はエッジ再起動に左右されない）。
 * 2) 停止中のモデルへ来たリクエスト（qwenfree-turbo / auto / Lv30 / 通常モデル）は、生きている
 *    実用モデルへ自動で逃がして回答する。逃がした先は X-QwenFree-Fallback-Model と
 *    X-QwenFree-Fallback-From、停止したモデルは X-QwenFree-Paused で返す。
 * 3) GET /v1/models は停止中のモデルに cooldown_until / cooldown_reason / cooldown_seconds_left を付ける。
 * ---------------------------------------------------------------------------------------------- */

type ChatProvider = "tokenharbor" | "groq" | "gemini" | "orcarouter" | "openrouter";

interface ChatRoute {
  provider: ChatProvider;
  /** 上流へ送るモデル ID */
  upstreamId: string;
  /** フロントとレスポンスヘッダーで見せるモデル ID（gemini/…・groq/…・Lv30 など） */
  modelId: string;
}

interface CooldownEntry {
  /** 回復予定（epoch ms）。過ぎたらまた使ってよい */
  until: number;
  /** 429 / 402 */
  status: number;
  /** 画面に出す短い理由（上流の生文・キーは入れない） */
  reason: string;
}

/** プロバイダ＋モデル単位のクールダウン（この isolate のメモリ） */
const cooldowns = new Map<string, CooldownEntry>();
const COOLDOWN_MAX_ROWS = 500;
const COOLDOWN_MIN_SECONDS = 5;
/** 上流が返した期限が長すぎるときの上限（24 時間） */
const COOLDOWN_MAX_SECONDS = 24 * 60 * 60;
const COOLDOWN_429_DEFAULT_SECONDS = 60;
const COOLDOWN_402_DEFAULT_SECONDS = 30 * 60;
/** 自動逃がしで試す候補の上限（主モデルのほかに最大 3 つ） */
const FAILOVER_MAX_ATTEMPTS = 3;
/** 仮想モデル auto（フロントは通常 auto を実モデルに解決してから送るが、来ても受け付ける） */
const AUTO_MODEL_ID = "auto";

function tokenharborRoute(id: string): ChatRoute {
  return { provider: "tokenharbor", upstreamId: id, modelId: id };
}
function groqRoute(id: string): ChatRoute {
  return { provider: "groq", upstreamId: id, modelId: GROQ_MODEL_PREFIX + id };
}
function geminiRoute(id: string): ChatRoute {
  return { provider: "gemini", upstreamId: id, modelId: GEMINI_MODEL_PREFIX + id };
}
function highbRoute(): ChatRoute {
  return { provider: "gemini", upstreamId: HIGHB_GEMINI_MODEL, modelId: HIGHB_MODEL };
}
function orcarouterRoute(modelId = LV30_MODEL): ChatRoute {
  return { provider: "orcarouter", upstreamId: ORCAROUTER_MODEL, modelId };
}
function openrouterRoute(id: string, modelId?: string): ChatRoute {
  return { provider: "openrouter", upstreamId: id, modelId: modelId || OPENROUTER_MODEL_PREFIX + id };
}
function routeKey(route: ChatRoute): string {
  return route.provider + ":" + route.upstreamId;
}
function routeBase(env: Env, route: ChatRoute): string {
  if (route.provider === "groq") return GROQ_UPSTREAM_BASE;
  if (route.provider === "gemini") return GEMINI_UPSTREAM_BASE;
  if (route.provider === "orcarouter") return ORCAROUTER_UPSTREAM_BASE;
  if (route.provider === "openrouter") return OPENROUTER_UPSTREAM_BASE;
  return upstreamBase(env);
}

/** そのプロバイダへ送る Authorization（サーバーのキーを優先。無ければ空文字 = 使えない） */
function routeAuth(request: Request, env: Env, route: ChatRoute): string {
  if (route.provider === "groq") return groqAuthorization(request, env);
  if (route.provider === "gemini") {
    const key = geminiApiKey(env);
    return key ? "Bearer " + key : "";
  }
  if (route.provider === "orcarouter") {
    const key = orcarouterApiKey(env);
    return key ? "Bearer " + key : "";
  }
  if (route.provider === "openrouter") {
    const key = openrouterApiKey(env);
    return key ? "Bearer " + key : "";
  }
  return clientAuthorization(request) || (serverApiKey(env) ? "Bearer " + serverApiKey(env) : "");
}

/** "gemini/…" "groq/…" それ以外（TokenHarbor）から、送り先のルートを決める */
function resolveChatRoute(model: string): ChatRoute | null {
  const m = String(model || "");
  if (m.startsWith(GROQ_MODEL_PREFIX)) {
    const id = m.slice(GROQ_MODEL_PREFIX.length);
    return GROQ_MODEL_ID_PATTERN.test(id) ? groqRoute(id) : null;
  }
  if (m.startsWith(GEMINI_MODEL_PREFIX)) {
    const id = geminiModelId(m);
    return isKnownGeminiModel(id) ? geminiRoute(id) : null;
  }
  if (m.startsWith(OPENROUTER_MODEL_PREFIX)) {
    const id = openrouterModelId(m);
    return OPENROUTER_MODEL_ID_PATTERN.test(id) ? openrouterRoute(id) : null;
  }
  if (!/^[A-Za-z0-9._:/@+-]{1,120}$/.test(m)) return null;
  return tokenharborRoute(m);
}

/** Retry-After（秒数 or HTTP 日付）を秒にする。無ければ 0 */
function retryAfterSeconds(headers: Headers): number {
  const raw = (headers.get("retry-after") || "").trim();
  if (!raw) return 0;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return Math.ceil(n);
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.max(1, Math.ceil((at - Date.now()) / 1000));
  return 0;
}

/** エラー文の「try again in 5.5s」「1h2m30s」「30秒後」などから秒を読む（読めなければ 0） */
function detailCooldownSeconds(detail: string): number {
  const text = String(detail || "");
  if (!/retry|try again|wait|reset|quota|exceed|limit|上限|後で|後/i.test(text)) return 0;
  const en = /(?:(\d{1,3})\s*h(?:ours?)?)?\s*(?:(\d{1,3})\s*m(?:in(?:utes?)?)?)?\s*(\d{1,5}(?:\.\d+)?)\s*s(?:ec(?:onds?)?)?/i.exec(text);
  if (en && (en[1] || en[2] || en[3])) {
    return (Number(en[1] || 0) * 3600) + (Number(en[2] || 0) * 60) + Number(en[3] || 0);
  }
  const ja = /(?:(\d{1,3})\s*時間)?\s*(?:(\d{1,3})\s*分)?\s*(\d{1,5})\s*秒/.exec(text);
  if (ja) return (Number(ja[1] || 0) * 3600) + (Number(ja[2] || 0) * 60) + Number(ja[3]);
  return 0;
}

/** 429 / 402 のクールダウン秒数（Retry-After → エラー文 → 既定値） */
function cooldownSecondsFor(status: number, headers: Headers | null, detail: string): number {
  const fromHeader = headers ? retryAfterSeconds(headers) : 0;
  if (fromHeader > 0) return Math.min(COOLDOWN_MAX_SECONDS, Math.max(COOLDOWN_MIN_SECONDS, fromHeader));
  const fromDetail = detailCooldownSeconds(detail);
  if (fromDetail > 0) return Math.min(COOLDOWN_MAX_SECONDS, Math.max(COOLDOWN_MIN_SECONDS, fromDetail));
  return status === 402 ? COOLDOWN_402_DEFAULT_SECONDS : COOLDOWN_429_DEFAULT_SECONDS;
}

function cooldownReasonText(status: number): string {
  return status === 402 ? "残高・プランの上限（402）" : "利用上限（429）";
}

/** いま停止中ならその記録、動いていれば null（期限切れはここで捨てる） */
function activeCooldown(route: ChatRoute): CooldownEntry | null {
  const key = routeKey(route);
  const entry = cooldowns.get(key);
  if (!entry) return null;
  if (entry.until <= Date.now()) {
    cooldowns.delete(key);
    return null;
  }
  return entry;
}

/** 429 / 402 を覚える（期限が延びる方向にだけ更新する） */
function markCooldown(route: ChatRoute, status: number, seconds: number, _detail: string): CooldownEntry {
  const entry: CooldownEntry = {
    until: Date.now() + Math.max(COOLDOWN_MIN_SECONDS, seconds) * 1000,
    status,
    reason: cooldownReasonText(status),
  };
  const key = routeKey(route);
  const prev = cooldowns.get(key);
  if (prev && prev.until > entry.until) return prev;
  cooldowns.set(key, entry);
  if (cooldowns.size > COOLDOWN_MAX_ROWS) {
    const now = Date.now();
    for (const [k, v] of cooldowns) if (v.until <= now) cooldowns.delete(k);
    if (cooldowns.size > COOLDOWN_MAX_ROWS) {
      const oldest = [...cooldowns.entries()].sort((a, b) => a[1].until - b[1].until)[0];
      if (oldest) cooldowns.delete(oldest[0]);
    }
  }
  return entry;
}

/** 成功したら停止の記録を消す */
function clearCooldown(route: ChatRoute): void {
  cooldowns.delete(routeKey(route));
}

/** /v1/models の 1 件に付ける停止の注記（停止していなければ空） */
function cooldownFieldsFromEntry(entry: CooldownEntry): Record<string, unknown> {
  return {
    cooldown_until: new Date(entry.until).toISOString(),
    cooldown_reason: entry.reason,
    cooldown_seconds_left: Math.max(1, Math.ceil((entry.until - Date.now()) / 1000)),
    cooldown_status: entry.status,
  };
}
function cooldownFields(route: ChatRoute): Record<string, unknown> {
  const entry = activeCooldown(route);
  return entry ? cooldownFieldsFromEntry(entry) : {};
}
/** 統合モデルの停止注記: 生きているルートが 1 つでもあれば停止ではない。全部止まったときだけ出す */
function mergedCooldownFields(routes: ChatRoute[]): Record<string, unknown> {
  if (!routes.length) return {};
  const paused: { route: ChatRoute; entry: CooldownEntry }[] = [];
  for (const route of routes) {
    const entry = activeCooldown(route);
    if (entry) paused.push({ route, entry });
  }
  if (paused.length < routes.length) return {};
  const soonest = paused.reduce((a, b) => (a.entry.until <= b.entry.until ? a : b));
  return cooldownFieldsFromEntry(soonest.entry);
}

/**
 * qwenfree-turbo の停止の注記。turbo は入力の軽さで gpt-oss-120b / 20b を使い分けるので、
 * 片方だけ止まっていても turbo は動く（両方止まっているときだけ「一時停止中」にする）。
 */
function turboCooldownFields(): Record<string, unknown> {
  const heavy = activeCooldown(groqRoute(TURBO_GROQ_MODEL));
  const light = activeCooldown(groqRoute(TURBO_GROQ_LIGHT_MODEL));
  if (!heavy || !light) return {};
  return cooldownFields(groqRoute(TURBO_GROQ_MODEL));
}

/**
 * 自動逃がしの優先順位（主モデルは除く）。
 * 実用モデルだけを並べる: Groq の爆速 → Gemini の軽量・主力 → Gemini の予備 → TokenHarbor の無料 → Lv30 の上流。
 * qwenfree-turbo / Lv30 自身は層を持つ仮想モデルなので候補に入れない（無限の入れ子を避ける）。
 */
function fallbackChain(request: Request, env: Env, primary: ChatRoute | null): ChatRoute[] {
  const order: ChatRoute[] = [
    groqRoute(TURBO_GROQ_MODEL),
    geminiRoute("gemini-3.5-flash-lite"),
    geminiRoute("gemini-4-hydrogen"),
    geminiRoute("gemini-3-flash-preview"),
    geminiRoute("gemini-3.1-flash-lite"),
    tokenharborRoute(TURBO_FALLBACK_MODEL),
    orcarouterRoute(ORCAROUTER_MODEL),
    openrouterRoute("nvidia/nemotron-3-ultra-550b-a55b:free"),
  ];
  const out: ChatRoute[] = [];
  for (const route of order) {
    if (primary && routeKey(route) === routeKey(primary)) continue;
    if (out.some((r) => routeKey(r) === routeKey(route))) continue;
    if (activeCooldown(route)) continue;
    if (!routeAuth(request, env, route)) continue;
    out.push(route);
  }
  return out;
}

/** auto の主モデル（生きている実用モデルの先頭。無ければ null） */
function autoPrimaryRoute(request: Request, env: Env): ChatRoute | null {
  const order: ChatRoute[] = [
    tokenharborRoute("deepseek-v4.1-flash:free"),
    geminiRoute("gemini-3.5-flash-lite"),
    geminiRoute("gemini-3-flash-preview"),
    groqRoute(TURBO_GROQ_MODEL),
    orcarouterRoute(ORCAROUTER_MODEL),
    openrouterRoute("nvidia/nemotron-3-ultra-550b-a55b:free"),
  ];
  for (const route of order) {
    if (activeCooldown(route)) continue;
    if (!routeAuth(request, env, route)) continue;
    return route;
  }
  return null;
}

interface ForwardResult {
  res: Response;
  detail: string;
}

/**
 * 1 つのルートへ /chat/completions を送る（プロバイダごとのパラメータ調整もここで行う）。
 * 失敗した応答の本文はここで読み切って detail にし、ストリームは閉じる。
 * 送れるキーが無ければ null。
 */
async function forwardChat(
  request: Request,
  env: Env,
  route: ChatRoute,
  body: Record<string, unknown>,
  accept: string,
  opts: { messages?: unknown[]; timeoutMs?: number; reasoningEffort?: string; maxTokensCap?: number } = {},
): Promise<ForwardResult | null> {
  const auth = routeAuth(request, env, route);
  if (!auth) return null;
  let payload: Record<string, unknown> = { ...body, model: route.upstreamId };
  if (opts.messages) payload.messages = opts.messages;
  if (route.provider === "groq" || route.provider === "orcarouter" || route.provider === "openrouter") {
    delete payload.chat_template_kwargs;
  }
  if (route.provider === "gemini") {
    if (opts.reasoningEffort) payload.reasoning_effort = opts.reasoningEffort;
    payload = prepareGeminiPayload(payload, route.upstreamId);
    const requested = Number(payload.max_tokens) || 0;
    const cap = Number(opts.maxTokensCap) || 0;
    if (cap > 0) payload.max_tokens = requested > 0 ? Math.min(requested, cap) : cap;
  }
  if (route.provider === "orcarouter") {
    const effort = opts.reasoningEffort || String(payload.reasoning_effort || "low");
    payload.reasoning_effort = effort === "medium" || effort === "high" ? effort : "low";
    const requested = Number(payload.max_tokens) || 0;
    const cap = Number(opts.maxTokensCap) || 0;
    if (cap > 0) payload.max_tokens = requested > 0 ? Math.min(requested, cap) : cap;
  }
  let attemptRes: Response;
  let detail = "";
  if (route.provider === "gemini" && route.upstreamId === HIGHB_GEMINI_MODEL) {
    /* highB-v1（gemini-helium）は思考 reasoning_content を返すため Gemini ネイティブ API を直接叩く */
    const native = await postGeminiNative(route, auth, payload, payload.stream === true, Number(opts.timeoutMs) || 0);
    attemptRes = native.res;
    detail = native.detail;
  } else {
    const attempt = await postChatWithRetry(
      routeBase(env, route),
      auth,
      payload,
      accept,
      Number(opts.timeoutMs) || 0,
      route.provider === "openrouter" ? openrouterRequestHeaders() : undefined,
    );
    attemptRes = attempt.res;
    detail = attempt.detail;
  }
  if (!attemptRes.ok) {
    if (!detail) detail = await upstreamDetail(attemptRes);
    try {
      await attemptRes.body?.cancel();
    } catch {
      /* 本文は捨てるだけ */
    }
  }
  return { res: attemptRes, detail };
}

/** 停止したモデルをヘッダー用の 1 行にする（model|status|残り秒 をカンマ区切り。同じ表示名は長い方を残す） */
function pausedHeaderValue(list: { route: ChatRoute; entry: CooldownEntry }[]): string {
  const now = Date.now();
  const byModel = new Map<string, { status: number; seconds: number }>();
  for (const { route, entry } of list) {
    const seconds = Math.max(1, Math.ceil((entry.until - now) / 1000));
    const prev = byModel.get(route.modelId);
    if (!prev || seconds > prev.seconds) byModel.set(route.modelId, { status: entry.status, seconds });
  }
  return [...byModel.entries()]
    .map(([modelId, v]) => modelId + "|" + v.status + "|" + v.seconds)
    .filter((v) => v.length > 0 && !/[,\n]/.test(v))
    .join(",");
}

interface FailoverState {
  res: Response | null;
  served: ChatRoute | null;
  paused: { route: ChatRoute; entry: CooldownEntry }[];
  lastRoute: ChatRoute | null;
  lastStatus: number;
  lastDetail: string;
  lastRetryAfter: number;
  tried: number;
}

/**
 * 主モデル → 生きている候補の順に試し、最初に成功した応答を返す。
 * 429 / 402 はクールダウンとして覚えて次の候補へ、5xx も次の候補へ、
 * 400 / 401 / 403 / 404 / 422 は内容の問題なので逃がさずに返す。
 */
async function runFailover(
  request: Request,
  env: Env,
  body: Record<string, unknown>,
  accept: string,
  primary: ChatRoute | null,
  opts: { messages?: unknown[]; timeoutMs?: number; reasoningEffort?: string; maxTokensCap?: number; chain?: ChatRoute[] } = {},
): Promise<FailoverState> {
  const state: FailoverState = {
    res: null,
    served: null,
    paused: [],
    lastRoute: null,
    lastStatus: 0,
    lastDetail: "",
    lastRetryAfter: 0,
    tried: 0,
  };

  const queue: ChatRoute[] = [];
  if (primary) {
    const active = activeCooldown(primary);
    if (active) state.paused.push({ route: primary, entry: active });
    else if (routeAuth(request, env, primary)) queue.push(primary);
  }
  /* 画像つきの入力は gpt-oss（Groq）が受け付けないので、逃がし先からも外す */
  const vision = hasImagePart((opts.messages || (body.messages as unknown[]) || []) as unknown[]);
  const chain = (opts.chain || fallbackChain(request, env, primary)).slice(0, FAILOVER_MAX_ATTEMPTS);
  for (const route of chain) {
    if (vision && route.provider === "groq") continue;
    if (queue.some((r) => routeKey(r) === routeKey(route))) continue;
    queue.push(route);
  }

  for (const route of queue) {
    state.tried += 1;
    const isPrimary = !!primary && routeKey(route) === routeKey(primary);
    let attempt: ForwardResult | null = null;
    try {
      attempt = await forwardChat(request, env, route, body, accept, opts);
    } catch {
      attempt = null;
    }
    if (!attempt) continue;
    if (attempt.res.ok) {
      clearCooldown(route);
      state.res = attempt.res;
      state.served = route;
      return state;
    }
    const status = attempt.res.status;
    state.lastRoute = route;
    state.lastStatus = status;
    state.lastDetail = attempt.detail;
    if (status === 429 || status === 402) {
      const seconds = cooldownSecondsFor(status, attempt.res.headers, attempt.detail);
      state.lastRetryAfter = seconds;
      const entry = markCooldown(route, status, seconds, attempt.detail);
      state.paused.push({ route, entry });
      continue;
    }
    if (status >= 500) continue;
    /* 主モデルの 4xx は内容の問題なのでそのまま返す。逃がし先の 4xx は「そのモデルが受け付けない」
       だけなので、次の候補を試す（画像つきで Groq に当たった場合など）。 */
    if (!isPrimary && status >= 400 && status < 500) continue;
    return state;
  }
  return state;
}

/** 逃がし結果のヘッダー（答えたプロバイダ・逃がし元/先・停止中）を作る */
function servedHeaders(
  outcome: FailoverState,
  requestedModelId: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  const served = outcome.served;
  if (served) {
    headers["X-QwenFree-Served-Provider"] = served.provider;
    if (requestedModelId && requestedModelId !== served.modelId) {
      headers["X-QwenFree-Fallback-Model"] = served.modelId;
      headers["X-QwenFree-Fallback-From"] = requestedModelId;
    }
  }
  const paused = pausedHeaderValue(outcome.paused);
  if (paused) headers["X-QwenFree-Paused"] = paused;
  return headers;
}

/** 成功した応答に、逃がした先・停止中のモデルのヘッダーを付けて流す */
function relayServed(
  res: Response,
  cors: Record<string, string>,
  outcome: FailoverState,
  requestedModelId: string,
  extra: Record<string, string> = {},
): Response {
  return relayUpstream(res, cors, servedHeaders(outcome, requestedModelId, extra));
}

/** 強化した通常モデルの応答を、逃がしヘッダー付きで [[1]] 展開して流す */
async function relayEnhancedServed(
  res: Response,
  cors: Record<string, string>,
  outcome: FailoverState,
  requestedModelId: string,
  extra: Record<string, string> = {},
  wantsStream = true,
): Promise<Response> {
  return await relayLv50Alpha(res, cors, servedHeaders(outcome, requestedModelId, extra), wantsStream);
}

/** 全滅したときの応答（429 / 402 は停止の記録と回復目安も返す） */
function failoverError(
  outcome: FailoverState,
  cors: Record<string, string>,
  requestedModelId: string,
  prefix: string = "",
): Response {
  const headers: Record<string, string> = {};
  const paused = pausedHeaderValue(outcome.paused);
  if (paused) headers["X-QwenFree-Paused"] = paused;
  const names = outcome.paused.map((p) => p.route.modelId);
  if (!outcome.tried) {
    if (!names.length) {
      return errorJson(503, prefix + "サーバーの API キーが未設定です。", Object.assign(headers, cors));
    }
    const wait = Math.max(
      COOLDOWN_MIN_SECONDS,
      Math.min(...outcome.paused.map((p) => Math.ceil((p.entry.until - Date.now()) / 1000))),
    );
    headers["Retry-After"] = String(wait);
    return errorJson(
      outcome.paused[0].entry.status === 402 ? 402 : 429,
      prefix + "利用上限で一時停止中: " + names.join("・") + "。逃がせる別のモデルもありません。少し待ってからもう一度お試しください。",
      Object.assign(headers, cors),
    );
  }
  if (outcome.lastStatus === 429 || outcome.lastStatus === 402) {
    const wait = Math.max(COOLDOWN_MIN_SECONDS, outcome.lastRetryAfter || COOLDOWN_429_DEFAULT_SECONDS);
    headers["Retry-After"] = String(wait);
    return errorJson(
      outcome.lastStatus,
      prefix +
        (names.length ? "利用上限で一時停止中: " + names.join("・") + "。" : "") +
        "生きているほかのモデルも応答できませんでした。少し待つか、設定で別のモデルを選んでください。" +
        (outcome.lastDetail ? " " + outcome.lastDetail : ""),
      Object.assign(headers, cors),
    );
  }
  const lastModel = outcome.lastRoute ? outcome.lastRoute.modelId : "";
  const lastPrefix = outcome.lastRoute && outcome.lastRoute.provider === "gemini"
    ? "Gemini の API がエラーを返しました。"
    : outcome.lastRoute && outcome.lastRoute.provider === "groq"
      ? "Groq の API がエラーを返しました。"
      : outcome.lastRoute && outcome.lastRoute.provider === "openrouter"
        ? "OpenRouter の API がエラーを返しました。"
        : "上流 API がエラーを返しました。";
  const status = outcome.lastStatus >= 500 ? 502 : outcome.lastStatus || 502;
  return errorJson(
    status,
    prefix + lastPrefix + (lastModel && requestedModelId && lastModel !== requestedModelId
      ? "（" + requestedModelId + " から " + lastModel + " へ逃がした先の応答です）"
      : "") +
      (outcome.lastDetail ? " " + outcome.lastDetail : ""),
    Object.assign(headers, cors),
  );
}

/* ------------------------------------------------------------------------------------------------
 * /v1/models の統合と重複まとめ（2026-12-18・OpenRouter 無料モデル追加に伴う）
 *
 * 1) TokenHarbor / Groq / Gemini / OpenRouter の候補を、正規化したベース名（normalizeModelKey）で
 *    グループ化し、同じモデルは 1 件だけ返す。
 * 2) 代表は「無料・標準で使えるもの」を優先する（TokenHarbor :free → OpenRouter 無料 → Groq → Gemini
 *    の順。TokenHarbor の有料ルートは代表にも逃がし先にも使わない）。
 * 3) 代表の entry.routes に裏のルート（生きているプロバイダ）を並べ、チャット時は
 *    sameModelAlternatives で 429 / 402 / 5xx の逃がし先に使う。
 * ---------------------------------------------------------------------------------------------- */

interface ModelCandidate {
  /* 一覧に出すときの元オブジェクト（cooldown は後で付ける） */
  entry: Record<string, unknown>;
  route: ChatRoute;
  provider: ChatProvider;
  /* 優先度（小さいほど優先）: TH無料1 / OR直1.5 / OR無料2 / ORエイリアス2.5 / Groq3 / Gemini4 / TH有料5 */
  rank: number;
  order: number;
  key: string;
  /* 単独では一覧に出さない（他プロバイダとの統合用に裏で持つルート） */
  hidden: boolean;
  /* OpenRouter の ~ エイリアス（実体にまとめ、代表にはしない） */
  alias: boolean;
}

const MERGED_ROUTES_CACHE_TTL_MS = 5 * 60 * 1000;
let mergedRoutesCache: { at: number; byRoute: Map<string, ChatRoute[]> } | null = null;

/** 他プロバイダと同名になる既知の無料ルート（isolate をまたいでも効く最低限の保険） */
function builtinEquivalentRoutes(route: ChatRoute): ChatRoute[] {
  if (normalizeModelKey(route.upstreamId) !== "deepseek-v4.1-flash") return [];
  if (route.provider === "tokenharbor" && route.upstreamId === "deepseek-v4.1-flash:free") {
    /* TokenHarbor の無料 deepseek-v4.1-flash と、Lv30/Lv50 でも使う OrcaRouter の同じモデル */
    return [{ provider: "orcarouter", upstreamId: ORCAROUTER_MODEL, modelId: route.modelId }];
  }
  if (route.provider === "orcarouter" && route.upstreamId === ORCAROUTER_MODEL) {
    return [{ provider: "tokenharbor", upstreamId: "deepseek-v4.1-flash:free", modelId: route.modelId }];
  }
  return [];
}

/** 統合されたモデルの「別ルート」（生きていて・キーがあり・冷却中でない順） */
function sameModelAlternatives(request: Request, env: Env, route: ChatRoute): ChatRoute[] {
  if (route.provider === "orcarouter") return [];
  const cached = mergedRoutesCache && Date.now() - mergedRoutesCache.at < MERGED_ROUTES_CACHE_TTL_MS
    ? mergedRoutesCache.byRoute.get(routeKey(route)) || []
    : [];
  let list = cached.length ? cached.slice() : [route];
  if (list.length <= 1) {
    const built = builtinEquivalentRoutes(route);
    if (built.length) list = list.concat(built);
  }
  const out: ChatRoute[] = [];
  for (const r of list) {
    if (routeKey(r) === routeKey(route)) continue;
    if (activeCooldown(r)) continue;
    if (!routeAuth(request, env, r)) continue;
    if (out.some((x) => routeKey(x) === routeKey(r))) continue;
    out.push(r);
  }
  return out;
}

async function handleModels(request: Request, env: Env, cors: Record<string, string>): Promise<Response> {
  const rate = await checkRate(env, clientIp(request), "models", RATE_MODELS);
  if (rate.limited) return tooMany("リクエストが多すぎます。しばらく待ってください。", rate.retryAfter, cors);

  const tokenAuth = clientAuthorization(request) || (serverApiKey(env) ? "Bearer " + serverApiKey(env) : "");
  const groqAuth = groqAuthorization(request, env);
  const openrouterKey = openrouterApiKey(env);
  const geminiKey = geminiApiKey(env);
  if (!tokenAuth && !groqAuth && !openrouterKey && !geminiKey) {
    return errorJson(503, "サーバーの API キーが未設定です。", cors);
  }

  /* 2026-12-15: 標準（Default API）の一覧は TokenHarbor（:free）と Groq の統合。
     2026-12-17 に Gemini、2026-12-18 に OpenRouter の無料モデルを加えた。
     Promise.allSettled で並列に取り、どれかが一時エラーでも残りは返す。 */
  const [token, groq, openrouter] = await Promise.allSettled([
    tokenAuth ? fetchUpstreamModels(upstreamBase(env), tokenAuth) : Promise.reject(new UpstreamModelsError(503, "")),
    groqAuth ? fetchUpstreamModels(GROQ_UPSTREAM_BASE, groqAuth) : Promise.reject(new UpstreamModelsError(503, "")),
    openrouterKey ? getOpenRouterModels(env).then((r) => r.free) : Promise.reject(new UpstreamModelsError(503, "")),
  ]);

  const candidates: ModelCandidate[] = [];
  const addCandidate = (c: Omit<ModelCandidate, "order">) => {
    candidates.push({ ...c, order: candidates.length });
  };

  if (token.status === "fulfilled") {
    for (const entry of token.value) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const model = entry as Record<string, unknown>;
      const id = typeof model.id === "string" ? model.id : "";
      if (!id) continue;
      const free = /:free$/.test(id);
      addCandidate({
        entry: { ...model },
        route: tokenharborRoute(id),
        provider: "tokenharbor",
        rank: free ? 1 : 5,
        key: normalizeModelKey(id),
        hidden: false,
        alias: false,
      });
    }
  }
  if (groq.status === "fulfilled") {
    for (const entry of groq.value) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const model = entry as Record<string, unknown>;
      if (!isGroqChatModel(model)) continue;
      /* ID は groq/ 接頭辞付きで返す（TokenHarbor 側の ID と衝突させず、チャット時の振り分けに使う）。
         owned_by・context_window などの元の項目はそのまま残す。 */
      const upstreamId = String(model.id);
      addCandidate({
        entry: {
          ...model,
          id: GROQ_MODEL_PREFIX + upstreamId,
          upstream_id: upstreamId,
          provider: "groq",
        },
        route: groqRoute(upstreamId),
        provider: "groq",
        rank: 3,
        key: normalizeModelKey(upstreamId),
        hidden: false,
        alias: false,
      });
    }
  }

  /* Gemini（Google AI Studio）の無料モデルは "gemini/" 接頭辞で返す（チャット時の振り分けに使う）。
     上流の一覧（73 件）には画像・音声・embedding・利用終了モデルも混ざるので、実測で日本語応答が
     安定した 4 件だけを載せる。キーが未設定のときは一覧に出さない。 */
  if (geminiKey) {
    for (const m of GEMINI_MODELS) {
      addCandidate({
        entry: {
          id: GEMINI_MODEL_PREFIX + m.id,
          object: "model",
          owned_by: "google",
          provider: "gemini",
          upstream_id: m.id,
          description: m.description,
        },
        route: geminiRoute(m.id),
        provider: "gemini",
        rank: 4,
        key: normalizeModelKey(m.id),
        hidden: false,
        alias: false,
      });
    }
  }

  /* OpenRouter の無料チャットモデルは "openrouter/" 接頭辞で返す。~ エイリアスは実体と同じキーに
     入れて統合し（代表は実体側）、alias_target があればその実体名で正規化する。 */
  if (openrouter.status === "fulfilled") {
    for (const model of openrouter.value) {
      const id = String(model.id || "");
      if (!id) continue;
      const alias = id.startsWith("~");
      const target = openRouterAliasTarget(model);
      const vendor = id.includes("/") ? id.slice(0, id.indexOf("/")) : "openrouter";
      addCandidate({
        entry: {
          id: OPENROUTER_MODEL_PREFIX + id,
          object: "model",
          owned_by: vendor,
          provider: "openrouter",
          upstream_id: id,
          name: typeof model.name === "string" ? model.name : id,
          context_length: model.context_length,
        },
        route: openrouterRoute(id),
        provider: "openrouter",
        rank: alias ? 2.5 : 2,
        key: normalizeModelKey(target || id),
        hidden: false,
        alias,
      });
    }
  }

  /* OrcaRouter の無料ルート（Lv30/Lv50 の上流）は単独では一覧に出さず、同じモデル
     （TokenHarbor の deepseek-v4.1-flash:free）があるときの逃がし先として裏で持つ。 */
  if (orcarouterApiKey(env)) {
    addCandidate({
      entry: {},
      route: { provider: "orcarouter", upstreamId: ORCAROUTER_MODEL, modelId: LV30_MODEL },
      provider: "orcarouter",
      rank: 1.5,
      key: normalizeModelKey(ORCAROUTER_MODEL),
      hidden: true,
      alias: false,
    });
  }

  /* 正規化したベース名でグループ化し、同じモデルは 1 件にまとめる */
  const groups = new Map<string, ModelCandidate[]>();
  for (const c of candidates) {
    const list = groups.get(c.key);
    if (list) list.push(c);
    else groups.set(c.key, [c]);
  }

  const models: unknown[] = [];
  const byRoute = new Map<string, ChatRoute[]>();
  const emitted = new Set<string>();
  for (const c of candidates) {
    if (emitted.has(c.key)) continue;
    emitted.add(c.key);
    const members = groups.get(c.key) || [c];
    const real = members.filter((m) => !m.hidden);
    if (!real.length) continue;
    /* 代表: 優先度が最も高いもの（同点は先に出たもの）。エイリアスは実体に負ける */
    const primary = real.slice().sort((a, b) => a.rank - b.rank || a.order - b.order)[0];
    /* 逃がしに使うルート: 代表のほかは無料・標準で使えるプロバイダだけ（TokenHarbor の有料ルートは外す）。
       OrcaRouter の直ルート（hidden）は代表が見えているときだけ逃がし先として使う。 */
    const usable = members
      .filter((m) => m === primary || (m.rank <= 4 && !m.alias))
      .sort((a, b) => a.rank - b.rank || a.order - b.order);
    const routes: ChatRoute[] = [];
    for (const m of usable) {
      if (routes.some((r) => routeKey(r) === routeKey(m.route))) continue;
      routes.push({ ...m.route, modelId: primary.route.modelId });
    }
    if (!routes.length) routes.push({ ...primary.route, modelId: primary.route.modelId });
    for (const m of members) byRoute.set(routeKey(m.route), routes);

    const entry: Record<string, unknown> = { ...primary.entry, ...mergedCooldownFields(routes) };
    if (routes.length > 1) {
      entry.routes = routes.map((r) => ({ provider: r.provider, upstream_id: r.upstreamId }));
      entry.merged = true;
    }
    models.push(entry);
  }
  mergedRoutesCache = { at: Date.now(), byRoute };

  if (!models.length) {
    /* どれからも取れなかったときだけエラー。TokenHarbor（主）のエラーを優先して返す。 */
    const failure = [token, groq, openrouter].find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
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

  /* 仮想モデル Lv30 と qwenfree-turbo は先頭に置く（設定画面・コンポーザーの一覧で選びやすい位置）。
     ID は "groq/" を付けない（付けるとモデル名そのものが Groq の ID として振り分けられるため）。
     自分の上流（Groq / OrcaRouter）が 429 / 402 で停止中なら、その回復予定も付ける。 */
  models.unshift({
    id: TURBO_MODEL,
    object: "model",
    owned_by: "qwenfree",
    provider: "groq",
    upstream_id: TURBO_GROQ_MODEL,
    fallback_id: TURBO_FALLBACK_MODEL,
    description: "Groq の爆速モデル＋鉄板骨格ルール（ゲーム生成は骨格を自動注入・上限時は生きているモデルへ自動で逃がす）",
    ...turboCooldownFields(),
  });
  /* Lv30 は先頭（Turbo より上）。図書館 v2（日常会話・UI・開発・ゲームの棚）を中継で自動適用する。 */
  models.unshift({
    id: LV30_MODEL,
    object: "model",
    owned_by: "qwenfree",
    provider: "orcarouter",
    upstream_id: ORCAROUTER_MODEL,
    description: "AI図書館 v2 の知識層を持つモデル（日常会話は自然な口調・UI/開発/ゲームは出荷前チェックつき）",
    ...cooldownFields(orcarouterRoute()),
  });
  /* Lv50 はその上（一覧の先頭）。図書館 v2 にチャンク思考（思考内の短縮ラベルだけ）を重ねた上位モデル。
     上流は Lv30 と同じ OrcaRouter（クールダウンは provider+model 単位で共有）。 */
  models.unshift({
    id: LV50_MODEL,
    object: "model",
    owned_by: "qwenfree",
    provider: "orcarouter",
    upstream_id: ORCAROUTER_MODEL,
    description: "図書館 v2 ＋ チャンク思考のモデル（思考は短縮ラベルだけで照合し、本文には記号を出さない）",
    ...cooldownFields(orcarouterRoute(LV50_MODEL)),
  });
  /* Lv50+α はその上（一覧の先頭）。Lv50 に思考内コードの複写・連結（[[S1]]…[[/S1]] → [[1]] 展開）を足した上位モデル。
     ID は lv50-alpha、表示名は Lv50+α。上流は Lv30 / Lv50 と同じ OrcaRouter（クールダウンを共有）。 */
  models.unshift({
    id: LV50_ALPHA_MODEL,
    name: LV50_ALPHA_DISPLAY_NAME,
    display_name: LV50_ALPHA_DISPLAY_NAME,
    object: "model",
    owned_by: "qwenfree",
    provider: "orcarouter",
    upstream_id: ORCAROUTER_MODEL,
    description: "Lv50+α: 図書館 v2 ＋ チャンク思考 ＋ 思考内コードの複写・連結（[[S1]]…[[/S1]] を [[1]] で即時展開）",
    ...cooldownFields(orcarouterRoute(LV50_ALPHA_MODEL)),
  });
  /* highB-v1 は一覧の先頭。Gemini Helium をベースに、図書館 v2 ＋ チャンク思考 ＋ 最小骨格 Few-shot ＋ 4 項目点検。
     追試 highb-round1 合格（dev −56.9% / ui −62.4% / game 同等・品質 100・漏れ 0）。上流は Gemini の gemini-helium。 */
  models.unshift({
    id: HIGHB_MODEL,
    object: "model",
    owned_by: "qwenfree",
    provider: "gemini",
    upstream_id: HIGHB_GEMINI_MODEL,
    description: "highB-v1: Gemini Helium ベース＋図書館 v2＋チャンク思考＋最小骨格 Few-shot（dev −57% / ui −62%・品質 100）",
    ...cooldownFields(highbRoute()),
  });

  return json({ object: "list", data: models }, 200, cors);
}

async function handleChat(request: Request, env: Env, cors: Record<string, string>): Promise<Response> {
  const rate = await checkRate(env, clientIp(request), "chat", RATE_CHAT);
  if (rate.limited) return tooMany("リクエストが多すぎます。しばらく待ってください。", rate.retryAfter, cors);

  const body = await readJsonBody(request, MAX_API_BODY_BYTES);
  if (!isChatBody(body)) {
    return errorJson(400, "model と messages が必要です。", cors);
  }

  /* 仮想モデル highB-v1 は専用の処理へ（Gemini Helium ＋ 図書館 v2 ＋ チャンク思考 ＋ 最小骨格）。 */
  /* 仮想モデル Lv50+α は専用の処理へ（OrcaRouter ＋ 図書館 v2 ＋ チャンク思考 ＋ 複写・連結の展開）。 */
  const requestedModel = stripTurboPrefix(body.model);
  if (requestedModel === HIGHB_MODEL) {
    return await handleHighBChat(request, env, cors, {
      ...(body as Record<string, unknown>),
      model: requestedModel,
    });
  }
  if (requestedModel === LV50_ALPHA_MODEL || requestedModel === LV50_ALPHA_ALIAS) {
    return await handleLv50AlphaChat(request, env, cors, {
      ...(body as Record<string, unknown>),
      model: LV50_ALPHA_MODEL,
    });
  }

  /* 仮想モデル Lv50 は専用の処理へ（OrcaRouter ＋ 図書館 v2 ＋ チャンク思考の層）。 */
  if (requestedModel === LV50_MODEL) {
    return await handleLv50Chat(request, env, cors, {
      ...(body as Record<string, unknown>),
      model: requestedModel,
    });
  }

  /* 仮想モデル Lv30 は専用の処理へ（OrcaRouter ＋ 図書館 v2 の層）。 */
  if (requestedModel === LV30_MODEL) {
    return await handleLv30Chat(request, env, cors, {
      ...(body as Record<string, unknown>),
      model: requestedModel,
    });
  }

  /* 仮想モデル qwenfree-turbo は専用の処理へ。
     proto-type:: が付いたまま届いても受け付ける（通常はフロントが剥がして送る）。 */
  if (requestedModel === TURBO_MODEL) {
    return await handleTurboChat(request, env, cors, {
      ...(body as Record<string, unknown>),
      model: requestedModel,
    });
  }

  /* 仮想モデル auto（フロントは通常 auto を実モデルに解決してから送るが、来ても受け付ける）。 */
  const accept = request.headers.get("Accept") || "text/event-stream";
  if (requestedModel === AUTO_MODEL_ID) {
    const primary = autoPrimaryRoute(request, env);
    const outcome = await runFailover(request, env, body as Record<string, unknown>, accept, primary);
    if (outcome.res) return relayServed(outcome.res, cors, outcome, AUTO_MODEL_ID);
    return failoverError(outcome, cors, AUTO_MODEL_ID);
  }

  /* "groq/" で始まるモデルは Groq へ、"gemini/" で始まるモデルは Google AI Studio へ、
     "openrouter/" で始まるモデルは OpenRouter へ、それ以外は TokenHarbor（UPSTREAM_BASE）へ。
     ルートが決まったら、429 / 402 / 5xx のときは生きているモデルへ自動で逃がす（runFailover）。 */
  const route = resolveChatRoute(body.model);
  if (!route) {
    if (body.model.startsWith(GEMINI_MODEL_PREFIX)) {
      return errorJson(
        400,
        "その Gemini モデルはこの接続では選べません（一覧の gemini/ モデルから選んでください）。",
        cors,
      );
    }
    if (body.model.startsWith(OPENROUTER_MODEL_PREFIX)) {
      return errorJson(400, "その OpenRouter モデルは選べません（一覧の openrouter/ モデルから選んでください）。", cors);
    }
    return errorJson(400, "モデル名が正しくありません。", cors);
  }
  if (route.provider === "openrouter" && !(await isAllowedOpenRouterModel(env, route.upstreamId))) {
    return errorJson(
      400,
      "その OpenRouter モデルはこの接続では選べません（一覧の openrouter/ の無料モデルから選んでください）。",
      cors,
    );
  }
  if (!routeAuth(request, env, route)) {
    if (route.provider === "gemini") return errorJson(503, "サーバーの Gemini キー（GEMINI_API_KEY）が未設定です。", cors);
    if (route.provider === "groq") return errorJson(503, "サーバーの Groq キーが未設定です。", cors);
    if (route.provider === "openrouter") {
      return errorJson(503, "サーバーの OpenRouter キー（OPENROUTER_API_KEY）が未設定です。", cors);
    }
    return errorJson(503, "サーバーの API キーが未設定です。", cors);
  }

  /* 2026-12-18: 通常チャットでも model が DeepSeek 系（deepseek を含む ID）なら、Lv50+α 強化を自動で適用する。
     - 図書館 v2 の棚分け＋チャンク思考＋思考内コードの複写・連結（[[S1]]…[[/S1]] → [[1]]）を System に注入
     - 応答は SSE / JSON の両方で [[1]] を展開して返す（relayLv50Alpha）
     - 429 / 402 / 5xx は従来どおり runFailover で生きている別 API へ自動逃がし（層を付けたまま）
     - proto-type スキル（[Skills (proto-type)] / [Skill body]）が System にあるときは足さない
     - すでに図書館 v2 / チャンク思考の層があるときは二重に注入せず、展開だけ行う */
  const enhanceMode = deepSeekEnhanceMode(body.messages as unknown[], body.model);
  const enhanceExtra: Record<string, string> = {};
  let enhancedMessages: unknown[] | undefined;
  if (enhanceMode === "inject") {
    const layer = buildLv50AlphaLayer(lastUserText(body.messages as unknown[]), TURBO_GAME_RULES);
    enhancedMessages = injectLv30Layer(body.messages as unknown[], layer.text);
    enhanceExtra["X-QwenFree-Enhanced"] = LV50_ALPHA_MODEL;
    enhanceExtra["X-QwenFree-Lv50Alpha-Shelf"] = layer.kind;
  } else if (enhanceMode === "expand-only") {
    enhanceExtra["X-QwenFree-Enhanced"] = LV50_ALPHA_MODEL;
  }

  /* 同名モデルが別プロバイダにもあるときは、そちらを先の逃がし先にしてから通常の逃がしチェーンへ。 */
  const chain = sameModelAlternatives(request, env, route).concat(fallbackChain(request, env, route));
  const outcome = await runFailover(request, env, body as Record<string, unknown>, accept, route, {
    chain,
    messages: enhancedMessages,
  });
  if (outcome.res) {
    const extra: Record<string, string> = route.provider === "gemini" ? { "X-QwenFree-Gemini": route.modelId } : {};
    if (enhanceMode !== "off") {
      Object.assign(extra, enhanceExtra);
      return await relayEnhancedServed(outcome.res, cors, outcome, route.modelId, extra, body.stream === true);
    }
    return relayServed(outcome.res, cors, outcome, route.modelId, extra);
  }
  return failoverError(outcome, cors, route.modelId);
}

/**
 * 通常チャットの DeepSeek 系モデルに Lv50+α 強化を自動適用するかの判定。
 * - モデル名に deepseek を含まない（仮想モデル Lv30 / Lv50 / lv50-alpha / qwenfree-turbo を含む）→ off
 * - proto-type のスキル（[Skills (proto-type)] / [Skill body]）が System にある → off（スキルを優先し二重に足さない）
 * - すでに図書館 v2 / チャンク思考の層が System にある → expand-only（注入はしないが [[1]] 展開は行う）
 * - それ以外 → inject（層を注入して展開する）
 */
function deepSeekEnhanceMode(messages: unknown[], model: string): "inject" | "expand-only" | "off" {
  const base = stripTurboPrefix(String(model || "")).trim();
  if (!/deepseek/i.test(base)) return "off";
  if (
    base === LV50_ALPHA_MODEL ||
    base === LV50_ALPHA_ALIAS ||
    base === LV50_MODEL ||
    base === LV30_MODEL ||
    base === HIGHB_MODEL ||
    base === TURBO_MODEL ||
    base === AUTO_MODEL_ID
  ) {
    return "off";
  }
  return systemEnhanceMode(messages);
}

/** System の内容だけで決まる二重注入防止の判定（Lv50+α の専用ハンドラも使う） */
function systemEnhanceMode(messages: unknown[]): "inject" | "expand-only" | "off" {
  const systemTexts: string[] = [];
  for (const raw of Array.isArray(messages) ? messages : []) {
    const msg = raw as Record<string, unknown> | null;
    if (!msg || msg.role !== "system") continue;
    if (typeof msg.content === "string") systemTexts.push(msg.content);
    else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        const p = part as Record<string, unknown> | null;
        if (p && typeof p.text === "string") systemTexts.push(p.text);
      }
    }
  }
  const joined = systemTexts.join("\n");
  if (joined.includes("[Skills (proto-type)]") || joined.includes("[Skill body]")) return "off";
  if (
    joined.includes(LV50_ALPHA_LAYER_MARK) ||
    joined.includes(LV30_LAYER_MARK) ||
    joined.includes(SPINDS_LAYER_MARK) ||
    joined.includes("[QwenFree Lv50") ||
    joined.includes(CHUNK_THINKING_RULES.split("\n")[0])
  ) {
    return "expand-only";
  }
  return "inject";
}

/* ------------------------------------------------------------------------------------------------
 * 上流チャットの共通処理（turbo と通常モデルで同じ再試行ロジックを使う）
 * ---------------------------------------------------------------------------------------------- */

/**
 * 上流の /chat/completions へ 1 回 POST する。
 * timeoutMs を渡すと「応答ヘッダーが返るまで」の上限を掛ける（本文の受信中は切らないので、
 * ストリーミングの長い生成を途中で落とさない）。
 */
async function postChatFetch(
  baseUrl: string,
  auth: string,
  payload: unknown,
  accept: string,
  timeoutMs = 0,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const init: RequestInit = {
    method: "POST",
    headers: {
      Authorization: auth,
      "Content-Type": "application/json",
      Accept: accept,
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  };
  if (timeoutMs <= 0) return fetch(baseUrl + "/chat/completions", init);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(baseUrl + "/chat/completions", { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

interface ChatAttempt {
  res: Response;
  payload: Record<string, unknown>;
  detail: string;
}

/**
 * パラメータが上流に合わないときの自動再試行（2026-12-15 に Groq で実測した 2 種類）。
 * 1) max_tokens がモデルの上限を超える: エラー文の上限値（または MAX_TOKEN_FALLBACKS）まで下げる。
 *    例: qwen/qwen3.8-27b は 16384、allam-2-7b は 4096 が上限。
 * 2) 未対応のパラメータ（reasoning_effort など）: その項目を外して 1 度だけやり直す。
 * アプリは無制限時に 32768 を送るため、これが無いとモデル側の上限が低いモデルで本文が返らない。
 */
async function postChatWithRetry(
  baseUrl: string,
  auth: string,
  initial: Record<string, unknown>,
  accept: string,
  timeoutMs = 0,
  extraHeaders: Record<string, string> = {},
): Promise<ChatAttempt> {
  let payload = initial;
  /* エラー本文は 1 度読むと消えるので、再試行のたびに覚えておき、最後の応答に添える */
  let failureDetail = "";
  let upstream = await postChatFetch(baseUrl, auth, payload, accept, timeoutMs, extraHeaders);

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
        upstream = await postChatFetch(baseUrl, auth, payload, accept, timeoutMs, extraHeaders);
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
        upstream = await postChatFetch(baseUrl, auth, payload, accept, timeoutMs, extraHeaders);
        failureDetail = "";
        continue;
      }
    }

    break;
  }

  return { res: upstream, payload, detail: failureDetail };
}

/* ------------------------------------------------------------------------------------------------
 * qwenfree-turbo 本体
 * ---------------------------------------------------------------------------------------------- */

/** フォールバック（qwenfree-turbo の受け皿）へ同じ内容を流す。生きているモデルを順に試す。 */
async function requestTurboFallback(
  request: Request,
  env: Env,
  body: Record<string, unknown>,
  messages: unknown[],
  accept: string,
  primary: ChatRoute | null,
): Promise<FailoverState> {
  return await runFailover(request, env, body, accept, null, {
    messages,
    chain: fallbackChain(request, env, primary),
  });
}

/** 非ストリーミングの応答を、そのまま JSON として返す */
async function jsonPassthrough(
  upstream: Response,
  cors: Record<string, string>,
  via: string,
  extra: Record<string, string> = {},
): Promise<Response> {
  const headers = Object.assign({ "X-QwenFree-Turbo": via }, extra, cors);
  const data = await upstream.json().catch(() => null);
  if (!data) {
    return errorJson(502, "上流の応答を読み取れませんでした。", headers);
  }
  return json(data, 200, headers);
}

/**
 * turbo のストリーム。
 * - そのまま流す
 * - 1 バイトも流していない間に切れたら、フォールバックの応答に差し替える（利用者には継ぎ目が出ない）
 * - 流した後に切れたら、終了の合図だけ送って閉じる（途中までの本文は消さない）
 */
function relayTurboStream(
  upstream: Response,
  cors: Record<string, string>,
  fallback: () => Promise<Response | null>,
  via: string,
  extra: Record<string, string> = {},
): Response {
  const source = upstream.body;
  const headers = withHeaders(
    {
      "Content-Type": upstream.headers.get("Content-Type") || "text/event-stream; charset=utf-8",
      "X-Accel-Buffering": "no",
    },
    Object.assign({ "X-QwenFree-Turbo": via }, extra, cors),
  );
  if (!source) return new Response(null, { status: upstream.status, headers });

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let sent = 0;
      const pump = async (src: ReadableStream<Uint8Array>): Promise<boolean> => {
        const reader = src.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) return true;
            if (value && value.byteLength) {
              sent += value.byteLength;
              controller.enqueue(value);
            }
          }
        } catch {
          return false;
        }
      };

      let finished = await pump(source);
      if (!finished && sent === 0) {
        const alt = await fallback().catch(() => null);
        if (alt && alt.ok && alt.body) finished = await pump(alt.body);
      }
      if (finished) {
        try {
          controller.close();
        } catch {
          /* すでに閉じている */
        }
        return;
      }
      try {
        controller.enqueue(
          encoder.encode(
            sent === 0
              ? 'data: {"error":{"message":"qwenfree-turbo: Groq と受け皿の無料モデルがどちらも応答できませんでした。少し待ってからもう一度お試しください。"}}\n\n'
              : 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          ),
        );
      } catch {
        /* すでに閉じている */
      }
      try {
        controller.close();
      } catch {
        /* すでに閉じている */
      }
    },
  });
  return new Response(stream, { status: 200, headers });
}

/**
 * POST /v1/chat/completions — model が qwenfree-turbo のときの処理。
 *
 * 1) 意図を見る: ゲーム・パズル・1枚HTML生成なら骨格ルールを System に足す
 * 2) Groq（gpt-oss-120b / 短い入力は 20b・思考は low）で爆速応答
 * 3) Groq が上限（429/402/413/400/5xx/タイムアウト）や画像つきで使えないときは、
 *    生きている実用モデルへ自動で逃がす（Groq の別モデル → Gemini → TokenHarbor の無料 → Lv30 の上流）。
 *    ストリーミングの途中で切れたときも、1 バイトも流していなければ受け皿に差し替える。
 * どちらで返したかは X-QwenFree-Turbo / X-QwenFree-Fallback-Model に、
 * 停止したモデルは X-QwenFree-Paused に残す（秘密情報は含めない）。
 */
async function handleTurboChat(
  request: Request,
  env: Env,
  cors: Record<string, string>,
  body: Record<string, unknown> & { model: string; messages: unknown[] },
): Promise<Response> {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const userText = lastUserText(messages);
  const gameMode = isTurboGameIntent(userText);
  /* ゲームは骨格ルール（言語の指示を含む）を、それ以外は言語の一言だけを System に添える */
  const prepared = gameMode ? injectTurboRules(messages) : injectTurboLanguage(messages);
  const wantsStream = body.stream === true;
  const accept = wantsStream ? "text/event-stream" : "application/json";

  const groqAuth = groqAuthorization(request, env);
  const groqModel = !gameMode && isLightTurboRequest(userText) ? TURBO_GROQ_LIGHT_MODEL : TURBO_GROQ_MODEL;
  const primary = groqRoute(groqModel);
  const paused: FailoverState["paused"] = [];
  let reason = "";

  const active = activeCooldown(primary);
  if (!groqAuth) {
    reason = "Groq のキーが未設定";
  } else if (hasImagePart(messages)) {
    reason = "画像つきの入力（gpt-oss は視覚なし）";
  } else if (active) {
    /* 停止中なら上流を無駄に叩かず、そのまま受け皿へ逃がす */
    paused.push({ route: primary, entry: active });
    reason = "Groq は一時停止中（" + active.reason + "）";
  } else {
    const payload = buildTurboGroqPayload(body, groqModel, prepared, gameMode);
    try {
      const attempt = await postChatWithRetry(
        GROQ_UPSTREAM_BASE,
        groqAuth,
        payload,
        accept,
        TURBO_HEADER_TIMEOUT_MS,
      );
      if (attempt.res.ok) {
        clearCooldown(primary);
        const via = "groq:" + groqModel;
        const extra = { "X-QwenFree-Turbo": via, "X-QwenFree-Served-Provider": "groq" };
        if (!wantsStream) return await jsonPassthrough(attempt.res, cors, via, extra);
        return relayTurboStream(
          attempt.res,
          cors,
          async () => {
            const alt = await requestTurboFallback(request, env, body, prepared, accept, primary);
            return alt.res;
          },
          via,
          extra,
        );
      }
      const status = attempt.res.status;
      const detail = attempt.detail || (await upstreamDetail(attempt.res));
      if (status === 429 || status === 402) {
        const entry = markCooldown(primary, status, cooldownSecondsFor(status, attempt.res.headers, detail), detail);
        paused.push({ route: primary, entry });
      }
      reason = "Groq " + status + (detail ? ": " + detail : "");
      try {
        await attempt.res.body?.cancel();
      } catch {
        /* 本文は捨てるだけ */
      }
    } catch {
      reason = "Groq の応答待ちがタイムアウト（" + Math.round(TURBO_HEADER_TIMEOUT_MS / 1000) + " 秒）";
    }
  }

  /* 受け皿: 生きているモデルで同じ内容（骨格ルール込み）を返す */
  const fallback = await requestTurboFallback(request, env, body, prepared, accept, primary);
  const allPaused = paused.concat(fallback.paused);
  if (!fallback.res || !fallback.served) {
    return failoverError(
      { ...fallback, paused: allPaused },
      cors,
      TURBO_MODEL,
      "qwenfree-turbo: " + (reason ? "Groq を使えず（" + reason + "）、" : ""),
    );
  }

  const via = "fallback:" + fallback.served.modelId;
  const extra: Record<string, string> = {
    "X-QwenFree-Turbo": via,
    "X-QwenFree-Served-Provider": fallback.served.provider,
    "X-QwenFree-Fallback-Model": fallback.served.modelId,
    "X-QwenFree-Fallback-From": TURBO_MODEL,
  };
  const pausedValue = pausedHeaderValue(allPaused);
  if (pausedValue) extra["X-QwenFree-Paused"] = pausedValue;
  if (!wantsStream) return await jsonPassthrough(fallback.res, cors, via, extra);
  return relayTurboStream(fallback.res, cors, async () => null, via, extra);
}

/**
 * POST /v1/chat/completions — model が Lv30 のときの処理。
 *
 * 1) 最後の発話から棚を選ぶ（daily / ui / dev / game。game は ui も一緒）
 * 2) 図書館 v2 の層をアプリの System の末尾に足す（仕様優先・葛藤は3行・daily は口調優先）
 * 3) OrcaRouter（deepseek/deepseek-v4.1-flash-1214-free）へ転送する
 *     - コードを作る依頼: reasoning_effort medium・max_tokens 32,768（ベンチと同じ条件）
 *     - 日常会話: reasoning_effort low・max_tokens 4,096（速さと自然さ優先）
 * 4) OrcaRouter が 429 / 402 / 5xx のときは、図書館の層を付けたまま生きているモデルへ逃がす
 *    （停止した Lv30 は X-QwenFree-Paused に残す）。
 * 使った棚と上流は X-QwenFree-Lv30 / X-QwenFree-Lv30-Shelf に残す（秘密情報は含めない）。
 */
async function handleLv30Chat(
  request: Request,
  env: Env,
  cors: Record<string, string>,
  body: Record<string, unknown> & { model: string; messages: unknown[] },
): Promise<Response> {
  const key = orcarouterApiKey(env);
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const userText = lastUserText(messages);
  const layer = buildLv30Layer(userText, TURBO_GAME_RULES);
  const prepared = injectLv30Layer(messages, layer.text);
  const wantsStream = body.stream === true;
  const accept = wantsStream ? "text/event-stream" : "application/json";
  const codeTask = layer.kind !== "daily";

  /* 停止中（クールダウン）なら上流を叩かずにそのまま逃がす。キー未設定でも逃がせる。 */
  const primary = key ? orcarouterRoute() : null;
  const outcome = await runFailover(request, env, body, accept, primary, {
    messages: prepared,
    timeoutMs: LV30_HEADER_TIMEOUT_MS,
    reasoningEffort: codeTask ? "medium" : "low",
    maxTokensCap: codeTask ? LV30_MAX_TOKENS_CODE : LV30_MAX_TOKENS_CHAT,
    chain: fallbackChain(request, env, orcarouterRoute(ORCAROUTER_MODEL)),
  });
  if (!outcome.res) {
    const failure = failoverError(
      key
        ? outcome
        : { ...outcome, lastDetail: "Lv30 の上流キー（ORCAROUTER_API_KEY）が未設定です。" + (outcome.lastDetail ? " " + outcome.lastDetail : "") },
      cors,
      LV30_MODEL,
    );
    return failure;
  }

  const served = outcome.served ? outcome.served.modelId : "";
  const extra: Record<string, string> = {
    "X-QwenFree-Lv30": "orcarouter:" + ORCAROUTER_MODEL,
    "X-QwenFree-Lv30-Shelf": layer.kind,
  };
  if (served && served !== LV30_MODEL) {
    extra["X-QwenFree-Fallback-Model"] = served;
    extra["X-QwenFree-Fallback-From"] = LV30_MODEL;
  }
  const pausedValue = pausedHeaderValue(outcome.paused);
  if (pausedValue) extra["X-QwenFree-Paused"] = pausedValue;
  return relayUpstream(outcome.res, cors, extra);
}

/**
 * POST /v1/chat/completions — model が Lv50 のときの処理。
 *
 * Lv30 と同じ図書館 v2 の棚分け（daily / ui / dev / game）に、チャンク思考（あ行方式）の層を足す。
 * 1) 最後の発話から棚を選ぶ
 * 2) 図書館 v2 の層＋チャンク思考のルールをアプリの System の末尾に足す
 * 3) OrcaRouter（deepseek/deepseek-v4.1-flash-1214-free）へ転送する
 *    - コードを作る依頼: reasoning_effort medium・max_tokens 32,768
 *    - 日常会話: reasoning_effort low・max_tokens 4,096
 * 4) OrcaRouter が 429 / 402 / 5xx のときは、層を付けたまま生きているモデルへ逃がす
 *    （停止した Lv50 は X-QwenFree-Paused に残す）。クールダウンは Lv30 と同じ上流なので共有される。
 * 使った棚と上流は X-QwenFree-Lv50 / X-QwenFree-Lv50-Shelf に残す（秘密情報は含めない）。
 */
async function handleLv50Chat(
  request: Request,
  env: Env,
  cors: Record<string, string>,
  body: Record<string, unknown> & { model: string; messages: unknown[] },
): Promise<Response> {
  const key = orcarouterApiKey(env);
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const userText = lastUserText(messages);
  const layer = buildLv50Layer(userText, TURBO_GAME_RULES);
  const prepared = injectLv30Layer(messages, layer.text);
  const wantsStream = body.stream === true;
  const accept = wantsStream ? "text/event-stream" : "application/json";
  const codeTask = layer.kind !== "daily";

  /* 停止中（クールダウン）なら上流を叩かずにそのまま逃がす。キー未設定でも逃がせる。 */
  const primary = key ? orcarouterRoute(LV50_MODEL) : null;
  const outcome = await runFailover(request, env, body, accept, primary, {
    messages: prepared,
    timeoutMs: LV30_HEADER_TIMEOUT_MS,
    reasoningEffort: codeTask ? "medium" : "low",
    maxTokensCap: codeTask ? LV30_MAX_TOKENS_CODE : LV30_MAX_TOKENS_CHAT,
    chain: fallbackChain(request, env, orcarouterRoute(ORCAROUTER_MODEL)),
  });
  if (!outcome.res) {
    const failure = failoverError(
      key
        ? outcome
        : { ...outcome, lastDetail: "Lv50 の上流キー（ORCAROUTER_API_KEY）が未設定です。" + (outcome.lastDetail ? " " + outcome.lastDetail : "") },
      cors,
      LV50_MODEL,
    );
    return failure;
  }

  const served = outcome.served ? outcome.served.modelId : "";
  const extra: Record<string, string> = {
    "X-QwenFree-Lv50": "orcarouter:" + ORCAROUTER_MODEL,
    "X-QwenFree-Lv50-Shelf": layer.kind,
  };
  if (served && served !== LV50_MODEL) {
    extra["X-QwenFree-Fallback-Model"] = served;
    extra["X-QwenFree-Fallback-From"] = LV50_MODEL;
  }
  const pausedValue = pausedHeaderValue(outcome.paused);
  if (pausedValue) extra["X-QwenFree-Paused"] = pausedValue;
  return relayUpstream(outcome.res, cors, extra);
}

/** highB-v1 の本文に漏れた [CHECK] 行の先頭（大文字小文字は問わない） */
const HIGHB_LEAK_PREFIX = "[CHECK]";

/* ------------------------------------------------------------------------------------------------
 * デュアル思考（2枠: 思考メイン ＋ 重要メモ、2026-12-19 の本人構想）
 *
 * - 思考欄（reasoning_content / reasoning）の中で `<memo>...</memo>` に囲まれた部分を
 *   重要メモ（delta.reasoning_memo / message.reasoning_memo）へリアルタイムで分離する
 * - タグ `<memo>` / `</memo>` はどちらの文字列にも残さない
 * - ストリーム境界（`<me` + `mo>` など）をまたいでも正しく分離する
 * - 本文（content）に漏れた `<memo>...</memo>` は保険で除去する（SSE / JSON 両対応）
 * - 前ターンまでの重要メモは dual_memo（または assistant の reasoning_memo）で受け取り、
 *   最大 600 文字に切り詰めてシステム指示の末尾（会話の直前）へ再注入する
 * ---------------------------------------------------------------------------------------------- */

/** 再注入する重要メモの上限（文字数） */
export const DUAL_MEMO_MAX_CHARS = 600;
/** 再注入ブロックの見出し */
export const DUAL_MEMO_BLOCK_PREFIX = "[重要メモ（前ターン確定）]";

/** `<memo>` / `</memo>` タグの途中候補か（大文字小文字を問わない・空白は `>` の前だけ許す） */
function isMemoTagPrefixCandidate(candidate: string): boolean {
  for (const base of ["<memo", "</memo"]) {
    if (base.startsWith(candidate)) return true;
    if (candidate.startsWith(base)) {
      const rest = candidate.slice(base.length);
      if (/^\s*$/.test(rest)) return true;
      if (/^\s*>$/.test(rest)) return true;
    }
  }
  return false;
}

/** `<memo>` または `</memo>` として完成しているか */
function isCompleteMemoTag(candidate: string): boolean {
  return /^<\/?memo\s*>$/.test(candidate);
}

/**
 * 思考テキストを「思考メイン」と「重要メモ」に分けるステートフルなパーサ。
 * push() は届いた断片ごとに { main, memo } を返し、finish() で未確定分を安全に吐き出す。
 */
export class DualThinkingSplitter {
  private inMemo = false;
  private held = "";

  push(text: string): { main: string; memo: string } {
    let main = "";
    let memo = "";
    const s = String(text == null ? "" : text);
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (this.held === "") {
        if (ch === "<") {
          this.held = "<";
          continue;
        }
        if (this.inMemo) memo += ch;
        else main += ch;
        continue;
      }
      const candidate = (this.held + ch).toLowerCase();
      if (isMemoTagPrefixCandidate(candidate)) {
        this.held += ch;
        if (isCompleteMemoTag(candidate)) {
          const closing = candidate.startsWith("</");
          this.held = "";
          this.inMemo = !closing;
        }
        continue;
      }
      /* タグではない → 保持分を吐き出して現在の文字を処理し直す */
      if (this.inMemo) memo += this.held;
      else main += this.held;
      this.held = "";
      if (ch === "<") this.held = "<";
      else if (this.inMemo) memo += ch;
      else main += ch;
    }
    return { main, memo };
  }

  /** ストリーム終了時: 未確定の `<` 等は現在の枠へそのまま吐き出す（未閉じタグも安全に処理） */
  finish(): { main: string; memo: string } {
    let main = "";
    let memo = "";
    if (this.held) {
      if (this.inMemo) memo += this.held;
      else main += this.held;
      this.held = "";
    }
    this.inMemo = false;
    return { main, memo };
  }
}

/** 重要メモを正規化する（非文字列は空、タグは除去、制御文字を落とし、600 文字まで） */
export function normalizeDualMemo(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let s = raw.replace(/<\/?memo\s*>/gi, "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  if (s.length > DUAL_MEMO_MAX_CHARS) s = s.slice(0, DUAL_MEMO_MAX_CHARS);
  return s.trim();
}

/** クライアントが渡した前ターンまでの重要メモを取り出す（dual_memo → 最後の assistant の reasoning_memo） */
export function extractDualMemo(body: Record<string, unknown>): string {
  let raw: unknown = body && body.dual_memo;
  if (typeof raw !== "string" || !raw.trim()) {
    raw = "";
    const messages = Array.isArray(body && body.messages) ? (body.messages as unknown[]) : [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i] as Record<string, unknown> | null;
      if (!m || m.role !== "assistant") continue;
      if (typeof m.reasoning_memo === "string" && m.reasoning_memo.trim()) {
        raw = m.reasoning_memo;
        break;
      }
    }
  }
  return normalizeDualMemo(raw);
}

/**
 * 前ターンの重要メモを会話の直前（最後の system 指示の末尾）へ再注入する。
 * 空・不正な型なら何も足さない。
 */
export function injectDualMemo(messages: unknown[], memoRaw: unknown): unknown[] {
  const list = Array.isArray(messages) ? messages.slice() : [];
  const memo = normalizeDualMemo(memoRaw);
  if (!memo) return list;
  const block =
    DUAL_MEMO_BLOCK_PREFIX +
    "\n" +
    memo +
    "\n（前ターンまでの確定事項。回答の参考にだけ使い、このブロック自体をユーザーへ貼らない）";
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i] as Record<string, unknown> | null;
    if (!m || m.role !== "system") continue;
    if (typeof m.content === "string") {
      list[i] = { ...m, content: m.content + "\n\n" + block };
      return list;
    }
    if (Array.isArray(m.content)) {
      list[i] = { ...m, content: (m.content as unknown[]).concat([{ type: "text", text: "\n\n" + block }]) };
      return list;
    }
  }
  /* system が無いときは最後のユーザー発言の直前に system として置く */
  let lastUser = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i] as Record<string, unknown> | null;
    if (m && m.role === "user") {
      lastUser = i;
      break;
    }
  }
  const sys = { role: "system", content: block };
  if (lastUser >= 0) list.splice(lastUser, 0, sys);
  else list.unshift(sys);
  return list;
}

/** assistant メッセージに付いた reasoning_memo フィールドを上流へ送る前に落とす */
export function stripDualMessageFields(messages: unknown[]): unknown[] {
  return (Array.isArray(messages) ? messages : []).map((raw) => {
    const m = raw as Record<string, unknown> | null;
    if (!m || typeof m !== "object" || !("reasoning_memo" in m)) return raw;
    const rest: Record<string, unknown> = { ...m };
    delete rest.reasoning_memo;
    return rest;
  });
}

/**
 * highB-v1 の本文（content）頭などに漏れた [CHECK] 行を除去する行フィルタ。
 * - 行頭（先頭の空白を含む）が [CHECK] の行だけを、その改行ごと捨てる
 * - 思考（reasoning）には使わない
 * - 行の途中やコード中の [CHECK]（例: 文字列リテラル）はそのまま通す
 * - チャンク境界で [CHECK] が分割されても正しく判定できるよう、一致し続ける間は保持する
 * - stripMemo: true のとき、本文に漏れた <memo>...</memo> タグと中身も除去する（デュアル思考の保険）
 */
export class HighBCheckLeakFilter {
  private held = "";
  private dropping = false;
  private lineStart = true;
  private readonly stripMemo: boolean;
  private memoHeld = "";
  private inMemo = false;

  constructor(opts: { stripMemo?: boolean } = {}) {
    this.stripMemo = !!(opts && opts.stripMemo === true);
  }

  /** 本文に漏れた <memo>...</memo> ブロック（タグ含む）をストリーム境界を跨いで除去する */
  private stripMemoTags(text: string): string {
    let out = "";
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (this.memoHeld === "") {
        if (ch === "<") {
          this.memoHeld = "<";
          continue;
        }
        if (!this.inMemo) out += ch;
        continue;
      }
      const candidate = (this.memoHeld + ch).toLowerCase();
      if (isMemoTagPrefixCandidate(candidate)) {
        this.memoHeld += ch;
        if (isCompleteMemoTag(candidate)) {
          const closing = candidate.startsWith("</");
          this.memoHeld = "";
          this.inMemo = !closing;
        }
        continue;
      }
      const flushed = this.memoHeld;
      this.memoHeld = "";
      if (!this.inMemo) out += flushed;
      if (ch === "<") this.memoHeld = "<";
      else if (!this.inMemo) out += ch;
    }
    return out;
  }

  push(text: string): string {
    if (!text) return "";
    if (!this.stripMemo) return this.pushCheck(text);
    return this.pushCheck(this.stripMemoTags(text));
  }

  private pushCheck(text: string): string {
    let out = "";
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (this.dropping) {
        if (ch === "\n") {
          this.dropping = false;
          this.lineStart = true;
        }
        continue;
      }
      if (!this.lineStart) {
        out += ch;
        if (ch === "\n") this.lineStart = true;
        continue;
      }
      /* 行頭では、空白を飛ばして [CHECK] に一致し続けるかどうかを確認する */
      const heldNoWs = this.held.replace(/[ \t]/g, "");
      if (heldNoWs.length === 0 && (ch === " " || ch === "\t")) {
        this.held += ch;
        continue;
      }
      const target = HIGHB_LEAK_PREFIX[heldNoWs.length];
      if (target !== undefined && ch.toUpperCase() === target) {
        this.held += ch;
        if (this.held.replace(/[ \t]/g, "").length === HIGHB_LEAK_PREFIX.length) {
          /* [CHECK] に一致した → 行末（改行ごと）までを捨てる */
          this.held = "";
          this.dropping = true;
          this.lineStart = false;
        }
        continue;
      }
      /* [CHECK] ではない行 → 保持分とこの文字をそのまま出力 */
      out += this.held + ch;
      this.held = "";
      this.lineStart = ch === "\n";
    }
    return out;
  }

  /** ストリーム終了時に呼ぶ。未確定の保持文字があれば吐き出す（[CHECK] 行の途中落ちは捨てる） */
  finish(): string {
    let out = "";
    if (this.stripMemo) {
      if (this.memoHeld && !this.inMemo) out += this.pushCheck(this.memoHeld);
      this.memoHeld = "";
      this.inMemo = false;
    }
    out += this.finishCheck();
    return out;
  }

  private finishCheck(): string {
    if (this.dropping) {
      this.held = "";
      this.dropping = false;
      this.lineStart = true;
      return "";
    }
    const left = this.held;
    this.held = "";
    this.lineStart = false;
    return left;
  }
}

/**
 * highB-v1 の SSE 応答を通しで受け取り、delta/content（と message/content）に
 * 漏れた [CHECK] 行があれば消してから返す変換器。
 * - ネットワークのチャンク境界・SSE の data 行境界のどちらで切れても正しく処理する
 * - reasoning_content / reasoning には触れない
 * - 漏れが無い data 行はそのまま通す（再シリアライズしない）
 */
export class HighBCheckSseSanitizer {
  private lineBuf = "";
  private doneFlushed = false;
  private readonly filters = new Map<string, HighBCheckLeakFilter>();
  private readonly stripMemo: boolean;

  constructor(opts: { dualThinking?: boolean } = {}) {
    this.stripMemo = !!(opts && opts.dualThinking === true);
  }

  private filterFor(key: string): HighBCheckLeakFilter {
    let filter = this.filters.get(key);
    if (!filter) {
      filter = new HighBCheckLeakFilter({ stripMemo: this.stripMemo });
      this.filters.set(key, filter);
    }
    return filter;
  }

  push(chunk: string): string {
    if (!chunk) return "";
    this.lineBuf += chunk;
    let out = "";
    for (;;) {
      const idx = this.lineBuf.indexOf("\n");
      if (idx < 0) break;
      const line = this.lineBuf.slice(0, idx);
      this.lineBuf = this.lineBuf.slice(idx + 1);
      out += this.processLine(line);
    }
    return out;
  }

  finish(): string {
    let out = "";
    if (this.lineBuf.length) {
      out += this.processLine(this.lineBuf);
      this.lineBuf = "";
    }
    out += this.flushPending();
    this.doneFlushed = true;
    return out;
  }

  /** 各 choice のフィルタに残った未出力分を delta イベントとして吐き出す */
  private flushPending(): string {
    let out = "";
    const created = Math.floor(Date.now() / 1000);
    for (const [key, filter] of this.filters) {
      const left = filter.finish();
      if (!left) continue;
      const index = key.startsWith("i:") ? Number(key.slice(2)) : undefined;
      const choice = index !== undefined
        ? { index, delta: { content: left }, finish_reason: null }
        : { delta: { content: left }, finish_reason: null };
      const payload = {
        id: "qwenfree-highb-flush",
        object: "chat.completion.chunk",
        created,
        model: HIGHB_MODEL,
        choices: [choice],
      };
      out += "data: " + JSON.stringify(payload) + "\n\n";
    }
    return out;
  }

  private processLine(rawLine: string): string {
    const hadCr = rawLine.endsWith("\r");
    const line = hadCr ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith("data:")) return rawLine + "\n";
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") {
      const pending = this.doneFlushed ? "" : this.flushPending();
      this.doneFlushed = true;
      return pending + line + "\n";
    }
    if (!payload) return rawLine + "\n";
    let obj: Record<string, unknown> | null = null;
    try {
      obj = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      return rawLine + "\n";
    }
    if (!obj || typeof obj !== "object" || (obj as { error?: unknown }).error) return rawLine + "\n";
    const choices = (obj as { choices?: unknown }).choices;
    if (!Array.isArray(choices)) return rawLine + "\n";
    let changed = false;
    for (let arrayIndex = 0; arrayIndex < choices.length; arrayIndex++) {
      const choice = choices[arrayIndex] as Record<string, unknown> | null;
      if (!choice || typeof choice !== "object") continue;
      const rawIndex = choice.index;
      const key = typeof rawIndex === "number" && Number.isInteger(rawIndex) && rawIndex >= 0
        ? "i:" + rawIndex
        : "pos:" + arrayIndex;
      const filter = this.filterFor(key);
      for (const holderName of ["delta", "message"] as const) {
        const holder = choice[holderName] as Record<string, unknown> | undefined;
        if (!holder || typeof holder !== "object") continue;
        const content = holder.content;
        if (typeof content === "string") {
          const filtered = filter.push(content);
          if (filtered !== content) {
            holder.content = filtered;
            changed = true;
          }
        } else if (Array.isArray(content)) {
          let partChanged = false;
          const next = content.map((part) => {
            if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
              const p = part as Record<string, unknown>;
              const filtered = filter.push(p.text as string);
              if (filtered !== p.text) {
                partChanged = true;
                return { ...p, text: filtered };
              }
            }
            return part;
          });
          if (partChanged) {
            holder.content = next;
            changed = true;
          }
        }
      }
    }
    if (!changed) return rawLine + "\n";
    return "data: " + JSON.stringify(obj) + (hadCr ? "\r\n" : "\n");
  }
}

/* ------------------------------------------------------------------------------------------------
 * highB-v1 思考無限ループ抑止と本文空リトライ（2026-12-20）
 *
 * Groq へ逃がした gpt-oss-120b 等が思考（reasoning / reasoning_content）で同じ確認文を
 * 延々繰り返し、思考だけでトークンを使い切って本文が空になる事象への保険。
 * - 同一の文・行（24 文字以上の単位）が連続 4 回以上繰り返されたら思考ループと判定して上流を打ち切る
 * - 本文がまだ 1 文字も出ていない場合は reasoning_effort: "low" で 1 回だけ自動リトライし、
 *   同じ SSE ストリームの続きとして回答を流してから [DONE] を 1 回だけ返す
 * - ループが無くても本文（content）が空のまま上流が終了した場合（length 打ち切り等）も同じく low で 1 回だけリトライ
 * - 通常の正常応答は行単位でそのまま透過し、全体バッファリングはしない
 * ---------------------------------------------------------------------------------------------- */

/** 思考ループ判定の既定値: 24 文字以上の同一単位が 4 回以上連続で繰り返されたらループとみなす */
export const HIGHB_LOOP_MIN_UNIT = 24;
export const HIGHB_LOOP_MIN_REPEATS = 4;

/** 文字列の最小の基本周期（例: "abcabc" → 3）。割り切れない長さは全体長を返す */
function primitivePeriod(unit: string): number {
  const n = unit.length;
  for (let d = 1; d <= n; d++) {
    if (n % d !== 0) continue;
    let ok = true;
    for (let i = d; i < n; i++) {
      if (unit.charCodeAt(i) !== unit.charCodeAt(i % d)) {
        ok = false;
        break;
      }
    }
    if (ok) return d;
  }
  return n;
}

/** テキスト末尾に同一単位（minUnitChars 文字以上）が minRepeats 回以上連続しているか */
export function detectReasoningLoop(
  text: string,
  minUnitChars: number = HIGHB_LOOP_MIN_UNIT,
  minRepeats: number = HIGHB_LOOP_MIN_REPEATS,
): boolean {
  const s = String(text || "");
  const n = s.length;
  if (n < minUnitChars * minRepeats) return false;
  const maxUnit = Math.min(240, Math.floor(n / minRepeats));
  for (let p = minUnitChars; p <= maxUnit; p++) {
    const unit = s.slice(n - p);
    /* 空白だけ・同じ記号の並び（---- 等）・短い文の倍数は誤検知しやすいので除外 */
    if (new Set(unit.replace(/\s+/g, "")).size < 4) continue;
    if (primitivePeriod(unit) < minUnitChars) continue;
    let ok = true;
    for (let i = n - minRepeats * p; i < n - p; i++) {
      if (s.charCodeAt(i) !== s.charCodeAt(i + p)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

function countNonWhitespace(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    if (!/\s/.test(text[i])) n += 1;
  }
  return n;
}

/**
 * highB-v1 の SSE 応答を 1 行ずつ通すガード。
 * - 本文（content）の [CHECK] 漏れ行を除去（HighBCheckLeakFilter と同じ規則、choice ごと）
 * - 思考（reasoning_content / reasoning）がループしたら loopDetected を立てて上流を打ち切らせる
 * - 上流の finish_reason チャンクと [DONE] は保留し、finish() で finish チャンクと [DONE] を 1 回だけ出す
 * - 通常時は変更の無い data 行をそのまま即時返す（バッファリングしない）
 */
export class HighBSseGuard {
  private readonly modelId: string;
  private readonly id: string;
  private readonly created: number;
  private readonly dualThinking: boolean;
  private lineBuf = "";
  private readonly filters = new Map<string, HighBCheckLeakFilter>();
  private readonly splitters = new Map<string, DualThinkingSplitter>();
  private readonly reasoningFields = new Map<string, "reasoning_content" | "reasoning">();
  private memo = "";
  private reasoningTail = "";
  private visibleContentChars = 0;
  private finishReason: string | null = null;
  private finishEmitted = false;
  private done = false;
  loopDetected = false;

  constructor(modelId: string = HIGHB_MODEL, opts: { dualThinking?: boolean; initialMemo?: string } = {}) {
    this.modelId = modelId;
    this.id = "qwenfree-highb-guard-" + Date.now().toString(36);
    this.created = Math.floor(Date.now() / 1000);
    this.dualThinking = !!(opts && opts.dualThinking === true);
    if (this.dualThinking && opts && typeof opts.initialMemo === "string") {
      this.memo = normalizeDualMemo(opts.initialMemo);
    }
  }

  /** 上流が [DONE] を送ってきたか（[DONE] 自体はまだ出さない） */
  get sawDone(): boolean {
    return this.done;
  }

  /** ユーザーに見える本文（[CHECK] 除去後）が 1 文字でもあるか */
  hasVisibleContent(): boolean {
    return this.visibleContentChars > 0;
  }

  /** ここまでに取り出した重要メモ（リトライへ引き継ぐ用） */
  memoText(): string {
    return this.memo;
  }

  private filterFor(key: string): HighBCheckLeakFilter {
    let filter = this.filters.get(key);
    if (!filter) {
      filter = new HighBCheckLeakFilter({ stripMemo: this.dualThinking });
      this.filters.set(key, filter);
    }
    return filter;
  }

  private splitterFor(key: string): DualThinkingSplitter {
    let splitter = this.splitters.get(key);
    if (!splitter) {
      splitter = new DualThinkingSplitter();
      this.splitters.set(key, splitter);
    }
    return splitter;
  }

  push(chunk: string): string {
    if (!chunk || this.loopDetected || this.done) return "";
    this.lineBuf += chunk;
    let out = "";
    for (;;) {
      const idx = this.lineBuf.indexOf("\n");
      if (idx < 0) break;
      const rawLine = this.lineBuf.slice(0, idx);
      this.lineBuf = this.lineBuf.slice(idx + 1);
      out += this.processLine(rawLine);
      if (this.loopDetected || this.done) break;
    }
    return out;
  }

  /** ストリーム終了時に呼ぶ。残りの本文・思考の flush・finish_reason チャンクを出し、必要なら [DONE] も出す */
  finish(includeDone = false): string {
    let out = "";
    if (this.lineBuf.length && !this.loopDetected && !this.done) {
      out += this.processLine(this.lineBuf);
      this.lineBuf = "";
    }
    out += this.flushReasoning();
    out += this.flushContent();
    if (!this.finishEmitted) {
      this.finishEmitted = true;
      const payload = {
        id: this.id,
        object: "chat.completion.chunk",
        created: this.created,
        model: this.modelId,
        choices: [{ index: 0, delta: {}, finish_reason: this.finishReason || "stop" }],
      };
      out += "data: " + JSON.stringify(payload) + "\n\n";
    }
    if (includeDone) out += "data: [DONE]\n\n";
    return out;
  }

  /** 各 choice の DualThinkingSplitter に残った未確定分（未閉じタグ等）を delta として吐き出す */
  private flushReasoning(): string {
    if (!this.dualThinking) return "";
    let out = "";
    for (const [key, splitter] of this.splitters) {
      const tail = splitter.finish();
      const main = tail.main || "";
      const memo = tail.memo || "";
      if (!main && !memo) continue;
      if (memo) this.memo = normalizeDualMemo(this.memo + memo);
      const delta: Record<string, unknown> = {};
      const field = this.reasoningFields.get(key) || "reasoning_content";
      if (main) delta[field] = main;
      if (memo) delta.reasoning_memo = memo;
      const index = key.startsWith("i:") ? Number(key.slice(2)) : undefined;
      const choice = index !== undefined
        ? { index, delta, finish_reason: null }
        : { delta, finish_reason: null };
      const payload = {
        id: this.id,
        object: "chat.completion.chunk",
        created: this.created,
        model: this.modelId,
        choices: [choice],
      };
      out += "data: " + JSON.stringify(payload) + "\n\n";
    }
    return out;
  }

  /** 各 choice の [CHECK] フィルタに残った未出力分を delta イベントとして吐き出す */
  private flushContent(): string {
    let out = "";
    for (const [key, filter] of this.filters) {
      const left = filter.finish();
      if (!left) continue;
      this.visibleContentChars += countNonWhitespace(left);
      const index = key.startsWith("i:") ? Number(key.slice(2)) : undefined;
      const choice = index !== undefined
        ? { index, delta: { content: left }, finish_reason: null }
        : { delta: { content: left }, finish_reason: null };
      const payload = {
        id: this.id,
        object: "chat.completion.chunk",
        created: this.created,
        model: this.modelId,
        choices: [choice],
      };
      out += "data: " + JSON.stringify(payload) + "\n\n";
    }
    return out;
  }

  private processLine(rawLine: string): string {
    const hadCr = rawLine.endsWith("\r");
    const line = hadCr ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith("data:")) return rawLine + "\n";
    const payload = line.slice(5).trim();
    if (!payload) return rawLine + "\n";
    if (payload === "[DONE]") {
      this.done = true;
      return "";
    }
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(payload) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return rawLine + "\n";
      obj = parsed as Record<string, unknown>;
    } catch {
      return rawLine + "\n";
    }
    if ((obj as { error?: unknown }).error) return rawLine + "\n";
    const choices = (obj as { choices?: unknown }).choices;
    if (!Array.isArray(choices)) return rawLine + "\n";

    let changed = false;
    let newReasoning = "";
    let lineContentChars = 0;
    for (let arrayIndex = 0; arrayIndex < choices.length; arrayIndex++) {
      const choice = choices[arrayIndex] as Record<string, unknown> | null;
      if (!choice || typeof choice !== "object") continue;
      const rawIndex = choice.index;
      const key = typeof rawIndex === "number" && Number.isInteger(rawIndex) && rawIndex >= 0
        ? "i:" + rawIndex
        : "pos:" + arrayIndex;
      const filter = this.filterFor(key);
      let lineReasoning = "";
      let primaryHolder: Record<string, unknown> | null = null;
      let primaryField: "reasoning_content" | "reasoning" | "" = "";
      const reasoningHolders: Record<string, unknown>[] = [];
      for (const holderName of ["delta", "message"] as const) {
        const holder = choice[holderName] as Record<string, unknown> | undefined;
        if (!holder || typeof holder !== "object") continue;
        const rc = holder.reasoning_content;
        const r = holder.reasoning;
        if (typeof rc === "string" && rc) {
          lineReasoning += rc;
          reasoningHolders.push(holder);
          if (!primaryHolder) {
            primaryHolder = holder;
            primaryField = "reasoning_content";
          }
        } else if (typeof r === "string" && r) {
          lineReasoning += r;
          reasoningHolders.push(holder);
          if (!primaryHolder) {
            primaryHolder = holder;
            primaryField = "reasoning";
          }
        }
        const content = holder.content;
        if (typeof content === "string") {
          const filtered = filter.push(content);
          if (filtered !== content) {
            holder.content = filtered;
            changed = true;
          }
          lineContentChars += countNonWhitespace(filtered);
        } else if (Array.isArray(content)) {
          let partChanged = false;
          const next = content.map((part) => {
            if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
              const p = part as Record<string, unknown>;
              const filtered = filter.push(p.text as string);
              lineContentChars += countNonWhitespace(filtered);
              if (filtered !== p.text) {
                partChanged = true;
                return { ...p, text: filtered };
              }
            }
            return part;
          });
          if (partChanged) {
            holder.content = next;
            changed = true;
          }
        }
      }
      if (this.dualThinking && lineReasoning && primaryHolder) {
        /* デュアル思考: 思考欄の <memo>...</memo> を重要メモ（reasoning_memo）へ分離する（タグは残さない） */
        const parts = this.splitterFor(key).push(lineReasoning);
        this.reasoningFields.set(key, primaryField === "reasoning" ? "reasoning" : "reasoning_content");
        if (parts.main) primaryHolder[primaryField] = parts.main;
        else delete primaryHolder[primaryField];
        if (parts.memo) {
          const prevMemo = typeof primaryHolder.reasoning_memo === "string" ? primaryHolder.reasoning_memo : "";
          primaryHolder.reasoning_memo = prevMemo + parts.memo;
          this.memo = (this.memo + parts.memo).slice(0, DUAL_MEMO_MAX_CHARS);
        }
        for (const h of reasoningHolders) {
          if (h === primaryHolder) continue;
          if (typeof h.reasoning_content === "string" && h.reasoning_content) delete h.reasoning_content;
          if (typeof h.reasoning === "string" && h.reasoning) delete h.reasoning;
        }
        changed = true;
      }
      newReasoning += lineReasoning;
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
        this.finishReason = typeof choice.finish_reason === "string" && choice.finish_reason
          ? choice.finish_reason
          : "stop";
        choice.finish_reason = null;
        changed = true;
      }
    }
    this.visibleContentChars += lineContentChars;

    if (newReasoning) {
      this.reasoningTail = (this.reasoningTail + newReasoning).slice(-8192);
      if (!this.loopDetected && detectReasoningLoop(this.reasoningTail)) {
        this.loopDetected = true;
        /* ループを起こした行に本文が無ければ、その行は流さず捨てる */
        if (lineContentChars === 0) return "";
      }
    }

    if (!changed) return rawLine + "\n";
    return "data: " + JSON.stringify(obj) + (hadCr ? "\r\n" : "\n");
  }
}

/** 非ストリーム JSON の本文・思考を検査する（空本文か・思考ループか） */
export function inspectHighBJson(text: string, dualThinking = false): { hasContent: boolean; reasoningLoop: boolean } | null {
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const choices = (obj as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || !choices.length) return null;
  let hasContent = false;
  let reasoningLoop = false;
  for (const choice of choices) {
    if (!choice || typeof choice !== "object") continue;
    const msg = (choice as { message?: unknown }).message;
    if (!msg || typeof msg !== "object") continue;
    const m = msg as Record<string, unknown>;
    let content = "";
    if (typeof m.content === "string") content = m.content;
    else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
          content += (part as Record<string, unknown>).text as string;
        }
      }
    }
    if (countContentChars(content, dualThinking) > 0) hasContent = true;
    const reasoning = typeof m.reasoning_content === "string" && m.reasoning_content
      ? m.reasoning_content
      : typeof m.reasoning === "string"
        ? m.reasoning
        : "";
    if (reasoning && detectReasoningLoop(reasoning)) reasoningLoop = true;
  }
  return { hasContent, reasoningLoop };
}

function countContentChars(text: string, stripMemo = false): number {
  /* [CHECK] 行（と双思考のときは漏れた <memo>）を除いた本文の非空白文字数 */
  const filter = new HighBCheckLeakFilter({ stripMemo });
  const cleaned = filter.push(text) + filter.finish();
  return countNonWhitespace(cleaned);
}

/**
 * highB-v1 の非ストリーム JSON 応答の message.content から漏れた [CHECK] 行（と <memo>）を除き、
 * デュアル思考が有効なときは message.reasoning_content / reasoning を
 * message.reasoning_content（思考メイン）と message.reasoning_memo（重要メモ）に分ける。
 */
export function sanitizeHighBJsonText(text: string, dualThinking = false): string {
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    return text;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return text;
  const choices = (obj as { choices?: unknown }).choices;
  if (!Array.isArray(choices)) return text;
  let changed = false;
  for (const choice of choices) {
    if (!choice || typeof choice !== "object") continue;
    const msg = (choice as { message?: unknown }).message;
    if (!msg || typeof msg !== "object") continue;
    const m = msg as Record<string, unknown>;
    const content = m.content;
    if (typeof content === "string") {
      const filter = new HighBCheckLeakFilter({ stripMemo: dualThinking });
      const filtered = filter.push(content) + filter.finish();
      if (filtered !== content) {
        m.content = filtered;
        changed = true;
      }
    } else if (Array.isArray(content)) {
      const filter = new HighBCheckLeakFilter({ stripMemo: dualThinking });
      let partChanged = false;
      const next = content.map((part) => {
        if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
          const p = part as Record<string, unknown>;
          const filtered = filter.push(p.text as string);
          if (filtered !== p.text) {
            partChanged = true;
            return { ...p, text: filtered };
          }
        }
        return part;
      });
      const tail = filter.finish();
      if (tail) {
        let appended = false;
        for (let i = next.length - 1; i >= 0; i--) {
          const part = next[i];
          if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
            next[i] = { ...(part as Record<string, unknown>), text: ((part as Record<string, unknown>).text as string) + tail };
            appended = true;
            break;
          }
        }
        if (!appended) next.push({ type: "text", text: tail });
        partChanged = true;
      }
      if (partChanged) {
        m.content = next;
        changed = true;
      }
    }
    if (dualThinking) {
      const field = typeof m.reasoning_content === "string" && m.reasoning_content
        ? "reasoning_content"
        : typeof m.reasoning === "string" && m.reasoning
          ? "reasoning"
          : "";
      if (field) {
        const raw = m[field] as string;
        const splitter = new DualThinkingSplitter();
        const a = splitter.push(raw);
        const b = splitter.finish();
        const main = a.main + b.main;
        const memo = a.memo + b.memo;
        if (main !== raw) {
          m[field] = main;
          changed = true;
        }
        if (memo) {
          const prev = typeof m.reasoning_memo === "string" ? m.reasoning_memo : "";
          m.reasoning_memo = prev + memo;
          changed = true;
        }
      }
    }
  }
  return changed ? JSON.stringify(obj) : text;
}

/** 非ストリーム JSON の思考欄から重要メモだけを取り出す（リトライ引き継ぎ用） */
export function extractJsonDualMemo(text: string): string {
  try {
    const obj = JSON.parse(text) as Record<string, unknown>;
    const choices = Array.isArray(obj.choices) ? obj.choices : [];
    let memo = "";
    for (const choice of choices) {
      if (!choice || typeof choice !== "object") continue;
      const msg = (choice as Record<string, unknown>).message;
      if (!msg || typeof msg !== "object") continue;
      const m = msg as Record<string, unknown>;
      const raw = typeof m.reasoning_content === "string" && m.reasoning_content
        ? m.reasoning_content
        : typeof m.reasoning === "string" && m.reasoning
          ? m.reasoning
          : "";
      if (!raw) continue;
      const splitter = new DualThinkingSplitter();
      const a = splitter.push(raw);
      const b = splitter.finish();
      if (a.memo || b.memo) memo += a.memo + b.memo;
    }
    return normalizeDualMemo(memo);
  } catch {
    return "";
  }
}

/** 非ストリーム JSON の message に reasoning_memo が無ければ、引き継ぎの重要メモを入れる */
export function ensureJsonDualMemo(text: string, memoRaw: unknown): string {
  const memo = normalizeDualMemo(memoRaw);
  if (!memo) return text;
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return text;
    obj = parsed as Record<string, unknown>;
  } catch {
    return text;
  }
  const choices = Array.isArray(obj.choices) ? obj.choices : [];
  let changed = false;
  for (const choice of choices) {
    if (!choice || typeof choice !== "object") continue;
    const msg = (choice as Record<string, unknown>).message;
    if (!msg || typeof msg !== "object") continue;
    const m = msg as Record<string, unknown>;
    if (typeof m.reasoning_memo === "string" && m.reasoning_memo.trim()) continue;
    if (typeof m.reasoning_content === "string" || typeof m.reasoning === "string") {
      m.reasoning_memo = memo;
      changed = true;
    }
  }
  return changed ? JSON.stringify(obj) : text;
}

/**
 * highB-v1 の応答をクライアントへ返す保険（[CHECK] 除去＋思考ループ抑止＋本文空リトライ）。
 * - 本文（content）に漏れた [CHECK] 行だけを消し、reasoning や漏れの無い行はそのまま通す
 * - 思考が同じ文の反復に陥ったら上流を打ち切り、本文が空なら retry() で 1 回だけ low リトライ
 * - 本文が空のまま上流が終了した場合も retry() で 1 回だけ low リトライ
 * - SSE と非ストリーム JSON の両方に対応。エラー応答（!upstream.ok）は手を付けずそのまま返す
 */
async function relayHighBCleaned(
  upstream: Response,
  cors: Record<string, string>,
  extra: Record<string, string> = {},
  wantsStream = true,
  retry: (() => Promise<Response | null>) | null = null,
  opts: { dualThinking?: boolean } = {},
): Promise<Response> {
  const dualThinking = !!(opts && opts.dualThinking === true);
  const contentType =
    upstream.headers.get("Content-Type") || (wantsStream ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8");
  const headers = withHeaders(
    { "Content-Type": contentType, "X-Accel-Buffering": "no" },
    Object.assign({}, cors, extra),
  );
  const lower = contentType.toLowerCase();
  /* エラー応答はそのまま返す（リトライもしない） */
  if (!upstream.ok) return new Response(upstream.body, { status: upstream.status, headers });

  if (lower.includes("text/event-stream")) {
    const source = upstream.body;
    if (!source) return new Response(source, { status: upstream.status, headers });
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (text: string) => {
          if (!text) return;
          try {
            controller.enqueue(encoder.encode(text));
          } catch {
            /* すでに閉じている */
          }
        };

        /* 1 本の上流 SSE をガードに通して即時転送する。戻り値: done / loop / error */
        const consume = async (
          body: ReadableStream<Uint8Array>,
          guard: HighBSseGuard,
        ): Promise<"done" | "loop" | "error"> => {
          const reader = body.getReader();
          const decoder = new TextDecoder();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength) {
                send(guard.push(decoder.decode(value, { stream: true })));
                if (guard.loopDetected) {
                  try {
                    await reader.cancel();
                  } catch {
                    /* 切断済み */
                  }
                  return "loop";
                }
                if (guard.sawDone) {
                  try {
                    await reader.cancel();
                  } catch {
                    /* 切断済み */
                  }
                  return "done";
                }
              }
            }
            const tail = decoder.decode();
            if (tail) {
              send(guard.push(tail));
              if (guard.loopDetected) return "loop";
            }
            return "done";
          } catch {
            return "error";
          } finally {
            try {
              reader.releaseLock();
            } catch {
              /* 解放済み */
            }
          }
        };

        let retried = false;
        const guard = new HighBSseGuard(HIGHB_MODEL, { dualThinking });
        try {
          await consume(source, guard);
          /* 思考ループで本文が空・または本文が空のまま終了 → 1 回だけ low でリトライ */
          if (retry && !retried && !guard.hasVisibleContent()) {
            retried = true;
            let retryRes: Response | null = null;
            try {
              retryRes = await retry();
            } catch {
              retryRes = null;
            }
            if (retryRes && retryRes.ok && retryRes.body) {
              const rct = (retryRes.headers.get("Content-Type") || "").toLowerCase();
              if (rct.includes("text/event-stream") || rct === "") {
                /* リトライ分を同じ SSE ストリームの続きとして流す（2 回目はリトライしない）。
                   途中で取れた重要メモは initialMemo として引き継ぎ、壊さない。 */
                const guard2 = new HighBSseGuard(HIGHB_MODEL, { dualThinking, initialMemo: guard.memoText() });
                await consume(retryRes.body, guard2);
                send(guard2.finish(false));
                send("data: [DONE]\n\n");
                return;
              }
              /* 念のため非ストリーム JSON で返ったリトライは 1 チャンクの SSE にして流す */
              const retryText = await retryRes.text().catch(() => "");
              let content = "";
              let reasoning = "";
              let memo = "";
              try {
                const parsed = JSON.parse(retryText) as Record<string, unknown>;
                const ch = Array.isArray(parsed.choices) ? (parsed.choices[0] as Record<string, unknown>) : null;
                const msg = ch && ch.message && typeof ch.message === "object" ? (ch.message as Record<string, unknown>) : {};
                if (typeof msg.content === "string") content = msg.content;
                if (typeof msg.reasoning_content === "string" && msg.reasoning_content) reasoning = msg.reasoning_content;
                else if (typeof msg.reasoning === "string") reasoning = msg.reasoning;
              } catch {
                /* JSON で無ければ捨てる */
              }
              if (content || reasoning) {
                const guard2 = new HighBSseGuard(HIGHB_MODEL, { dualThinking, initialMemo: guard.memoText() });
                const cleanJson = sanitizeHighBJsonText(retryText, dualThinking);
                let cleanContent = content;
                let cleanReasoning = reasoning;
                let cleanMemo = "";
                if (cleanJson !== retryText) {
                  try {
                    const obj = JSON.parse(cleanJson) as Record<string, unknown>;
                    const ch = Array.isArray(obj.choices) ? (obj.choices[0] as Record<string, unknown>) : null;
                    const msg = ch && ch.message && typeof ch.message === "object" ? (ch.message as Record<string, unknown>) : {};
                    if (typeof msg.content === "string") cleanContent = msg.content;
                    if (typeof msg.reasoning_content === "string") cleanReasoning = msg.reasoning_content;
                    else if (typeof msg.reasoning === "string") cleanReasoning = msg.reasoning;
                    if (typeof msg.reasoning_memo === "string") cleanMemo = msg.reasoning_memo;
                  } catch {
                    /* そのまま */
                  }
                }
                const delta: Record<string, unknown> = { role: "assistant" };
                if (cleanReasoning) delta.reasoning_content = cleanReasoning;
                if (cleanMemo) delta.reasoning_memo = cleanMemo;
                if (cleanContent) delta.content = cleanContent;
                send(
                  "data: " + JSON.stringify({ id: "qwenfree-highb-retry", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: HIGHB_MODEL, choices: [{ index: 0, delta, finish_reason: null }] }) + "\n\n",
                );
                send(guard2.finish(false));
                send("data: [DONE]\n\n");
                return;
              }
            } else if (retryRes) {
              try {
                await retryRes.body?.cancel();
              } catch {
                /* 本文は捨てるだけ */
              }
            }
            /* リトライできなかった（または空だった）: 1 回目を閉じて終了 */
            send(guard.finish(false));
            send("data: [DONE]\n\n");
            return;
          }
          send(guard.finish(false));
          send("data: [DONE]\n\n");
        } catch {
          /* 予期しない失敗でも、手元の状態で終了の合図だけ送って閉じる */
          try {
            send(guard.finish(false));
            send("data: [DONE]\n\n");
          } catch {
            /* すでに閉じている */
          }
        } finally {
          try {
            controller.close();
          } catch {
            /* すでに閉じている */
          }
        }
      },
    });
    return new Response(stream, { status: upstream.status, headers });
  }
  if (lower.includes("application/json")) {
    const text = await upstream.text().catch(() => "");
    if (!text) return new Response(text, { status: upstream.status, headers });
    if (retry) {
      const info = inspectHighBJson(text, dualThinking);
      /* 本文が空（思考だけで終了・length 打ち切り等）なら 1 回だけ low でリトライ */
      if (info && !info.hasContent) {
        let retryRes: Response | null = null;
        try {
          retryRes = await retry();
        } catch {
          retryRes = null;
        }
        if (retryRes && retryRes.ok) {
          const retryText = await retryRes.text().catch(() => "");
          if (retryText) {
            let outText = sanitizeHighBJsonText(retryText, dualThinking);
            if (dualThinking) {
              const carried = extractJsonDualMemo(text);
              if (carried) outText = ensureJsonDualMemo(outText, carried);
            }
            return new Response(outText, { status: 200, headers });
          }
        } else if (retryRes) {
          try {
            await retryRes.body?.cancel();
          } catch {
            /* 本文は捨てるだけ */
          }
        }
      }
    }
    return new Response(sanitizeHighBJsonText(text, dualThinking), { status: upstream.status, headers });
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}

/**
 * POST /v1/chat/completions — model が highB-v1 のときの処理（2026-12-19・ユーザー指示）。
 *
 * ベースは Gemini Helium（Google AI Studio・gemini-helium）。図書館 v2 の棚分け（daily / ui / dev / game）に、
 * チャンク思考・最小骨格 Few-shot（ui / game）・ 4 項目点検を重ねた層を System に足す。
 * 追試 highb-round1（work/spinds-bench/、Lv50 round1 基準）は 9/9 完走・合格:
 *   dev 1,943 tok（−56.9%・21/21） / ui 3,581 tok（−62.4%・100点） / game 4,910 tok（+1.5%・同等・100点）。漏れ 0。
 * パラメータは追試と同じ thinkingLevel low 相当（reasoning_effort low）・max_tokens 32,768（コード）／4,096（日常会話）。
 * Gemini が 429 / 402 / 5xx のときは、層を付けたまま生きているモデルへ自動で逃がす（runFailover）。
 * 使った棚と上流は X-QwenFree-HighB / X-QwenFree-HighB-Shelf に残す（秘密情報は含めない）。
 */
async function handleHighBChat(
  request: Request,
  env: Env,
  cors: Record<string, string>,
  body: Record<string, unknown> & { model: string; messages: unknown[] },
): Promise<Response> {
  const key = geminiApiKey(env);
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const userText = lastUserText(messages);
  /* デュアル思考（2枠）: highB-v1 は未指定なら有効。false で完全に従来どおり（1枠）。 */
  const dualEnabled = typeof body.dual_thinking === "boolean" ? body.dual_thinking : true;
  const dualMemo = dualEnabled ? extractDualMemo(body) : "";
  const layer = buildSpinDSLayer(userText, TURBO_GAME_RULES);
  if (dualEnabled) layer.text = layer.text + "\n\n" + buildDualThinkingLayer();
  const cleanMessages = stripDualMessageFields(messages);
  let prepared = injectLv30Layer(cleanMessages, layer.text);
  if (dualEnabled && dualMemo) prepared = injectDualMemo(prepared, dualMemo);
  /* dual_thinking / dual_memo と reasoning_memo フィールドは上流へ送らない（Groq 等は未知の項目を 400 で拒否する） */
  const upstreamBody: Record<string, unknown> & { model: string; messages: unknown[] } = {
    ...body,
    messages: cleanMessages,
  };
  delete upstreamBody.dual_thinking;
  delete upstreamBody.dual_memo;
  const wantsStream = body.stream === true;
  const accept = wantsStream ? "text/event-stream" : "application/json";
  const codeTask = layer.kind !== "daily";
  /* クライアントの thinking レベル（reasoning_effort の low / medium / high、未指定・不明は low）を
     Gemini の thinkingConfig.thinkingLevel へ反映する（UI の「思考：低／中／高」）。 */
  const reasoningEffort = normalizeGeminiThinkingLevel(body.reasoning_effort);

  /* 停止中（クールダウン）なら上流を叩かずにそのまま逃がす。キー未設定でも逃がせる。 */
  const primary = key ? highbRoute() : null;
  const outcome = await runFailover(request, env, upstreamBody, accept, primary, {
    messages: prepared,
    timeoutMs: LV30_HEADER_TIMEOUT_MS,
    reasoningEffort,
    maxTokensCap: codeTask ? LV30_MAX_TOKENS_CODE : LV30_MAX_TOKENS_CHAT,
    chain: fallbackChain(request, env, highbRoute()),
  });
  if (!outcome.res) {
    return failoverError(
      key
        ? outcome
        : { ...outcome, lastDetail: "highB-v1 の上流キー（GEMINI_API_KEY）が未設定です。" + (outcome.lastDetail ? " " + outcome.lastDetail : "") },
      cors,
      HIGHB_MODEL,
    );
  }

  const extra: Record<string, string> = {
    "X-QwenFree-HighB": "gemini:" + HIGHB_GEMINI_MODEL,
    "X-QwenFree-HighB-Shelf": layer.kind,
  };
  if (dualEnabled) extra["X-QwenFree-Dual-Thinking"] = "1";
  /* 思考ループ・本文空のときの 1 回限定リトライ（同じ逃がし先のまま reasoning_effort を low に落とす） */
  const retryRoute = outcome.served;
  let retryAttempted = false;
  const retryToLow = async (): Promise<Response | null> => {
    if (retryAttempted || !retryRoute) return null;
    retryAttempted = true;
    try {
      const attempt = await forwardChat(request, env, retryRoute, { ...upstreamBody, reasoning_effort: "low" }, accept, {
        messages: prepared,
        timeoutMs: LV30_HEADER_TIMEOUT_MS,
        reasoningEffort: "low",
        maxTokensCap: codeTask ? LV30_MAX_TOKENS_CODE : LV30_MAX_TOKENS_CHAT,
      });
      if (!attempt) return null;
      if (!attempt.res.ok) {
        try {
          await attempt.res.body?.cancel();
        } catch {
          /* 本文は捨てるだけ */
        }
        return null;
      }
      return attempt.res;
    } catch {
      return null;
    }
  };
  return await relayHighBCleaned(outcome.res, cors, servedHeaders(outcome, HIGHB_MODEL, extra), wantsStream, retryToLow, { dualThinking: dualEnabled });
}

/**
 * Lv50+α の応答をクライアントへ返す。
 * - SSE（stream:true）なら content の [[<n>]] を、思考から抽出済みの [[S<n>]]…[[/S<n>]] の中身へ即時展開する
 * - JSON（stream:false）なら message.content の [[<n>]] を同じ規則で展開する
 * - エラー応答・解析できないデータはそのまま通す（ストリームを止めない）
 * ヘッダー・CORS・セキュリティヘッダーは relayUpstream と同じものを使う。
 */
async function relayLv50Alpha(
  upstream: Response,
  cors: Record<string, string>,
  extra: Record<string, string> = {},
  wantsStream = true,
): Promise<Response> {
  const contentType = upstream.headers.get("Content-Type") || (wantsStream ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8");
  const headers = withHeaders(
    { "Content-Type": contentType, "X-Accel-Buffering": "no" },
    Object.assign({}, cors, extra),
  );
  const lower = contentType.toLowerCase();
  if (!upstream.ok || lower.includes("text/event-stream")) {
    const source = upstream.body;
    if (!upstream.ok || !source) return new Response(source, { status: upstream.status, headers });
    const transform = new Lv50AlphaSseTransform();
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const reader = source.getReader();
        const send = (text: string) => {
          if (text) controller.enqueue(encoder.encode(text));
        };
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength) send(transform.push(decoder.decode(value, { stream: true })));
          }
          const tail = decoder.decode();
          if (tail) send(transform.push(tail));
          send(transform.finish());
        } catch {
          /* 上流が途中で切れた: 手元のバッファを吐き出して、終了の合図だけ送って閉じる */
          try {
            send(transform.finish());
            send('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
          } catch {
            /* すでに閉じている */
          }
        } finally {
          try {
            controller.close();
          } catch {
            /* すでに閉じている */
          }
          try {
            reader.releaseLock();
          } catch {
            /* 解放済み */
          }
        }
      },
    });
    return new Response(stream, { status: upstream.status, headers });
  }
  /* JSON 応答（stream:false や上流が JSON を返したとき） */
  const text = await upstream.text().catch(() => "");
  if (!text) return new Response(text, { status: upstream.status, headers });
  return new Response(expandLv50AlphaJsonText(text), { status: upstream.status, headers });
}

/**
 * POST /v1/chat/completions — model が Lv50+α（lv50-alpha）のときの処理。
 *
 * Lv50 の図書館 v2 の棚分け＋チャンク思考に、思考内コードの複写・連結ルールを足す。
 * 1) 最後の発話から棚を選ぶ（daily / ui / dev / game）
 * 2) 図書館 v2 ＋ チャンク思考 ＋ 複写・連結ルールをアプリの System の末尾に足す
 * 3) OrcaRouter へ転送し、応答の reasoning_content / reasoning から [[S1]]…[[/S1]] を抽出、
 *    content の [[1]] を対応するスニペットへ即時展開して流す（relayLv50Alpha）
 * 4) 429 / 402 / 5xx のときは、層を付けたまま生きているモデルへ自動で逃がす
 * 使った棚と上流は X-QwenFree-Lv50Alpha / X-QwenFree-Lv50Alpha-Shelf に残す（秘密情報は含めない）。
 */
async function handleLv50AlphaChat(
  request: Request,
  env: Env,
  cors: Record<string, string>,
  body: Record<string, unknown> & { model: string; messages: unknown[] },
): Promise<Response> {
  const key = orcarouterApiKey(env);
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const userText = lastUserText(messages);
  const layer = buildLv50AlphaLayer(userText, TURBO_GAME_RULES);
  /* 二重注入防止: proto-type スキルが System にあるときは足さず、すでに図書館の層があるときも重ねない */
  const enhanced = systemEnhanceMode(messages);
  const prepared = enhanced === "inject" ? injectLv30Layer(messages, layer.text) : messages;
  const wantsStream = body.stream === true;
  const accept = wantsStream ? "text/event-stream" : "application/json";
  const codeTask = layer.kind !== "daily";

  const primary = key ? orcarouterRoute(LV50_ALPHA_MODEL) : null;
  const outcome = await runFailover(request, env, body, accept, primary, {
    messages: prepared,
    timeoutMs: LV30_HEADER_TIMEOUT_MS,
    reasoningEffort: codeTask ? "medium" : "low",
    maxTokensCap: codeTask ? LV30_MAX_TOKENS_CODE : LV30_MAX_TOKENS_CHAT,
    chain: fallbackChain(request, env, orcarouterRoute(ORCAROUTER_MODEL)),
  });
  if (!outcome.res) {
    const failure = failoverError(
      key
        ? outcome
        : { ...outcome, lastDetail: "Lv50+α の上流キー（ORCAROUTER_API_KEY）が未設定です。" + (outcome.lastDetail ? " " + outcome.lastDetail : "") },
      cors,
      LV50_ALPHA_MODEL,
    );
    return failure;
  }

  const served = outcome.served ? outcome.served.modelId : "";
  const extra: Record<string, string> = {
    "X-QwenFree-Lv50Alpha": "orcarouter:" + ORCAROUTER_MODEL,
    "X-QwenFree-Lv50Alpha-Shelf": layer.kind,
  };
  if (served && served !== LV50_ALPHA_MODEL) {
    extra["X-QwenFree-Fallback-Model"] = served;
    extra["X-QwenFree-Fallback-From"] = LV50_ALPHA_MODEL;
  }
  const pausedValue = pausedHeaderValue(outcome.paused);
  if (pausedValue) extra["X-QwenFree-Paused"] = pausedValue;
  return await relayLv50Alpha(outcome.res, cors, extra, wantsStream);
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
