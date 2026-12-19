// Lv50+α の中継ハンドラ結合テスト（上流 fetch をモックして Worker の fetch を通しで呼ぶ）。
// 実行: node --test test/relay-integration.test.mjs （github-qwenfree/relay で。要 esbuild）
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const relayDir = join(here, "..");
const outDir = mkdtempSync(join(tmpdir(), "lv50alpha-int-"));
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
const UPSTREAM_MODEL = "deepseek/deepseek-v4.1-flash-1214-free";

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
  ORCAROUTER_API_KEY: "test-orcarouter",
  GROQ_API_KEY: "test-groq",
  DEFAULT_API_KEY: "test-default",
};

test("GET /v1/models: 先頭が highB-v1、次に lv50-alpha、Lv50、Lv30、qwenfree-turbo（表示名 Lv50+α）", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/models")) {
      return jsonResponse({ object: "list", data: [{ id: "deepseek-v4.1-flash:free" }] });
    }
    return jsonResponse({ error: { message: "unexpected" } }, 500);
  };
  try {
    const res = await worker.fetch(
      new Request("https://relay.example/v1/models", { headers: { Origin: ORIGIN } }),
      env,
    );
    assert.equal(res.status, 200);
    const data = await res.json();
    const ids = data.data.map((m) => m.id);
    assert.equal(ids[0], "highB-v1");
    assert.equal(ids[1], "lv50-alpha");
    assert.equal(ids[2], "Lv50");
    assert.equal(ids[3], "Lv30");
    assert.equal(ids[4], "qwenfree-turbo");
    const highb = data.data[0];
    assert.equal(highb.provider, "gemini");
    assert.equal(highb.upstream_id, "gemini-helium");
    const alpha = data.data[1];
    assert.equal(alpha.name, "Lv50+α");
    assert.equal(alpha.display_name, "Lv50+α");
    assert.equal(alpha.provider, "orcarouter");
    assert.equal(alpha.upstream_id, UPSTREAM_MODEL);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("POST /v1/chat/completions (lv50-alpha, stream): 層を注入し、思考の [[S1]] を本文の [[1]] で展開して返す", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  const upstreamSse =
    sseText({ role: "assistant", reasoning_content: "[[S1]]<div id=\"app\">hi</div>[[/S1]]" }) +
    sseText({ content: "できたよ。\n\n" }) +
    sseText({ content: "[[1]]" }) +
    "data: [DONE]\n\n";
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init.body) });
    return streamResponse(upstreamSse, "text/event-stream; charset=utf-8", 5);
  };
  try {
    const res = await worker.fetch(chatRequest("lv50-alpha", "TODOアプリをHTMLで作って"), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-QwenFree-Lv50Alpha"), "orcarouter:" + UPSTREAM_MODEL);
    assert.equal(res.headers.get("X-QwenFree-Lv50Alpha-Shelf"), "ui");
    assert.equal(res.headers.get("X-QwenFree-Fallback-Model"), null);
    const text = await res.text();
    const parsed = parseSse(text);
    assert.equal(parsed.sawDone, true);
    assert.equal(parsed.content, "できたよ。\n\n<div id=\"app\">hi</div>");
    assert.equal(parsed.reasoning, "[[S1]]<div id=\"app\">hi</div>[[/S1]]");

    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "https://api.orcarouter.ai/v1/chat/completions");
    assert.equal(seen[0].body.model, UPSTREAM_MODEL);
    const system = seen[0].body.messages[0].content;
    assert.match(system, /\[QwenFree Lv50\+α/);
    assert.match(system, /思考内コードの複写・連結/);
    assert.match(system, /ui 棚/);
    assert.equal(seen[0].body.reasoning_effort, "medium");
    assert.equal(seen[0].body.max_tokens, 32768);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("POST /v1/chat/completions (lv50-alpha, 非ストリーム JSON): message.content の [[1]] も展開する", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    jsonResponse({
      id: "chatcmpl-json",
      choices: [
        {
          index: 0,
          message: { role: "assistant", reasoning_content: "[[S1]]<p>非ストリーム</p>[[/S1]]", content: "結果: [[1]]" },
          finish_reason: "stop",
        },
      ],
    });
  try {
    const res = await worker.fetch(chatRequest("lv50-alpha", "日常の雑談だよ", false), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-QwenFree-Lv50Alpha-Shelf"), "daily");
    const data = await res.json();
    assert.equal(data.choices[0].message.content, "結果: <p>非ストリーム</p>");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("429 自動逃がし: OrcaRouter が 429 なら Groq へ逃がし、Groq の reasoning からも展開する", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  const groqSse =
    sseText({ role: "assistant", reasoning: "[[S1]]<canvas id=\"cv\"></canvas>[[/S1]]" }) +
    sseText({ content: "ゲーム: [[1]]" }) +
    "data: [DONE]\n\n";
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    seen.push(u);
    if (u.startsWith("https://api.orcarouter.ai/")) {
      return new Response(JSON.stringify({ error: { message: "free_rate_limited" } }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": "3600" },
      });
    }
    if (u.startsWith("https://api.groq.com/")) return streamResponse(groqSse, "text/event-stream; charset=utf-8", 6);
    return jsonResponse({ error: { message: "unexpected " + u } }, 500);
  };
  try {
    const res = await worker.fetch(chatRequest("lv50-alpha", "ブロック崩しゲームを作って"), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-QwenFree-Fallback-From"), "lv50-alpha");
    assert.equal(res.headers.get("X-QwenFree-Fallback-Model"), "groq/openai/gpt-oss-120b");
    assert.match(res.headers.get("X-QwenFree-Paused") || "", /^lv50-alpha\|429\|\d+$/);
    const parsed = parseSse(await res.text());
    assert.equal(parsed.content, "ゲーム: <canvas id=\"cv\"></canvas>");
    assert.equal(seen[0], "https://api.orcarouter.ai/v1/chat/completions");
    assert.ok(seen.some((u) => u.startsWith("https://api.groq.com/")));

    // 2 回目はクールダウン中なので OrcaRouter を叩かずに Groq へ直行する
    const before = seen.length;
    const res2 = await worker.fetch(chatRequest("lv50-alpha", "ブロック崩しゲームを作って"), env);
    assert.equal(res2.status, 200);
    await res2.text();
    const after = seen.slice(before);
    assert.equal(after.some((u) => u.startsWith("https://api.orcarouter.ai/")), false);
    assert.equal(after[0].startsWith("https://api.groq.com/"), true);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("不正な Origin は 403（既存の許可 Origin 制限は不変）", async () => {
  const res = await worker.fetch(
    new Request("https://relay.example/v1/chat/completions", {
      method: "POST",
      headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      body: JSON.stringify({ model: "lv50-alpha", messages: [{ role: "user", content: "hi" }] }),
    }),
    env,
  );
  assert.equal(res.status, 403);
});
