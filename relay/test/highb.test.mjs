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
    assert.equal(parsed.content, "```html\n<!doctype html><html></html>\n```");
    assert.equal(parsed.content.includes("[CHECK]"), false);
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
    assert.match(system, /本文（content・ユーザーに見える出力）には \[CHECK\] を1文字も書かない/);
    assert.match(system, /本文の1文字目は必ずコードフェンス/);
    assert.match(system, /本文はコードフェンス（```html 等）から始め/);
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
    assert.match(groq.body.messages[0].content, /state==='ready' の初期描画（fit→draw）はタイトルと操作案内だけ/);
    assert.match(groq.body.messages[0].content, /落下・衝突・ゲームオーバー判定とゲームオーバーの表示は state==='playing' の間だけ/);
    assert.match(groq.body.messages[0].content, /Outside the block at most two sentences/);
    assert.match(groq.body.messages[0].content, /コードブロックの前後の文は0文にする/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* ---------- [CHECK] 漏れ保険（SSE / 非ストリーム JSON / フィルタ単体） ---------- */

test("highB-v1 保険（SSE・Groq 逃がし）: 本文頭に漏れた [CHECK] 行を消し、コードと reasoning は壊さない", async () => {
  const realFetch = globalThis.fetch;
  const groqSse =
    sseText({ role: "assistant", reasoning: "[CHECK] init-order / viewport-fit / input-once / no-leak → OK" }) +
    sseText({ content: "以下にテトリスのゲームを実装しました。\n\n[CH" }) +
    sseText({ content: "ECK] init-order / viewport-fit / input-once / no-leak → OK\n" }) +
    sseText({ content: "```html\n<!doctype html><html><body>テトリス</body></html>\n```\n" }) +
    "data: [DONE]\n\n";
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith("https://generativelanguage.googleapis.com/")) {
      return new Response(JSON.stringify({ error: { message: "quota exceeded" } }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": "120" },
      });
    }
    if (u.startsWith("https://api.groq.com/")) return streamResponse(groqSse, "text/event-stream; charset=utf-8", 3);
    return jsonResponse({ error: { message: "unexpected " + u } }, 500);
  };
  try {
    const res = await worker.fetch(chatRequest("highB-v1", "テトリスを作って"), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-QwenFree-Fallback-Model"), "groq/openai/gpt-oss-120b");
    const body = await res.text();
    /* SSE として壊れていない（data 行は JSON か [DONE]） */
    for (const raw of body.split("\n")) {
      const line = raw.trim();
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") continue;
      assert.doesNotThrow(() => JSON.parse(payload), "SSE data 行が JSON として壊れている: " + payload.slice(0, 120));
    }
    const parsed = parseSse(body);
    assert.equal(parsed.sawDone, true);
    assert.equal(parsed.content.includes("[CHECK]"), false);
    assert.equal(parsed.content.includes("→ OK"), false);
    assert.match(parsed.content, /```html\n<!doctype html><html><body>テトリス<\/body><\/html>\n```/);
    /* 思考側の [CHECK] はそのまま残す */
    assert.match(parsed.reasoning, /\[CHECK\] init-order \/ viewport-fit \/ input-once \/ no-leak → OK/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("highB-v1 保険（非ストリーム JSON）: message.content 頭の [CHECK] 行を消し、通常本文はそのまま返す", async () => {
  const realFetch = globalThis.fetch;
  let mode = "leak";
  globalThis.fetch = async () => {
    if (mode === "leak") {
      return jsonResponse({
        id: "chatcmpl-json",
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: "[CHECK] init-order / viewport-fit / input-once / no-leak → OK\n```html\n<!doctype html><p>ok</p>\n```",
          },
          finish_reason: "stop",
        }],
      });
    }
    return jsonResponse({
      id: "chatcmpl-json",
      choices: [{ index: 0, message: { role: "assistant", content: "おつかれ" }, finish_reason: "stop" }],
    });
  };
  try {
    const req1 = new Request("https://relay.example/v1/chat/completions", {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ model: "highB-v1", stream: false, messages: [{ role: "user", content: "テトリスを作って" }] }),
    });
    const res1 = await worker.fetch(req1, env);
    assert.equal(res1.status, 200);
    assert.match(res1.headers.get("Content-Type") || "", /application\/json/);
    const data1 = await res1.json();
    assert.equal(data1.choices[0].message.content.includes("[CHECK]"), false);
    assert.equal(data1.choices[0].message.content, "```html\n<!doctype html><p>ok</p>\n```");
    /* 漏れが無いときは本文を一切変えない */
    mode = "clean";
    const req2 = new Request("https://relay.example/v1/chat/completions", {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ model: "highB-v1", stream: false, messages: [{ role: "user", content: "今日ちょっと疲れたわ" }] }),
    });
    const res2 = await worker.fetch(req2, env);
    assert.equal(res2.status, 200);
    const data2 = await res2.json();
    assert.equal(data2.choices[0].message.content, "おつかれ");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("HighBCheckLeakFilter 単体: 行頭の [CHECK] だけを消し、分割チャンク・大文字小文字・途中の文字列は壊さない", () => {
  const { HighBCheckLeakFilter, sanitizeHighBJsonText, HighBCheckSseSanitizer } = mod;
  assert.equal(typeof HighBCheckLeakFilter, "function");
  /* 分割チャンク + 先頭空白 + 小文字 */
  const filter = new HighBCheckLeakFilter();
  let out = "";
  for (const part of ["  [che", "ck] init-order → OK\n```html\n", "const s = \"[CHECK]\";\n", "[CHECK] 行の途中ではなく行頭だけ\n"]) {
    out += filter.push(part);
  }
  out += filter.finish();
  assert.equal(out, "```html\nconst s = \"[CHECK]\";\n");
  /* 不完全な [CH で終わったらそのまま吐き出す */
  const f2 = new HighBCheckLeakFilter();
  assert.equal(f2.push("```html\nabc\n[CH") + f2.finish(), "```html\nabc\n[CH");
  /* JSON: content 配列も処理できる */
  const jsonText = JSON.stringify({
    choices: [{ index: 0, message: { role: "assistant", content: [{ type: "text", text: "[CHECK] OK\n本文" }] } }],
  });
  const cleaned = JSON.parse(sanitizeHighBJsonText(jsonText));
  assert.equal(cleaned.choices[0].message.content[0].text, "本文");
  /* JSON: 対象が無ければ文字列を一切変えない */
  const cleanJson = JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "おつかれ" } }] });
  assert.equal(sanitizeHighBJsonText(cleanJson), cleanJson);
  /* SSE 変換器: 通常行と reasoning はそのまま、content の漏れ行だけ消す */
  const sse = new HighBCheckSseSanitizer();
  const input =
    "data: " + JSON.stringify({ choices: [{ index: 0, delta: { reasoning: "[CHECK] OK" } }] }) + "\n\n" +
    "data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: "[CHECK] OK\n" } }] }) + "\n\n" +
    "data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: "本文" } }] }) + "\n\n" +
    "data: [DONE]\n\n";
  const sseOut = sse.push(input) + sse.finish();
  const parsed = parseSse(sseOut);
  assert.equal(parsed.content, "本文");
  assert.equal(parsed.reasoning, "[CHECK] OK");
  assert.equal(parsed.sawDone, true);
});
