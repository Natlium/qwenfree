// デュアル思考（2枠 UI ＋ 中継再注入）の結合・単体テスト。
// 実行: node --test test/dual-thinking.test.mjs（要 esbuild）
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const relayDir = join(here, "..");
const outDir = mkdtempSync(join(tmpdir(), "dual-int-"));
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
const env = {
  GEMINI_API_KEY: "test-gemini",
  GROQ_API_KEY: "test-groq",
  ORCAROUTER_API_KEY: "test-orcarouter",
  DEFAULT_API_KEY: "test-default",
};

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
  const out = { reasoning: "", memo: "", content: "", sawDone: false, finishReasons: [], roles: [], rawChunks: [] };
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
    out.rawChunks.push(payload);
    const choice = (obj.choices || [])[0] || {};
    const d = choice.delta || {};
    if (d.role) out.roles.push(d.role);
    if (choice.finish_reason) out.finishReasons.push(choice.finish_reason);
    out.reasoning += d.reasoning_content || d.reasoning || "";
    out.memo += d.reasoning_memo || "";
    out.content += typeof d.content === "string" ? d.content : "";
  }
  return out;
}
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
function highBRequest(payload, stream = true) {
  return new Request("https://relay.example/v1/chat/completions", {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json", Accept: stream ? "text/event-stream" : "application/json" },
    body: JSON.stringify(Object.assign({ model: "highB-v1", stream }, payload)),
  });
}

/* ---------- DualThinkingSplitter 単体 ---------- */

test("DualThinkingSplitter 単体: <memo> タグを分離し、チャンク境界（<me + mo>）・空白付きタグ・非タグの <memory> を安全に扱う", () => {
  const { DualThinkingSplitter } = mod;
  assert.equal(typeof DualThinkingSplitter, "function");

  const sp = new DualThinkingSplitter();
  let main = "";
  let memo = "";
  const chunks = ["思考1<me", "mo>・事実A\n・却下案B</m", "emo>思考2", "<memory>は残す"];
  for (const c of chunks) {
    const p = sp.push(c);
    main += p.main;
    memo += p.memo;
  }
  const tail = sp.finish();
  main += tail.main;
  memo += tail.memo;
  assert.equal(main, "思考1思考2<memory>は残す");
  assert.equal(memo, "・事実A\n・却下案B");
  assert.equal((main + memo).includes("<memo>"), false);
  assert.equal((main + memo).includes("</memo>"), false);

  /* 空白付きタグ（<memo > / </memo >）と大文字小文字 */
  const sp2 = new DualThinkingSplitter();
  const a = sp2.push("前<MEMO >メモ</MEMO >後");
  const b = sp2.finish();
  assert.equal(a.main + b.main, "前後");
  assert.equal(a.memo + b.memo, "メモ");

  /* 未閉じタグ: <memo> は開いたまま終わってもメモ中身を安全に吐き出す */
  const sp3 = new DualThinkingSplitter();
  const c = sp3.push("思考A<memo>途中のメモ");
  const d = sp3.finish();
  assert.equal(c.main + d.main, "思考A");
  assert.equal(c.memo + d.memo, "途中のメモ");
  assert.equal((c.memo + d.memo).includes("<"), false);

  /* タグ途中で終了（<me）は現在の枠へそのまま吐き出す */
  const sp4 = new DualThinkingSplitter();
  const e = sp4.push("本文<me");
  const f = sp4.finish();
  assert.equal(e.main + f.main, "本文<me");
  assert.equal(e.memo + f.memo, "");
});

/* ---------- プロンプト層・再注入・ヘッダー ---------- */

test("highB-v1 デュアル思考（デフォルト ON）: 2枠の層と前ターンの重要メモ（600字上限）を system 指示へ再注入し、ヘッダーを付ける", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  const upstreamSse = geminiSse([
    geminiSseEvent([{ text: "思考: 既存の制約を確認", thought: true }]),
    geminiSseEvent([{ text: "```html\n<!doctype html><p>ok</p>\n```" }], "STOP"),
  ]);
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return streamResponse(upstreamSse, "text/event-stream; charset=utf-8", 5);
  };
  try {
    const longMemo = "不変の制約: 既存の色を変えない\n" + "あ".repeat(800);
    const req = highBRequest({
      dual_memo: longMemo,
      reasoning_effort: "medium",
      messages: [
        { role: "system", content: "あなたはQwenFreeです。" },
        { role: "user", content: "TODOアプリをHTMLで作って" },
      ],
    });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-QwenFree-Dual-Thinking"), "1");
    assert.match(res.headers.get("Access-Control-Expose-Headers") || "", /X-QwenFree-Dual-Thinking/);
    const parsed = parseSse(await res.text());
    assert.equal(parsed.content, "```html\n<!doctype html><p>ok</p>\n```");
    assert.equal(parsed.sawDone, true);

    assert.equal(seen.length, 1);
    const system = seen[0].body.systemInstruction.parts[0].text;
    assert.match(system, /^あなたはQwenFreeです。/);
    assert.match(system, /\[QwenFree highB-v1/);
    assert.match(system, /\[QwenFree Dual Thinking/);
    assert.match(system, /2枠/);
    assert.match(system, /不変の制約（守り続ける条件・禁止事項）/);
    assert.match(system, /確定した事実（採用した方針・決めた値）/);
    assert.match(system, /却下した案と理由/);
    assert.match(system, /最終チェック項目/);
    assert.match(system, /<memo>/);
    assert.match(system, /本文（content・ユーザーに見える出力）に絶対に書かない/);
    /* 既存ルール（round7/round8・[CHECK]・初期ゲームオーバー防止）は維持 */
    assert.match(system, /\[CHECK\] 行は思考欄にだけ書く/);
    assert.match(system, /state==='ready' の初期描画/);
    /* 重要メモは 600 字に切り詰めて再注入 */
    const mm = system.match(/\[重要メモ（前ターン確定）\]\n([\s\S]*?)\n（前ターン/);
    assert.ok(mm, "再注入ブロックがある");
    assert.equal(mm[1].length, 600);
    assert.equal(mm[1].startsWith("不変の制約: 既存の色を変えない\n"), true);
    assert.equal(mm[1].endsWith("あ"), true);
    /* 再注入は systemInstruction の末尾（会話の直前）で、ユーザー発言には混ざらない */
    assert.equal(system.trimEnd().endsWith("ユーザーへ貼らない）"), true);
    const userParts = seen[0].body.contents[seen[0].body.contents.length - 1].parts;
    assert.equal(userParts[0].text, "TODOアプリをHTMLで作って");
    /* クライアント専用の項目は上流へ送らない */
    assert.equal("dual_thinking" in seen[0].body, false);
    assert.equal("dual_memo" in seen[0].body, false);
    assert.equal(JSON.stringify(seen[0].body).includes("reasoning_memo"), false);
    assert.deepEqual(seen[0].body.generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: "medium" });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("highB-v1: dual_memo が無いときは最後の assistant の reasoning_memo を再注入し、不正な型は無視して落ちない", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  const upstreamSse = geminiSse([
    geminiSseEvent([{ text: "短く確認" }], "STOP"),
  ]);
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init.body) });
    return streamResponse(upstreamSse, "text/event-stream; charset=utf-8", 6);
  };
  try {
    const req = highBRequest({
      messages: [
        { role: "system", content: "SYS" },
        { role: "user", content: "1ターン目" },
        { role: "assistant", content: "了解", reasoning_memo: "- 事実: 名前はタロウ\n- 制約: 敬語" },
        { role: "user", content: "続けて" },
      ],
    });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    await res.text();
    const system = seen[0].body.systemInstruction.parts[0].text;
    assert.match(system, /\[重要メモ（前ターン確定）\]\n- 事実: 名前はタロウ\n- 制約: 敬語/);
    /* reasoning_memo フィールドは上流の会話メッセージから落とす */
    assert.equal(JSON.stringify(seen[0].body.contents).includes("reasoning_memo"), false);

    /* 不正な型（数値・オブジェクト・空）でも 500 にせず、何も足さない */
    const seenBefore = seen.length;
    for (const bad of [12345, { a: 1 }, ["x"], "", "   "]) {
      const req2 = highBRequest({
        dual_memo: bad,
        messages: [{ role: "system", content: "SYS" }, { role: "user", content: "こんにちは" }],
      });
      const res2 = await worker.fetch(req2, env);
      assert.equal(res2.status, 200);
      await res2.text();
    }
    for (let i = seenBefore; i < seen.length; i++) {
      const sys = seen[i].body.systemInstruction.parts[0].text;
      assert.equal(sys.includes("[重要メモ（前ターン確定）]\n"), false);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* ---------- SSE 分離（リアルタイム） ---------- */

test("highB-v1 デュアル思考（SSE）: 思考の <memo> を reasoning_memo へリアルタイム分離し、タグは残さない", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    const upstreamSse = geminiSse([
      geminiSseEvent([{ text: "思考A<me", thought: true }]),
      geminiSseEvent([{ text: "mo>\n- 制約: 幅390px\n- 事実: 縦積み</m", thought: true }]),
      geminiSseEvent([{ text: "emo>思考B [CHECK] OK", thought: true }]),
      geminiSseEvent([{ text: "```html\n<!doctype html><p>done</p>\n```" }], "STOP"),
    ]);
    return streamResponse(upstreamSse, "text/event-stream; charset=utf-8", 3);
  };
  try {
    const res = await worker.fetch(highBRequest({ messages: [{ role: "user", content: "TODOをHTMLで作って" }] }), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-QwenFree-Dual-Thinking"), "1");
    const parsed = parseSse(await res.text());
    assert.equal(parsed.reasoning, "思考A思考B [CHECK] OK");
    assert.equal(parsed.memo, "\n- 制約: 幅390px\n- 事実: 縦積み");
    assert.equal(parsed.reasoning.includes("<memo>"), false);
    assert.equal(parsed.reasoning.includes("</memo>"), false);
    assert.equal(parsed.memo.includes("<memo>"), false);
    assert.equal(parsed.content, "```html\n<!doctype html><p>done</p>\n```");
    assert.equal(parsed.sawDone, true);
    /* reasoning_memo は複数チャンクに分かれて届く（リアルタイム分離） */
    assert.ok(parsed.rawChunks.some((c) => c.includes('"reasoning_memo"')), "reasoning_memo のチャンクがある");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("HighBSseGuard 単体: 未確定分（未閉じタグ等）を finish で安全に flush し、initialMemo を引き継ぐ", () => {
  const { HighBSseGuard } = mod;
  assert.equal(typeof HighBSseGuard, "function");

  /* 未閉じタグ（<me で終わる）は finish で reasoning_content として吐き出す */
  const g = new HighBSseGuard("highB-v1", { dualThinking: true });
  const line = "data: " + JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "本文<me" } }] }) + "\n\n";
  let out = g.push(line) + g.finish();
  let parsed = parseSse(out);
  assert.equal(parsed.reasoning, "本文<me");
  assert.equal(parsed.memo, "");

  /* 未閉じの <memo> でも中身は重要メモに入り、タグは出さない */
  const g2 = new HighBSseGuard("highB-v1", { dualThinking: true });
  const line2 = "data: " + JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "<memo>途中メモ" } }] }) + "\n\n";
  out = g2.push(line2) + g2.finish();
  parsed = parseSse(out);
  assert.equal(parsed.reasoning, "");
  assert.equal(parsed.memo, "途中メモ");
  assert.equal(out.includes("<memo>"), false);

  /* initialMemo（前の試行の途中メモ）を引き継ぎ、新しいメモは追記分だけ delta で流す */
  const g3 = new HighBSseGuard("highB-v1", { dualThinking: true, initialMemo: "- 前回のメモ" });
  assert.equal(g3.memoText(), "- 前回のメモ");
  const line3 = "data: " + JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "<memo>- 追加</memo>思考" } }] }) + "\n\n";
  out = g3.push(line3) + g3.finish();
  parsed = parseSse(out);
  assert.equal(parsed.memo, "- 追加");
  assert.equal(parsed.reasoning, "思考");
  assert.match(g3.memoText(), /- 前回のメモ/);
  assert.match(g3.memoText(), /- 追加/);
});

/* ---------- 本文漏れ保険・JSON・後方互換 ---------- */

test("本文（content）に漏れた <memo>...</memo> を SSE/JSON 両方で除去する（チャンク境界跨ぎ）", async () => {
  const realFetch = globalThis.fetch;
  /* SSE: content に分割された <memo> タグが漏れる */
  globalThis.fetch = async () => {
    const upstreamSse = geminiSse([
      geminiSseEvent([{ text: "通常思考", thought: true }]),
      geminiSseEvent([{ text: "```html\n<p>a</p>\n```<me" }]),
      geminiSseEvent([{ text: "mo>漏メモ</memo>" }], "STOP"),
    ]);
    return streamResponse(upstreamSse, "text/event-stream; charset=utf-8", 4);
  };
  try {
    const res = await worker.fetch(highBRequest({ messages: [{ role: "user", content: "htmlを作って" }] }), env);
    const parsed = parseSse(await res.text());
    assert.equal(parsed.content, "```html\n<p>a</p>\n```");
    assert.equal(parsed.content.includes("漏メモ"), false);
    assert.equal(parsed.reasoning, "通常思考");
  } finally {
    globalThis.fetch = realFetch;
  }

  /* 非ストリーム JSON: reasoning を分離し、content の漏れも除去 */
  globalThis.fetch = async () => jsonResponse(geminiNativeJson([
    { text: "思考メイン<mem", thought: true },
    { text: "o>- 確定: 緑テーマ</memo>思考の続き", thought: true },
    { text: "<memo>漏れ</memo>```html\n<p>json</p>\n```" },
  ]));
  try {
    const res = await worker.fetch(highBRequest({ stream: false, messages: [{ role: "user", content: "htmlを作って" }] }, false), env);
    const data = await res.json();
    const msg = data.choices[0].message;
    assert.equal(msg.reasoning_content, "思考メイン思考の続き");
    assert.equal(msg.reasoning_memo, "- 確定: 緑テーマ");
    assert.equal(msg.content, "```html\n<p>json</p>\n```");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("HighBCheckLeakFilter（stripMemo）単体: <memo> ブロックを消しつつ通常の < やコードは壊さない", () => {
  const { HighBCheckLeakFilter } = mod;
  const f = new HighBCheckLeakFilter({ stripMemo: true });
  let out = "";
  for (const part of ["```html\n<p>ok</p>\n", "<me", "mo>秘密</memo>", "<div>残す</div>```"]) {
    out += f.push(part);
  }
  out += f.finish();
  assert.equal(out, "```html\n<p>ok</p>\n<div>残す</div>```");

  /* stripMemo なしは従来どおり <memo> に触れない（後方互換） */
  const f2 = new HighBCheckLeakFilter();
  assert.equal(f2.push("<memo>x</memo>abc") + f2.finish(), "<memo>x</memo>abc");
});

test("highB-v1 dual_thinking:false: 層・再注入・ヘッダー・分離のすべてが従来どおり（完全後方互換）", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  const upstreamSse = geminiSse([
    geminiSseEvent([{ text: "思考<memo>タグもそのまま</memo>続き", thought: true }]),
    geminiSseEvent([{ text: "<memo>本文もそのまま</memo>```html\n<p>ok</p>\n```" }], "STOP"),
  ]);
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init.body) });
    return streamResponse(upstreamSse, "text/event-stream; charset=utf-8", 5);
  };
  try {
    const req = highBRequest({
      dual_thinking: false,
      dual_memo: "- これは送られないはず",
      messages: [{ role: "system", content: "SYS" }, { role: "user", content: "こんにちは" }],
    });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-QwenFree-Dual-Thinking"), null);
    const parsed = parseSse(await res.text());
    assert.equal(parsed.reasoning, "思考<memo>タグもそのまま</memo>続き");
    assert.equal(parsed.memo, "");
    assert.equal(parsed.content, "<memo>本文もそのまま</memo>```html\n<p>ok</p>\n```");
    const system = seen[0].body.systemInstruction.parts[0].text;
    assert.equal(system.includes("[QwenFree Dual Thinking"), false);
    assert.equal(system.includes("[重要メモ（前ターン確定）]\n"), false);
    assert.equal(system.includes("デュアル思考"), false);
    assert.equal("dual_thinking" in seen[0].body, false);
    assert.equal("dual_memo" in seen[0].body, false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("highB-v1 リトライ引き継ぎ: 1回目で取れた重要メモは、本文空で low リトライしても消えず壊れない（SSE）", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  const finishStop = "data: " + JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "\n\n";
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      /* 1回目: 思考で重要メモを出したが本文が空のまま終了（length 扱い） */
      const first = geminiSse([
        geminiSseEvent([{ text: "<memo>- 制約: 既存の色\n- 却下: 赤</memo>思考だけ", thought: true }]),
        geminiSseEvent([{ text: "" }], "MAX_TOKENS"),
      ]);
      return streamResponse(first, "text/event-stream; charset=utf-8", 6);
    }
    /* 2回目: 本文あり・メモなし */
    const second = geminiSse([
      geminiSseEvent([{ text: "短く確認", thought: true }]),
      geminiSseEvent([{ text: "```html\n<p>retry</p>\n```" }], "STOP"),
    ]);
    return streamResponse(second, "text/event-stream; charset=utf-8", 5);
  };
  try {
    const res = await worker.fetch(highBRequest({ messages: [{ role: "user", content: "htmlを作って" }] }), env);
    assert.equal(res.status, 200);
    const raw = await res.text();
    assert.equal(calls, 2);
    assert.equal((raw.match(/data: \[DONE\]/g) || []).length, 1);
    const parsed = parseSse(raw);
    assert.equal(parsed.memo, "- 制約: 既存の色\n- 却下: 赤");
    assert.equal(parsed.content, "```html\n<p>retry</p>\n```");
    assert.equal(raw.includes("<memo>"), false);
    assert.equal(raw.includes("</memo>"), false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* ---------- v6.10 追加: 固定メモの優先と usage（確定 tok/s） ---------- */

test("highB-v1: 固定した dual_memo は最後の assistant の自動抽出メモより優先し、600字上限で再注入される", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  const upstreamSse = geminiSse([
    geminiSseEvent([{ text: "確認" }], "STOP"),
  ]);
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init.body) });
    return streamResponse(upstreamSse, "text/event-stream; charset=utf-8", 6);
  };
  try {
    const pinned = "- 制約: 固定したメモは変えない\n- 事実: 手動編集を優先  " + "漢".repeat(700);
    const req = highBRequest({
      dual_memo: pinned,
      messages: [
        { role: "system", content: "SYS" },
        { role: "user", content: "前の依頼" },
        { role: "assistant", content: "前の回答", reasoning_memo: "- 自動抽出: 上書きされてはいけないメモ" },
        { role: "user", content: "次の依頼" },
      ],
    });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    await res.text();
    const system = seen[0].body.systemInstruction.parts[0].text;
    const mm = system.match(/\[重要メモ（前ターン確定）\]\n([\s\S]*?)\n（前ターン/);
    assert.ok(mm, "再注入ブロックがある");
    assert.equal(mm[1].length, 600);
    assert.equal(mm[1].startsWith("- 制約: 固定したメモは変えない\n- 事実: 手動編集を優先"), true);
    assert.equal(system.includes("上書きされてはいけないメモ"), false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("highB-v1 デュアル思考（SSE）: Gemini の usageMetadata を usage チャンクとして 1 回だけ返す（確定 tok/s 用）", async () => {
  const realFetch = globalThis.fetch;
  const finalEvent = Object.assign(
    geminiSseEvent([{ text: "思考Memo", thought: true }, { text: "本文です。" }], "STOP"),
    { usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10, thoughtsTokenCount: 4, totalTokenCount: 34 } },
  );
  const upstreamSse = geminiSse([
    geminiSseEvent([{ text: "思考", thought: true }]),
    finalEvent,
  ]);
  globalThis.fetch = async () => streamResponse(upstreamSse, "text/event-stream; charset=utf-8", 5);
  try {
    const res = await worker.fetch(highBRequest({ messages: [{ role: "system", content: "SYS" }, { role: "user", content: "こんにちは" }] }), env);
    assert.equal(res.status, 200);
    const raw = await res.text();
    const parsed = parseSse(raw);
    assert.equal(parsed.content, "本文です。");
    assert.equal(parsed.sawDone, true);
    const usageChunks = parsed.rawChunks.map((c) => JSON.parse(c)).filter((o) => o && o.usage);
    assert.equal(usageChunks.length, 1);
    assert.deepEqual(usageChunks[0].usage, { prompt_tokens: 20, completion_tokens: 14, total_tokens: 34 });
    assert.deepEqual(usageChunks[0].choices, []);
    /* [DONE] は 1 回だけ・usage は完了チャンクの後 */
    assert.equal((raw.match(/data: \[DONE\]/g) || []).length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* 429 → Groq 逃がし（Gemini のクールダウンを後続テストへ持ち込まないよう、このファイルの最後に置く） */
test("highB-v1 デュアル思考（Groq 逃がし SSE・reasoning フィールド）: reasoning でも <memo> を分離し、本文へは漏らさない", async () => {
  const realFetch = globalThis.fetch;
  const groqSse =
    sseText({ role: "assistant", reasoning: "思考<me" }) +
    sseText({ reasoning: "mo>- 却下: Canvas案（理由: 音が別）</memo>確認" }) +
    sseText({ reasoning: " [CHECK] OK" }) +
    sseText({ content: "<memo>漏れたメモ</memo>```html\n<p>ok</p>\n```" }) +
    "data: [DONE]\n\n";
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith("https://generativelanguage.googleapis.com/")) {
      return new Response(JSON.stringify({ error: { message: "quota exceeded" } }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": "120" },
      });
    }
    if (u.startsWith("https://api.groq.com/")) return streamResponse(groqSse, "text/event-stream; charset=utf-8", 4);
    return jsonResponse({ error: { message: "unexpected " + u } }, 500);
  };
  try {
    const res = await worker.fetch(highBRequest({ messages: [{ role: "user", content: "ゲームを作って" }] }), env);
    assert.equal(res.status, 200);
    const parsed = parseSse(await res.text());
    assert.equal(parsed.reasoning, "思考確認 [CHECK] OK");
    assert.equal(parsed.memo, "- 却下: Canvas案（理由: 音が別）");
    assert.equal(parsed.content, "```html\n<p>ok</p>\n```");
    assert.equal(parsed.content.includes("<memo>"), false);
    assert.equal(parsed.content.includes("漏れたメモ"), false);
  } finally {
    globalThis.fetch = realFetch;
  }
});
