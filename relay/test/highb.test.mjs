// highB-v1（Gemini Helium ベース＋図書館 v2＋チャンク思考＋最小骨格 Few-shot）の中継ハンドラ結合テスト。
// 上流 fetch をモックして Worker の fetch を通しで呼ぶ。実行: node --test test/highb.test.mjs（要 esbuild）
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const relayDir = join(here, "..");
const outDir = mkdtempSync(join(tmpdir(), "highb-int-"));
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

function sseText(delta) {
  return "data: " + JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] }) + "\n\n";
}

function streamResponse(text, contentType = "text/event-stream; charset=utf-8", slice = 7) {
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

function chatRequest(model, content, stream = true) {
  return new Request("https://relay.example/v1/chat/completions", {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json", Accept: stream ? "text/event-stream" : "application/json" },
    body: JSON.stringify({
      model,
      stream,
      messages: [
        { role: "system", content: "あなたはQwenFreeです。" },
        { role: "user", content },
      ],
    }),
  });
}

const env = {
  GEMINI_API_KEY: "test-gemini",
  GROQ_API_KEY: "test-groq",
  ORCAROUTER_API_KEY: "test-orcarouter",
  DEFAULT_API_KEY: "test-default",
};

test("highB-v1（stream・ui）: Gemini gemini-helium へ振り分け、highB-v1 の層を注入する", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  const upstreamSse =
    sseText({ role: "assistant", content: "```html\n<!doctype html><html></html>\n```" }) + "data: [DONE]\n\n";
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return streamResponse(upstreamSse, "text/event-stream; charset=utf-8", 5);
  };
  try {
    const res = await worker.fetch(chatRequest("highB-v1", "TODOアプリをHTMLで作って"), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-QwenFree-HighB"), "gemini:gemini-helium");
    assert.equal(res.headers.get("X-QwenFree-HighB-Shelf"), "ui");
    assert.equal(res.headers.get("X-QwenFree-Served-Provider"), "gemini");
    assert.equal(res.headers.get("X-QwenFree-Fallback-Model"), null);
    assert.match(res.headers.get("Access-Control-Expose-Headers") || "", /X-QwenFree-HighB/);
    const parsed = parseSse(await res.text());
    assert.equal(parsed.sawDone, true);
    assert.match(parsed.content, /<!doctype html>/);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    assert.equal(seen[0].headers.Authorization, "Bearer test-gemini");
    assert.equal(seen[0].body.model, "gemini-helium");
    assert.equal(seen[0].body.reasoning_effort, "low");
    assert.equal(seen[0].body.max_tokens, 32768);
    assert.equal("seed" in seen[0].body, false);
    const system = seen[0].body.messages[0].content;
    assert.match(system, /^あなたはQwenFreeです。/);
    assert.match(system, /\[QwenFree highB-v1/);
    assert.match(system, /ui 棚/);
    assert.match(system, /ui 最小骨格 Few-shot/);
    assert.match(system, /思考は1行1ラベル/);
    assert.match(system, /上の棚の規則はそのまま守る/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("highB-v1（非ストリーム・daily・thinking 上書き）: reasoning_effort low・max_tokens 4096 で JSON を透過する", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init.body) });
    return jsonResponse({
      id: "chatcmpl-json",
      choices: [{ index: 0, message: { role: "assistant", content: "おつかれ" }, finish_reason: "stop" }],
    });
  };
  try {
    const req = new Request("https://relay.example/v1/chat/completions", {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        model: "highB-v1",
        stream: false,
        seed: 1001,
        reasoning_effort: "high",
        max_tokens: 32768,
        messages: [{ role: "user", content: "今日ちょっと疲れたわ" }],
      }),
    });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-QwenFree-HighB-Shelf"), "daily");
    const data = await res.json();
    assert.equal(data.choices[0].message.content, "おつかれ");
    assert.equal(seen[0].body.reasoning_effort, "low");
    assert.equal(seen[0].body.max_tokens, 4096);
    assert.equal("seed" in seen[0].body, false);
    const system = seen[0].body.messages[0].content;
    assert.match(system, /\[QwenFree highB-v1/);
    assert.match(system, /daily 棚/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("highB-v1: Gemini が 429 なら層を付けたまま Groq へ自動逃がし、ヘッダーで判別できる", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  const groqSse = sseText({ role: "assistant", content: "逃がし先の回答" }) + "data: [DONE]\n\n";
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    seen.push({ url: u, body: JSON.parse(init.body) });
    if (u.startsWith("https://generativelanguage.googleapis.com/")) {
      return new Response(JSON.stringify({ error: { message: "quota exceeded" } }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": "120" },
      });
    }
    if (u.startsWith("https://api.groq.com/")) return streamResponse(groqSse, "text/event-stream; charset=utf-8", 6);
    return jsonResponse({ error: { message: "unexpected " + u } }, 500);
  };
  try {
    const res = await worker.fetch(chatRequest("highB-v1", "ブロック崩しゲームを作って"), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-QwenFree-HighB"), "gemini:gemini-helium");
    assert.equal(res.headers.get("X-QwenFree-HighB-Shelf"), "game");
    assert.equal(res.headers.get("X-QwenFree-Fallback-From"), "highB-v1");
    assert.equal(res.headers.get("X-QwenFree-Fallback-Model"), "groq/openai/gpt-oss-120b");
    assert.match(res.headers.get("X-QwenFree-Paused") || "", /^highB-v1\|429\|\d+$/);
    const parsed = parseSse(await res.text());
    assert.equal(parsed.content, "逃がし先の回答");
    const groq = seen.find((s) => s.url.startsWith("https://api.groq.com/"));
    assert.ok(groq, "Groq へ逃がしている");
    assert.match(groq.body.messages[0].content, /\[QwenFree highB-v1/);
    assert.match(groq.body.messages[0].content, /game 最小骨格 Few-shot/);
  } finally {
    globalThis.fetch = realFetch;
  }
});
