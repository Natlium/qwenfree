// 通常チャットの DeepSeek 系モデルへ Lv50+α 強化（図書館 v2 ＋ チャンク思考 ＋ [[S1]] 複写・連結）を
// 自動適用する結合テスト（上流 fetch をモックして Worker の fetch を通しで呼ぶ）。
// 実行: node --test test/ （github-qwenfree/relay で。要 esbuild）
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const relayDir = join(here, "..");
const outDir = mkdtempSync(join(tmpdir(), "deepseek-enhance-int-"));
const stub = join(outDir, "do-stub.mjs");
writeFileSync(stub, "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n");
const outFile = join(outDir, "relay.mjs");
await build({
  entryPoints: [join(relayDir, "src/index.ts")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  outfile: outFile,
  alias: { "cloudflare:workers": stub },
  logLevel: "warning",
});
const mod = await import(pathToFileURL(outFile).href);
const worker = mod.default;
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const ORIGIN = "https://room-chat.natlium0000.workers.dev";
const ORCAROUTER_MODEL = "deepseek/deepseek-v4.1-flash-1214-free";

function sseText(delta) {
  return "data: " + JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] }) + "\n\n";
}

function streamResponse(text, contentType = "text/event-stream; charset=utf-8", slice = 5) {
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += slice) controller.enqueue(bytes.slice(i, i + slice));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": contentType } });
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}

function parseSse(text) {
  const out = { reasoning: "", content: "", sawDone: false };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") {
      out.sawDone = true;
      continue;
    }
    let obj;
    try { obj = JSON.parse(payload); } catch { continue; }
    const d = ((obj.choices || [])[0] || {}).delta || {};
    out.reasoning += d.reasoning_content || d.reasoning || "";
    out.content += typeof d.content === "string" ? d.content : "";
  }
  return out;
}

function chatRequest(model, content, stream = true, system = "あなたはQwenFreeです。") {
  return new Request("https://relay.example/v1/chat/completions", {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json", Accept: stream ? "text/event-stream" : "application/json" },
    body: JSON.stringify({
      model,
      stream,
      messages: [
        { role: "system", content: system },
        { role: "user", content },
      ],
    }),
  });
}

const env = {
  ORCAROUTER_API_KEY: "test-orcarouter",
  GROQ_API_KEY: "test-groq",
  DEFAULT_API_KEY: "test-default",
  GEMINI_API_KEY: "test-gemini",
  OPENROUTER_API_KEY: "test-openrouter",
};

const countOf = (text, needle) => String(text).split(needle).length - 1;

test("deepseek-v4-flash:free（stream）: Lv50+α 層を注入し [[S1]] を [[1]] で展開、ヘッダーで判別できる", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  const upstreamSse =
    sseText({ role: "assistant", reasoning_content: "[[S1]]<div id=\"app\">todo</div>[[/S1]]" }) +
    sseText({ content: "できたよ。\n\n" }) +
    sseText({ content: "[[1]]" }) +
    "data: [DONE]\n\n";
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init.body) });
    return streamResponse(upstreamSse, "text/event-stream; charset=utf-8", 5);
  };
  try {
    const res = await worker.fetch(chatRequest("deepseek-v4-flash:free", "TODOアプリをHTMLで作って"), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-QwenFree-Enhanced"), "lv50-alpha");
    assert.equal(res.headers.get("X-QwenFree-Lv50Alpha-Shelf"), "ui");
    assert.equal(res.headers.get("X-QwenFree-Served-Provider"), "tokenharbor");
    assert.equal(res.headers.get("X-QwenFree-Fallback-Model"), null);
    assert.match(res.headers.get("Access-Control-Expose-Headers") || "", /X-QwenFree-Enhanced/);
    assert.match(res.headers.get("Access-Control-Expose-Headers") || "", /X-QwenFree-Lv50Alpha-Shelf/);

    const parsed = parseSse(await res.text());
    assert.equal(parsed.sawDone, true);
    assert.equal(parsed.content, "できたよ。\n\n<div id=\"app\">todo</div>");
    assert.equal(parsed.reasoning, "[[S1]]<div id=\"app\">todo</div>[[/S1]]");

    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "https://tokenharbor.ai/v1/chat/completions");
    assert.equal(seen[0].body.model, "deepseek-v4-flash:free");
    const system = seen[0].body.messages[0].content;
    assert.match(system, /^あなたはQwenFreeです。/);
    assert.match(system, /\[QwenFree Lv50\+α/);
    assert.match(system, /思考内コードの複写・連結/);
    assert.match(system, /ui 棚/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("deepseek-r1-0528（非ストリーム JSON・daily）: 層を注入し message.content の [[1]] も展開する", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init.body) });
    return jsonResponse({
      id: "chatcmpl-json",
      choices: [
        {
          index: 0,
          message: { role: "assistant", reasoning_content: "[[S1]]<p>非ストリーム</p>[[/S1]]", content: "結果: [[1]]" },
          finish_reason: "stop",
        },
      ],
    });
  };
  try {
    const res = await worker.fetch(chatRequest("deepseek-r1-0528", "こんにちは", false), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-QwenFree-Enhanced"), "lv50-alpha");
    assert.equal(res.headers.get("X-QwenFree-Lv50Alpha-Shelf"), "daily");
    assert.equal(res.headers.get("X-QwenFree-Served-Provider"), "tokenharbor");
    const data = await res.json();
    assert.equal(data.choices[0].message.content, "結果: <p>非ストリーム</p>");
    const system = seen[0].body.messages[0].content;
    assert.match(system, /\[QwenFree Lv50\+α/);
    assert.match(system, /daily 棚/);
    assert.match(system, /思考内コードの複写・連結/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("deepseek-v4.1-flash:free: 429 のとき 5 API 自動逃がし（同名の OrcaRouter へ）層を付けたまま展開する", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  const orcaSse =
    sseText({ role: "assistant", reasoning_content: "[[S1]]<canvas id=\"cv\"></canvas>[[/S1]]" }) +
    sseText({ content: "ゲーム: [[1]]" }) +
    "data: [DONE]\n\n";
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    seen.push({ url: u, body: JSON.parse(init.body) });
    if (u.startsWith("https://tokenharbor.ai/")) {
      return new Response(JSON.stringify({ error: { message: "free_rate_limited" } }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": "120" },
      });
    }
    if (u.startsWith("https://api.orcarouter.ai/")) return streamResponse(orcaSse, "text/event-stream; charset=utf-8", 6);
    return jsonResponse({ error: { message: "unexpected " + u } }, 500);
  };
  try {
    const res = await worker.fetch(chatRequest("deepseek-v4.1-flash:free", "ブロック崩しゲームを作って"), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-QwenFree-Enhanced"), "lv50-alpha");
    assert.equal(res.headers.get("X-QwenFree-Lv50Alpha-Shelf"), "game");
    assert.equal(res.headers.get("X-QwenFree-Served-Provider"), "orcarouter");
    assert.match(res.headers.get("X-QwenFree-Paused") || "", /^deepseek-v4\.1-flash:free\|429\|\d+$/);
    const parsed = parseSse(await res.text());
    assert.equal(parsed.content, "ゲーム: <canvas id=\"cv\"></canvas>");
    assert.equal(seen[0].url, "https://tokenharbor.ai/v1/chat/completions");
    const orca = seen.find((s) => s.url.startsWith("https://api.orcarouter.ai/"));
    assert.ok(orca, "OrcaRouter へ逃がしている");
    assert.equal(orca.body.model, ORCAROUTER_MODEL);
    assert.match(orca.body.messages[0].content, /\[QwenFree Lv50\+α/);
    assert.match(orca.body.messages[0].content, /game/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("deepseek-v3.2: 429 のとき別 API（Groq）へ自動逃がし、Groq の reasoning からも展開する", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  const groqSse =
    sseText({ role: "assistant", reasoning: "[[S1]]<b>groq</b>[[/S1]]" }) +
    sseText({ content: "逃がし先: [[1]]" }) +
    "data: [DONE]\n\n";
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    seen.push({ url: u, body: JSON.parse(init.body) });
    if (u.startsWith("https://tokenharbor.ai/")) {
      return new Response(JSON.stringify({ error: { message: "quota exceeded" } }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": "300" },
      });
    }
    if (u.startsWith("https://api.groq.com/")) return streamResponse(groqSse, "text/event-stream; charset=utf-8", 6);
    return jsonResponse({ error: { message: "unexpected " + u } }, 500);
  };
  try {
    const res = await worker.fetch(chatRequest("deepseek-v3.2", "直して"), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-QwenFree-Enhanced"), "lv50-alpha");
    assert.equal(res.headers.get("X-QwenFree-Fallback-From"), "deepseek-v3.2");
    assert.equal(res.headers.get("X-QwenFree-Fallback-Model"), "groq/openai/gpt-oss-120b");
    assert.match(res.headers.get("X-QwenFree-Paused") || "", /^deepseek-v3\.2\|429\|\d+$/);
    const parsed = parseSse(await res.text());
    assert.equal(parsed.content, "逃がし先: <b>groq</b>");
    const groq = seen.find((s) => s.url.startsWith("https://api.groq.com/"));
    assert.ok(groq, "Groq へ逃がしている");
    assert.match(groq.body.messages[0].content, /\[QwenFree Lv50\+α/);

    // 2 回目はクールダウン中なので TokenHarbor を叩かずに Groq へ直行する
    const before = seen.length;
    const res2 = await worker.fetch(chatRequest("deepseek-v3.2", "直して"), env);
    assert.equal(res2.status, 200);
    assert.equal(res2.headers.get("X-QwenFree-Enhanced"), "lv50-alpha");
    await res2.text();
    const after = seen.slice(before);
    assert.equal(after.some((s) => s.url.startsWith("https://tokenharbor.ai/")), false);
    assert.equal(after[0].url.startsWith("https://api.groq.com/"), true);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("二重注入防止: すでに Lv50+α の層が System にあるときは注入せず展開だけ行う", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  const upstreamSse =
    sseText({ role: "assistant", reasoning_content: "[[S1]]<p>既存層</p>[[/S1]]" }) +
    sseText({ content: "ok: [[1]]" }) +
    "data: [DONE]\n\n";
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init.body) });
    return streamResponse(upstreamSse, "text/event-stream; charset=utf-8", 5);
  };
  try {
    const existing = "あなたはQwenFreeです。\n\n[QwenFree Lv50+α — AI図書館 v2（2026-12-17）の要約。既存の層]\n## 思考のルール — チャンク思考";
    const res = await worker.fetch(chatRequest("deepseek-v4-pro", "何か作って", true, existing), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-QwenFree-Enhanced"), "lv50-alpha");
    assert.equal(res.headers.get("X-QwenFree-Lv50Alpha-Shelf"), null);
    const parsed = parseSse(await res.text());
    assert.equal(parsed.content, "ok: <p>既存層</p>");
    const system = seen[0].body.messages[0].content;
    assert.equal(system, existing);
    assert.equal(countOf(system, "[QwenFree Lv50+α"), 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("二重注入防止: proto-type スキルが System にあるときは層を足さず展開もしない", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  const upstreamSse =
    sseText({ role: "assistant", reasoning_content: "[[S1]]<p>skill</p>[[/S1]]" }) +
    sseText({ content: "skill: [[1]]" }) +
    "data: [DONE]\n\n";
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init.body) });
    return streamResponse(upstreamSse, "text/event-stream; charset=utf-8", 5);
  };
  try {
    const skillSystem = "あなたはQwenFreeです。\n[Skills (proto-type)]\n- /game-forge: ゲーム\n";
    const res = await worker.fetch(chatRequest("deepseek-v4-flash:free", "ゲームを作って", true, skillSystem), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-QwenFree-Enhanced"), null);
    assert.equal(res.headers.get("X-QwenFree-Lv50Alpha-Shelf"), null);
    const parsed = parseSse(await res.text());
    assert.equal(parsed.content, "skill: [[1]]");
    assert.equal(seen[0].body.messages[0].content, skillSystem);
  } finally {
    globalThis.fetch = realFetch;
  }
});
