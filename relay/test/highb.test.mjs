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
  const out = { reasoning: "", content: "", sawDone: false, finishReasons: [], roles: [] };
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
    const choice = (obj.choices || [])[0] || {};
    const d = choice.delta || {};
    if (d.role) out.roles.push(d.role);
    if (choice.finish_reason) out.finishReasons.push(choice.finish_reason);
    out.reasoning += d.reasoning_content || d.reasoning || "";
    out.content += typeof d.content === "string" ? d.content : "";
  }
  return out;
}

/* Gemini ネイティブ API（highB-v1 の上流）の SSE / JSON モック用ヘルパー */
function geminiSseEvent(parts, finishReason) {
  const cand = { content: { parts, role: "model" }, index: 0 };
  if (finishReason) cand.finishReason = finishReason;
  return { candidates: [cand] };
}
function geminiSse(events) {
  return events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join("");
}
function geminiNativeJson(parts, finishReason = "STOP") {
  return {
    candidates: [{ index: 0, content: { parts, role: "model" }, finishReason }],
    usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10, thoughtsTokenCount: 4, totalTokenCount: 34 },
  };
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

test("highB-v1（stream・ui）: Gemini ネイティブ API へ振り分け、thinkingConfig・highB-v1 の層・思考 reasoning_content を返す", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  const upstreamSse = geminiSse([
    geminiSseEvent([{ text: "思考: ui 棚で最小骨格から作る", thought: true }]),
    geminiSseEvent([{ text: "```html\n<!doctype html><html></html>\n```" }], "STOP"),
  ]);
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
    assert.equal(parsed.reasoning, "思考: ui 棚で最小骨格から作る");
    assert.equal(parsed.content, "```html\n<!doctype html><html></html>\n```");
    assert.equal(parsed.content.includes("[CHECK]"), false);
    assert.equal(parsed.reasoning.includes("```"), false);
    assert.deepEqual(parsed.finishReasons, ["stop"]);
    assert.deepEqual(parsed.roles, ["assistant"]);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:streamGenerateContent?alt=sse");
    assert.equal(seen[0].headers["x-goog-api-key"], "test-gemini");
    assert.equal(seen[0].headers.Authorization, undefined);
    assert.equal(seen[0].headers.Accept, "text/event-stream");
    /* thinkingConfig: includeThoughts true・未指定の reasoning_effort は low */
    assert.deepEqual(seen[0].body.generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: "low" });
    assert.equal(seen[0].body.generationConfig.maxOutputTokens, 32768);
    assert.equal("seed" in seen[0].body, false);
    assert.equal("model" in seen[0].body, false);
    const system = seen[0].body.systemInstruction.parts[0].text;
    assert.match(system, /^あなたはQwenFreeです。/);
    assert.match(system, /\[QwenFree highB-v1/);
    assert.match(system, /ui 棚/);
    assert.match(system, /ui 最小骨格 Few-shot/);
    assert.match(system, /思考は1行1ラベル/);
    assert.match(system, /上の棚の規則はそのまま守る/);
    assert.match(system, /本文（content・ユーザーに見える出力）には \[CHECK\] を1文字も書かない/);
    assert.match(system, /本文の1文字目は必ずコードフェンス/);
    assert.match(system, /本文はコードフェンス（```html 等）から始め/);
    /* 思考ループ抑止のプロンプト（2026-12-20）: 項目ごとの自己問答を繰り返さない */
    assert.match(system, /Now check/);
    assert.match(system, /全チェックは1回だけ1行で済ませ、同じ確認文を二度繰り返さない/);
    const userParts = seen[0].body.contents[seen[0].body.contents.length - 1].parts;
    assert.equal(userParts[0].text, "TODOアプリをHTMLで作って");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("highB-v1（非ストリーム・daily・thinking 上書き）: reasoning_effort high → thinkingLevel high・maxOutputTokens 4096 で reasoning_content と content を分けて返す", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return jsonResponse(geminiNativeJson([
      { text: "短く考える", thought: true },
      { text: "おつかれ" },
    ]));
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
    assert.equal(data.choices[0].message.reasoning_content, "短く考える");
    assert.equal(data.choices[0].finish_reason, "stop");
    assert.equal(seen[0].url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:generateContent");
    assert.equal(seen[0].headers["x-goog-api-key"], "test-gemini");
    assert.equal(seen[0].headers.Accept, "application/json");
    assert.deepEqual(seen[0].body.generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: "high" });
    assert.equal(seen[0].body.generationConfig.maxOutputTokens, 4096);
    assert.equal(JSON.stringify(seen[0].body).includes("seed"), false);
    const system = seen[0].body.systemInstruction.parts[0].text;
    assert.match(system, /\[QwenFree highB-v1/);
    assert.match(system, /daily 棚/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("highB-v1（stream・medium）: thinkingLevel medium を渡し、複数 part の思考と本文を reasoning_content / content に分けて返す", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  const upstreamSse = geminiSse([
    geminiSseEvent([{ text: "考", thought: true }]),
    geminiSseEvent([{ text: "え", thought: true }, { text: "本文" }]),
    geminiSseEvent([{ text: "つづき" }], "MAX_TOKENS"),
  ]);
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init.body) });
    return streamResponse(upstreamSse, "text/event-stream; charset=utf-8", 3);
  };
  try {
    const req = new Request("https://relay.example/v1/chat/completions", {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({
        model: "highB-v1",
        stream: true,
        reasoning_effort: "medium",
        messages: [{ role: "user", content: "コードを書いて" }],
      }),
    });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    const body = await res.text();
    for (const raw of body.split("\n")) {
      const line = raw.trim();
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") continue;
      assert.doesNotThrow(() => JSON.parse(payload), "SSE data 行が JSON として壊れている");
    }
    const parsed = parseSse(body);
    assert.equal(parsed.sawDone, true);
    assert.equal(parsed.reasoning, "考え");
    assert.equal(parsed.content, "本文つづき");
    assert.deepEqual(parsed.finishReasons, ["length"]);
    assert.deepEqual(seen[0].body.generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: "medium" });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("highB-v1 保険（Gemini ネイティブ非ストリーム JSON）: [CHECK] 漏れは本文だけ消し、reasoning_content はそのまま返す", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init.body) });
    return jsonResponse(geminiNativeJson([
      { text: "[CHECK] thought line", thought: true },
      { text: "[CHECK] init-order → OK\n```html\n<!doctype html><p>ok</p>\n```" },
    ]));
  };
  try {
    const req = new Request("https://relay.example/v1/chat/completions", {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ model: "highB-v1", stream: false, reasoning_effort: "low", messages: [{ role: "user", content: "テトリスを作って" }] }),
    });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.choices[0].message.reasoning_content, "[CHECK] thought line");
    assert.equal(data.choices[0].message.content, "```html\n<!doctype html><p>ok</p>\n```");
    assert.deepEqual(seen[0].body.generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: "low" });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("GeminiNativeSseConverter 単体: thought:true → reasoning_content・通常テキスト → content・分割チャンク・エラーイベント", () => {
  const { GeminiNativeSseConverter } = mod;
  assert.equal(typeof GeminiNativeSseConverter, "function");
  const input =
    "data: " + JSON.stringify(geminiSseEvent([{ text: "思考A", thought: true }, { text: "本文1" }])) + "\r\n\r\n" +
    "data: " + JSON.stringify(geminiSseEvent([{ text: "思考B", thought: true }, { text: "本文2" }, { text: "" }], "STOP")) + "\r\n\r\n";
  /* 3 文字ずつ境界をまたがせて流す */
  const conv = new GeminiNativeSseConverter("highB-v1");
  let out = "";
  for (let i = 0; i < input.length; i += 3) out += conv.push(input.slice(i, i + 3));
  out += conv.finish();
  const parsed = parseSse(out);
  assert.equal(parsed.reasoning, "思考A思考B");
  assert.equal(parsed.content, "本文1本文2");
  assert.deepEqual(parsed.finishReasons, ["stop"]);
  assert.equal(parsed.sawDone, true);
  /* finish を 2 度呼んでも [DONE] は 1 回だけ */
  assert.equal(conv.finish().includes("[DONE]"), false);
  /* 上流のエラーイベントは error として通す */
  const conv2 = new GeminiNativeSseConverter("highB-v1");
  const errOut = conv2.push("data: " + JSON.stringify({ error: { message: "quota exceeded" } }) + "\n\n") + conv2.finish();
  assert.match(errOut, /"error":\{"message":"quota exceeded"\}/);
  assert.match(errOut, /data: \[DONE\]/);
});

test("buildGeminiNativePayload / convertGeminiJsonToOpenAI 単体: thinkingLevel・system・会話の連続 role 統合・画像 data URL・finishReason", () => {
  const { buildGeminiNativePayload, convertGeminiJsonToOpenAI, normalizeGeminiThinkingLevel } = mod;
  assert.equal(typeof buildGeminiNativePayload, "function");
  assert.equal(typeof convertGeminiJsonToOpenAI, "function");
  assert.equal(normalizeGeminiThinkingLevel(undefined), "low");
  assert.equal(normalizeGeminiThinkingLevel("HIGH"), "high");
  assert.equal(normalizeGeminiThinkingLevel("none"), "low");
  assert.equal(normalizeGeminiThinkingLevel("medium"), "medium");

  const body = {
    model: "highB-v1",
    reasoning_effort: "medium",
    max_tokens: 200,
    temperature: 0.25,
    top_p: 0.9,
    stop: ["STOP", ""],
    seed: 42,
    chat_template_kwargs: { enable_thinking: false },
    messages: [
      { role: "system", content: "SYS1" },
      { role: "system", content: [{ type: "text", text: "SYS2" }] },
      { role: "user", content: "こんにちは" },
      { role: "assistant", content: "やあ" },
      { role: "user", content: [
        { type: "text", text: "画像も見て" },
        { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
        { type: "image_url", image_url: { url: "https://example.com/a.png" } },
      ] },
      { role: "user", content: "続きです" },
    ],
  };
  const native = buildGeminiNativePayload(body);
  assert.deepEqual(native.systemInstruction, { parts: [{ text: "SYS1" }, { text: "SYS2" }] });
  assert.equal(native.contents.length, 3);
  assert.equal(native.contents[0].role, "user");
  assert.equal(native.contents[1].role, "model");
  assert.equal(native.contents[2].role, "user");
  assert.equal(native.contents[2].parts.length, 3); /* text + inlineData + 続き */
  assert.deepEqual(native.contents[2].parts[1], { inlineData: { mimeType: "image/png", data: "QUJD" } });
  assert.equal(native.contents[2].parts[2].text, "続きです");
  assert.equal(native.generationConfig.thinkingConfig.includeThoughts, true);
  assert.equal(native.generationConfig.thinkingConfig.thinkingLevel, "medium");
  assert.equal(native.generationConfig.maxOutputTokens, 2048); /* 下限クランプ */
  assert.equal(native.generationConfig.temperature, 0.25);
  assert.equal(native.generationConfig.topP, 0.9);
  assert.deepEqual(native.generationConfig.stopSequences, ["STOP"]);
  assert.equal("seed" in native, false);
  assert.equal(JSON.stringify(native).includes("chat_template_kwargs"), false);

  const oai = convertGeminiJsonToOpenAI({
    candidates: [{
      index: 0,
      content: { parts: [{ text: "思考1", thought: true }, { text: "本文1" }, { text: "思考2", thought: true }, { text: "本文2" }] },
      finishReason: "MAX_TOKENS",
    }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 7, thoughtsTokenCount: 3, totalTokenCount: 20 },
  }, "highB-v1");
  assert.equal(oai.object, "chat.completion");
  assert.equal(oai.model, "highB-v1");
  assert.equal(oai.choices[0].message.content, "本文1本文2");
  assert.equal(oai.choices[0].message.reasoning_content, "思考1思考2");
  assert.equal(oai.choices[0].finish_reason, "length");
  assert.deepEqual(oai.usage, { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 });
  /* 候補なしでも空の choices を返す */
  const empty = convertGeminiJsonToOpenAI({ candidates: [] });
  assert.equal(empty.choices[0].message.content, "");
  assert.equal(empty.choices[0].message.reasoning_content, "");
  assert.equal(empty.choices[0].finish_reason, "stop");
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

/* ---------- 思考無限ループ抑止＋本文空リトライ（2026-12-20） ---------- */

test("detectReasoningLoop 単体: 24文字以上の同一文が4回以上連続でループ判定、通常文・短い反復・記号の並びは誤検知しない", () => {
  const { detectReasoningLoop } = mod;
  assert.equal(typeof detectReasoningLoop, "function");
  const line = 'Now check "空・エラー状態は同じ枠の中に出す" okay.\n';
  assert.equal(detectReasoningLoop(line.repeat(3)), false);
  assert.equal(detectReasoningLoop(line.repeat(4)), true);
  assert.equal(detectReasoningLoop(line.repeat(12)), true);
  /* 24 文字未満の短い繰り返しは対象外 */
  assert.equal(detectReasoningLoop("普通の文章です。".repeat(12)), false);
  /* 同じ記号だけの並び（---- 等）は誤検知しない */
  assert.equal(detectReasoningLoop("------------------------".repeat(6)), false);
  /* 普通の長文 */
  assert.equal(detectReasoningLoop("これは普通の長い文章で、同じ文の繰り返しにはなっていません。".repeat(2)), false);
});

test("highB-v1 ループ抑止（Groq 逃がし SSE）: 思考が同じ文を4回以上繰り返したら打ち切り、reasoning_effort low で1回だけ自動リトライし本文と [DONE] 1回を返す", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  const loopLine = 'Now check "空・エラー状態は同じ枠の中に出す" okay.\n';
  const loopSse =
    sseText({ role: "assistant", reasoning: loopLine }) +
    sseText({ reasoning: loopLine }) +
    sseText({ reasoning: loopLine }) +
    sseText({ reasoning: loopLine }) +
    sseText({ reasoning: loopLine }) +
    sseText({ reasoning: loopLine }) +
    "data: [DONE]\n\n";
  const finishChunk =
    "data: " + JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "\n\n";
  const okSse =
    sseText({ role: "assistant", reasoning: "短く確認" }) +
    sseText({ content: "```html\n<!doctype html><p>ok</p>\n```" }) +
    finishChunk +
    "data: [DONE]\n\n";
  let groqCalls = 0;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const body = JSON.parse(init.body);
    seen.push({ url: u, body });
    if (u.startsWith("https://generativelanguage.googleapis.com/")) {
      return new Response(JSON.stringify({ error: { message: "quota exceeded" } }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": "120" },
      });
    }
    if (u.startsWith("https://api.groq.com/")) {
      groqCalls += 1;
      if (groqCalls === 1) return streamResponse(loopSse, "text/event-stream; charset=utf-8", 9);
      return streamResponse(okSse, "text/event-stream; charset=utf-8", 7);
    }
    return jsonResponse({ error: { message: "unexpected " + u } }, 500);
  };
  try {
    const req = new Request("https://relay.example/v1/chat/completions", {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({
        model: "highB-v1",
        stream: true,
        reasoning_effort: "high",
        messages: [
          { role: "system", content: "あなたはQwenFreeです。" },
          { role: "user", content: "TODOアプリをHTMLで作って。空・エラー状態は同じ枠の中に出すこと。" },
        ],
      }),
    });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-QwenFree-Fallback-Model"), "groq/openai/gpt-oss-120b");
    /* ストリームを読み切ってから、リトライの有無を確認する */
    const raw = await res.text();
    const groqCallsSeen = seen.filter((s) => s.url.startsWith("https://api.groq.com/"));
    assert.equal(groqCallsSeen.length, 2, "1 回目のループ後に low で 1 回だけ自動リトライする");
    assert.equal(groqCallsSeen[0].body.reasoning_effort, "high");
    assert.equal(groqCallsSeen[1].body.reasoning_effort, "low");
    assert.equal((raw.match(/data: \[DONE\]/g) || []).length, 1, "[DONE] は 1 回だけ");
    const parsed = parseSse(raw);
    assert.equal(parsed.sawDone, true);
    assert.equal(parsed.content, "```html\n<!doctype html><p>ok</p>\n```");
    /* ループは 4 回目の手前で打ち切られ、無限反復が流れ続けない */
    assert.equal((parsed.reasoning.match(/Now check/g) || []).length <= 3, true);
    assert.deepEqual(parsed.finishReasons, ["stop"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("highB-v1 本文空リカバリー（SSE）: 思考だけで終了（length 打ち切り）したら reasoning_effort low で1回だけ自動リトライして本文を補完する", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  const finishLength =
    "data: " + JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "length" }] }) + "\n\n";
  const emptySse =
    sseText({ role: "assistant", reasoning: "長い思考だけで終わる" }) +
    finishLength +
    "data: [DONE]\n\n";
  const finishStop =
    "data: " + JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "\n\n";
  const okSse =
    sseText({ role: "assistant", reasoning: "短く確認" }) +
    sseText({ content: "```html\n<p>filled</p>\n```" }) +
    finishStop +
    "data: [DONE]\n\n";
  let groqCalls = 0;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    seen.push({ url: u, body: JSON.parse(init.body) });
    if (u.startsWith("https://generativelanguage.googleapis.com/")) {
      return new Response(JSON.stringify({ error: { message: "quota exceeded" } }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": "120" },
      });
    }
    if (u.startsWith("https://api.groq.com/")) {
      groqCalls += 1;
      if (groqCalls === 1) return streamResponse(emptySse, "text/event-stream; charset=utf-8", 5);
      return streamResponse(okSse, "text/event-stream; charset=utf-8", 4);
    }
    return jsonResponse({ error: { message: "unexpected " + u } }, 500);
  };
  try {
    const req = new Request("https://relay.example/v1/chat/completions", {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({
        model: "highB-v1",
        stream: true,
        reasoning_effort: "high",
        messages: [{ role: "user", content: "TODOアプリをHTMLで作って" }],
      }),
    });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    /* ストリームを読み切ってから、リトライの有無を確認する */
    const raw = await res.text();
    const groqCallsSeen = seen.filter((s) => s.url.startsWith("https://api.groq.com/"));
    assert.equal(groqCallsSeen.length, 2);
    assert.equal(groqCallsSeen[0].body.reasoning_effort, "high");
    assert.equal(groqCallsSeen[1].body.reasoning_effort, "low");
    assert.equal((raw.match(/data: \[DONE\]/g) || []).length, 1);
    const parsed = parseSse(raw);
    assert.equal(parsed.sawDone, true);
    assert.equal(parsed.content, "```html\n<p>filled</p>\n```");
    assert.deepEqual(parsed.finishReasons, ["stop"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("highB-v1 本文空リカバリー（非ストリーム JSON）: content が空なら reasoning_effort low で1回だけ自動リトライし本文を補完する", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  let groqCalls = 0;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    seen.push({ url: u, body: JSON.parse(init.body) });
    if (u.startsWith("https://generativelanguage.googleapis.com/")) {
      return new Response(JSON.stringify({ error: { message: "quota exceeded" } }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": "120" },
      });
    }
    if (u.startsWith("https://api.groq.com/")) {
      groqCalls += 1;
      if (groqCalls === 1) {
        return jsonResponse({
          id: "chatcmpl-empty",
          choices: [{ index: 0, message: { role: "assistant", content: "", reasoning: "長い思考だけで終わった" }, finish_reason: "length" }],
        });
      }
      return jsonResponse({
        id: "chatcmpl-retry",
        choices: [{ index: 0, message: { role: "assistant", content: "おつかれ", reasoning_content: "短く確認" }, finish_reason: "stop" }],
      });
    }
    return jsonResponse({ error: { message: "unexpected " + u } }, 500);
  };
  try {
    const req = new Request("https://relay.example/v1/chat/completions", {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ model: "highB-v1", stream: false, reasoning_effort: "high", messages: [{ role: "user", content: "今日ちょっと疲れたわ" }] }),
    });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("Content-Type") || "", /application\/json/);
    const groqCallsSeen = seen.filter((s) => s.url.startsWith("https://api.groq.com/"));
    assert.equal(groqCallsSeen.length, 2);
    assert.equal(groqCallsSeen[0].body.reasoning_effort, "high");
    assert.equal(groqCallsSeen[1].body.reasoning_effort, "low");
    const data = await res.json();
    assert.equal(data.choices[0].message.content, "おつかれ");
    assert.equal(data.choices[0].message.reasoning_content, "短く確認");
  } finally {
    globalThis.fetch = realFetch;
  }
});
