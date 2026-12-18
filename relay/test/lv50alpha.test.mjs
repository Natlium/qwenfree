// Lv50+α（思考内コードの複写・連結: [[S1]]...[[/S1]] → [[1]] 展開）ユニットテスト。
// 実行: node --test test/lv50alpha.test.mjs （github-qwenfree/relay で。要 esbuild）
// TypeScript のモジュールは esbuild で一時ファイルへバンドルしてから読み込む。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const relayDir = join(here, "..");
const outDir = mkdtempSync(join(tmpdir(), "lv50alpha-test-"));
const outFile = join(outDir, "lv50alpha.mjs");
await build({
  entryPoints: [join(relayDir, "src/lv50alpha.ts")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  outfile: outFile,
  logLevel: "warning",
});
const mod = await import(pathToFileURL(outFile).href);
const {
  LV50_ALPHA_MODEL,
  LV50_ALPHA_DISPLAY_NAME,
  buildLv50AlphaLayer,
  Lv50AlphaSnippetState,
  Lv50AlphaSseTransform,
  expandLv50AlphaJsonText,
  MAX_EXPANSIONS,
  MAX_EXPANDED_CHARS,
  MAX_CHOICE_STATES,
  MAX_TOTAL_EXPANSIONS,
  MAX_TOTAL_EXPANDED_CHARS,
} = mod;
test.after(() => rmSync(outDir, { recursive: true, force: true }));

/* ---------- テスト用 SSE ビルダー / パーサー ---------- */

function sseEvent(delta, extra = {}) {
  const payload = {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 1797589000,
    model: "test",
    choices: [{ index: 0, delta, finish_reason: null }],
    ...extra,
  };
  return "data: " + JSON.stringify(payload) + "\n\n";
}

/** 複数 choice を 1 イベントに並べた SSE テキスト */
function sseChoices(choices, extra = {}) {
  const payload = {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 1797589000,
    model: "test",
    choices,
    ...extra,
  };
  return "data: " + JSON.stringify(payload) + "\n\n";
}

/** SSE テキストを解析して reasoning / content を組み立て直す（変換結果の検証用） */
function parseSse(text) {
  const out = { reasoning: "", content: "", sawDone: false, events: [], badLines: [] };
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") {
      out.sawDone = true;
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(payload);
    } catch {
      out.badLines.push(payload);
      continue;
    }
    out.events.push(obj);
    for (const choice of obj.choices || []) {
      const d = choice.delta || {};
      if (typeof d.reasoning_content === "string") out.reasoning += d.reasoning_content;
      if (typeof d.reasoning === "string") out.reasoning += d.reasoning;
      if (typeof d.content === "string") out.content += d.content;
    }
  }
  return out;
}

/** SSE テキストを choice.index ごとに分けて reasoning / content を組み立て直す */
function parseSseByChoice(text) {
  const out = { byIndex: new Map(), sawDone: false, badLines: [], events: [] };
  const entryFor = (choice, arrayIndex) => {
    const idx = typeof choice.index === "number" ? choice.index : arrayIndex;
    if (!out.byIndex.has(idx)) out.byIndex.set(idx, { reasoning: "", content: "" });
    return out.byIndex.get(idx);
  };
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") {
      out.sawDone = true;
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(payload);
    } catch {
      out.badLines.push(payload);
      continue;
    }
    out.events.push(obj);
    const choices = obj.choices || [];
    for (let ci = 0; ci < choices.length; ci++) {
      const choice = choices[ci];
      const entry = entryFor(choice, ci);
      const d = choice.delta || {};
      if (typeof d.reasoning_content === "string") entry.reasoning += d.reasoning_content;
      if (typeof d.reasoning === "string") entry.reasoning += d.reasoning;
      if (typeof d.content === "string") entry.content += d.content;
    }
  }
  return out;
}

/**
 * SSE テキストを choice の状態キー（明示 index が非負整数なら `i:<index>`、それ以外は配列添字で `pos:<添字>`）ごとに
 * 分けて reasoning / content を組み立て直す（変換器の名前空間分離と同じ規則）。
 */
function parseSseByKey(text) {
  const out = { byKey: new Map(), sawDone: false, badLines: [], events: [] };
  const entryFor = (choice, arrayIndex) => {
    const key =
      typeof choice.index === "number" && Number.isInteger(choice.index) && choice.index >= 0
        ? `i:${choice.index}`
        : `pos:${arrayIndex}`;
    if (!out.byKey.has(key)) out.byKey.set(key, { reasoning: "", content: "" });
    return out.byKey.get(key);
  };
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") {
      out.sawDone = true;
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(payload);
    } catch {
      out.badLines.push(payload);
      continue;
    }
    out.events.push(obj);
    /* flush イベントは choice が 1 件ずつ独立した配列になるため、通常イベントの集計からは除く */
    if (obj.id === "qwenfree-lv50alpha-flush") continue;
    const choices = obj.choices || [];
    for (let ci = 0; ci < choices.length; ci++) {
      const choice = choices[ci];
      const entry = entryFor(choice, ci);
      const d = choice.delta || {};
      if (typeof d.reasoning_content === "string") entry.reasoning += d.reasoning_content;
      if (typeof d.reasoning === "string") entry.reasoning += d.reasoning;
      if (typeof d.content === "string") entry.content += d.content;
    }
  }
  return out;
}

/** 入力 SSE テキストを指定サイズのかたまりに分けて変換器へ渡す */
function transformInChunks(transform, sseText, chunkSize) {
  let out = "";
  for (let i = 0; i < sseText.length; i += chunkSize) {
    out += transform.push(sseText.slice(i, i + chunkSize));
  }
  out += transform.finish();
  return out;
}

/* ---------- 1. モデル定義とプロンプト層 ---------- */

test("モデル ID と表示名（ID は ASCII・表示名は Lv50+α）", () => {
  assert.equal(LV50_ALPHA_MODEL, "lv50-alpha");
  assert.equal(LV50_ALPHA_DISPLAY_NAME, "Lv50+α");
});

test("システム層: 図書館 v2 の棚分けとチャンク思考＋複写・連結ルールを持つ", () => {
  const daily = buildLv50AlphaLayer("今日ちょっと疲れたわ", "GAME_SHELF");
  assert.equal(daily.kind, "daily");
  assert.match(daily.text, /\[QwenFree Lv50\+α/);
  assert.match(daily.text, /daily 棚/);
  assert.match(daily.text, /チャンク思考/);
  assert.match(daily.text, /\[\[S1\]\]\.\.\.\[\[/);
  assert.match(daily.text, /\[\[1\]\]/);
  assert.match(daily.text, /日常会話などコードが不要なときはタグを一切使わず/);
  assert.match(daily.text, /見出し/);
  assert.equal(daily.text.includes("ui 棚"), false);

  const ui = buildLv50AlphaLayer("HTMLでTODOアプリを作って", "GAME_SHELF");
  assert.equal(ui.kind, "ui");
  assert.match(ui.text, /ui 棚/);
  assert.match(ui.text, /複写・連結/);

  const game = buildLv50AlphaLayer("ブロック崩しゲームを作って", "GAME_SHELF");
  assert.equal(game.kind, "game");
  assert.match(game.text, /ui 棚/);
  assert.match(game.text, /GAME_SHELF/);

  const dev = buildLv50AlphaLayer("このエラーのデバッグを直して", "GAME_SHELF");
  assert.equal(dev.kind, "dev");
  assert.match(dev.text, /dev 棚/);
});

/* ---------- 2. 基本の展開（思考で保存 → 本文で参照） ---------- */

test("基本: reasoning の [[S1]]...[[/S1]] を content の [[1]] で即時展開する", () => {
  const t = new Lv50AlphaSseTransform();
  const input =
    sseEvent({ role: "assistant", reasoning_content: "[[S1]]<div>hello</div>[[/S1]]" }) +
    sseEvent({ content: "結果:\n" }) +
    sseEvent({ content: "[[1]]" }) +
    sseEvent({ content: "\n以上" }) +
    "data: [DONE]\n\n";
  const output = transformInChunks(t, input, input.length);
  const parsed = parseSse(output);
  assert.equal(parsed.badLines.length, 0);
  assert.equal(parsed.sawDone, true);
  assert.equal(parsed.content, "結果:\n<div>hello</div>\n以上");
  assert.equal(parsed.reasoning, "[[S1]]<div>hello</div>[[/S1]]", "思考テキストは変更しない");
  assert.equal(t.state.stats.snippets, 1);
  assert.equal(t.state.stats.expansions, 1);
  assert.equal(t.state.stats.missingRefs, 0);
});

test("チャンク境界: 1 文字ずつに分割しても [[S1]] / [[/S1]] / [[1]] を正しく判定する", () => {
  for (const size of [1, 2, 3, 5, 7, 13]) {
    const t = new Lv50AlphaSseTransform();
    const input =
      sseEvent({ reasoning_content: "考え中 [[S1]]<button>押す</button>[[/S1]] 終わり" }) +
      sseEvent({ content: "こちらです。\n\n[[1]]" }) +
      "data: [DONE]\n\n";
    const output = transformInChunks(t, input, size);
    const parsed = parseSse(output);
    assert.equal(parsed.badLines.length, 0, "size=" + size);
    assert.equal(parsed.sawDone, true, "size=" + size);
    assert.equal(parsed.content, "こちらです。\n\n<button>押す</button>", "size=" + size);
    assert.equal(t.state.stats.expansions, 1, "size=" + size);
  }
});

test("開始タグ・終了タグ・参照タグが別々の reasoning/content デルタに分かれていても展開する", () => {
  const t = new Lv50AlphaSseTransform();
  const input =
    sseEvent({ reasoning_content: "[[S" }) +
    sseEvent({ reasoning_content: "1]]" }) +
    sseEvent({ reasoning_content: "<!doctype html><html>" }) +
    sseEvent({ reasoning_content: "[[/S" }) +
    sseEvent({ reasoning_content: "1]]" }) +
    sseEvent({ content: "[[" }) +
    sseEvent({ content: "1" }) +
    sseEvent({ content: "]]" }) +
    "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 3);
  const parsed = parseSse(output);
  assert.equal(parsed.content, "<!doctype html><html>");
  assert.equal(parsed.sawDone, true);
});

test("デルタ境界: reasoning が「[[」「S」「1」「]]」の1文字単位に分かれても抽出する", () => {
  const t = new Lv50AlphaSseTransform();
  const reasoning = "前 [[S1]]SNIP-OK[[/S1]] 後";
  let input = "";
  for (const ch of reasoning) input += sseEvent({ reasoning_content: ch });
  input += sseEvent({ content: "[ [" });
  for (const ch of "[[1]]") input += sseEvent({ content: ch });
  input += "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 2);
  const parsed = parseSse(output);
  assert.equal(parsed.content, "[ [SNIP-OK");
  assert.equal(t.state.stats.snippets, 1);
  assert.equal(t.state.stats.expansions, 1);
  assert.equal(parsed.sawDone, true);
});

/* ---------- 3. 複数連結 #1#2#3 ---------- */

test("複数連結: [[1]][[2]][[3]] が順に連結され、同じ番号の再利用も展開される", () => {
  const t = new Lv50AlphaSseTransform();
  const input =
    sseEvent({ reasoning_content: "[[S1]]<header>A</header>[[/S1]][[S2]]<main>B</main>[[/S2]][[S3]]<footer>C</footer>[[/S3]]" }) +
    sseEvent({ content: "[[1]][[2]][[3]]" }) +
    sseEvent({ content: " / [[1]] / [[3]][[1]]" }) +
    "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 4);
  const parsed = parseSse(output);
  assert.equal(parsed.badLines.length, 0);
  assert.equal(
    parsed.content,
    "<header>A</header><main>B</main><footer>C</footer> / <header>A</header> / <footer>C</footer><header>A</header>",
  );
  assert.equal(t.state.stats.snippets, 3);
  assert.equal(t.state.stats.expansions, 6);
  assert.equal(t.state.stats.missingRefs, 0);
});

test("複数連結: 1 つの本文デルタ内で [[1]][[2]][[3]] が連続していても展開する", () => {
  const t = new Lv50AlphaSseTransform();
  let out = "";
  out += t.push(sseEvent({ reasoning_content: "[[S1]]A[[/S1]] [[S2]]B[[/S2]] [[S3]]C[[/S3]]" }));
  out += t.push(sseEvent({ content: "X[[1]][[2]][[3]]Y" }));
  out += t.push("data: [DONE]\n\n");
  out += t.finish();
  const parsed = parseSse(out);
  assert.equal(parsed.content, "XABCY");
  assert.equal(t.state.stats.expansions, 3);
});

/* ---------- 4. 安全フォールバック ---------- */

test("未知番号: 対応するスニペットが無い [[9]] はそのまま流して続行する", () => {
  const t = new Lv50AlphaSseTransform();
  const input =
    sseEvent({ reasoning_content: "[[S1]]OK[[/S1]]" }) +
    sseEvent({ content: "A[[9]]B[[1]]C" }) +
    "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 2);
  const parsed = parseSse(output);
  assert.equal(parsed.badLines.length, 0);
  assert.equal(parsed.sawDone, true);
  assert.equal(parsed.content, "A[[9]]BOKC");
  assert.equal(t.state.stats.expansions, 1);
  assert.equal(t.state.stats.missingRefs, 1);
});

test("未閉じの思考タグ: [[S1]] が閉じないまま終わってもストリームは止まらず、後続の [[S2]] は展開する", () => {
  const t = new Lv50AlphaSseTransform();
  const input =
    sseEvent({ reasoning_content: "[[S1]]壊れたスニペット" }) +
    sseEvent({ reasoning_content: "[[S2]]ちゃんと閉じた[[/S2]]" }) +
    sseEvent({ content: "[[1]]と[[2]]" }) +
    "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 3);
  const parsed = parseSse(output);
  assert.equal(parsed.content, "[[1]]とちゃんと閉じた");
  assert.equal(t.state.stats.expansions, 1);
  assert.equal(t.state.stats.missingRefs, 1);
  assert.equal(parsed.sawDone, true);
});

test("未閉じの参照タグ: 本文が [[1 で終わっても finish() でそのまま吐き出し、壊れない", () => {
  const t = new Lv50AlphaSseTransform();
  const input =
    sseEvent({ reasoning_content: "[[S1]]CODE[[/S1]]" }) +
    sseEvent({ content: "hello " }) +
    sseEvent({ content: "[[1" }) +
    "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 3);
  const parsed = parseSse(output);
  assert.equal(parsed.badLines.length, 0);
  assert.equal(parsed.sawDone, true);
  assert.equal(parsed.content, "hello [[1");
  assert.equal(t.state.stats.expansions, 0);
});

test("参照タグでない [[ ]] は壊さない（[[abc]]・[[S1]] の漏れ・[[[1]]]）", () => {
  const t = new Lv50AlphaSseTransform();
  const input =
    sseEvent({ reasoning_content: "[[S1]]OK[[/S1]]" }) +
    sseEvent({ content: "a [[abc]] b [[S1]] c " }) +
    sseEvent({ content: "[[[1]]]" }) +
    "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 2);
  const parsed = parseSse(output);
  assert.equal(parsed.content, "a [[abc]] b [[S1]] c [OK]");
  assert.equal(t.state.stats.expansions, 1);
});

test("スニペットの中身に [[ ]] が含まれても再展開しない（1 回だけ置換）", () => {
  const t = new Lv50AlphaSseTransform();
  const snippet = "const a = arr[[0]]; // [[1]] literal";
  const input =
    sseEvent({ reasoning_content: `[[S1]]${snippet}[[/S1]]` }) +
    sseEvent({ content: "[[1]]" }) +
    "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 5);
  const parsed = parseSse(output);
  assert.equal(parsed.content, snippet);
  assert.equal(t.state.stats.expansions, 1);
});

test("Groq の reasoning フィールド（reasoning_content でない）からも抽出する", () => {
  const t = new Lv50AlphaSseTransform();
  const input =
    sseEvent({ role: "assistant", reasoning: "[[S1]]from-reasoning[[/S1]]" }) +
    sseEvent({ content: "->[[1]]" }) +
    "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 6);
  const parsed = parseSse(output);
  assert.equal(parsed.content, "->from-reasoning");
  assert.equal(t.state.stats.snippets, 1);
});

test("SSE のメタ情報（role / finish_reason / usage）とエラーイベント・不正 JSON はそのまま通す", () => {
  const t = new Lv50AlphaSseTransform();
  const role = sseEvent({ role: "assistant", content: "" });
  const errLine = 'data: {"error":{"message":"upstream error"}}\n\n';
  const garbage = "data: {not json}\n\n";
  const finish = 'data: {"id":"x","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"total_tokens":12}}\n\n';
  const input = role + errLine + garbage + sseEvent({ content: "just text" }) + finish + "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 11);
  assert.equal(output.includes(role), true);
  assert.equal(output.includes(errLine), true);
  assert.equal(output.includes(garbage), true);
  assert.equal(output.includes(finish), true);
  const parsed = parseSse(output);
  assert.equal(parsed.content, "just text");
  assert.equal(parsed.sawDone, true);
});

test("スニペットのない普通の本文は一切変化させない", () => {
  const t = new Lv50AlphaSseTransform();
  const input =
    sseEvent({ role: "assistant", content: "" }) +
    sseEvent({ content: "今日はのんびりしよう。" }) +
    sseEvent({ content: " [[memory: テスト]] なし" }) +
    "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 1);
  const parsed = parseSse(output);
  assert.equal(parsed.content, "今日はのんびりしよう。 [[memory: テスト]] なし");
  assert.equal(t.state.stats.expansions, 0);
});

/* ---------- 5. 非ストリーミング JSON ---------- */

test("非ストリーム JSON: message.reasoning_content のスニペットを message.content で展開する", () => {
  const body = {
    id: "chatcmpl-x",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          reasoning_content: "[[S1]]<p>hi</p>[[/S1]]",
          content: "説明\n[[1]]",
        },
        finish_reason: "stop",
      },
    ],
  };
  const out = JSON.parse(expandLv50AlphaJsonText(JSON.stringify(body)));
  assert.equal(out.choices[0].message.content, "説明\n<p>hi</p>");
  assert.equal(out.choices[0].message.reasoning_content, "[[S1]]<p>hi</p>[[/S1]]");
});

test("非ストリーム JSON: 未知番号はそのまま、未閉じ参照は末尾に残る、通常本文は元の文字列のまま", () => {
  const body = {
    choices: [{ index: 0, message: { reasoning_content: "[[S1]]A[[/S1]]", content: "[[1]][[2]][[1" } }],
  };
  const out = JSON.parse(expandLv50AlphaJsonText(JSON.stringify(body)));
  assert.equal(out.choices[0].message.content, "A[[2]][[1");

  const plain = JSON.stringify({ choices: [{ message: { content: "そのまま" } }] });
  assert.equal(expandLv50AlphaJsonText(plain), plain);
  assert.equal(expandLv50AlphaJsonText("not json"), "not json");
});

/* ---------- 6. 状態機械の直接テスト ---------- */

test("状態機械: スニペットの最大件数・未知番号・空スニペット", () => {
  const s = new Lv50AlphaSnippetState();
  s.ingestReasoning("[[S1]][[/S1]]");
  assert.equal(s.snippetMap().get(1), "");
  assert.equal(s.pushContent("[["), "");
  assert.equal(s.pushContent("1]]"), "");
  assert.equal(s.flushContent(), "");
  assert.equal(s.stats.expansions, 1);
  assert.equal(s.stats.expandedChars, 0);
  assert.equal(s.stats.suppressedRefs, 0);
});

/* ---------- 7. choice ごとの状態分離 ---------- */

test("choice 分離（SSE）: choice.index ごとにスニペット状態を持ち、別 choice のスニペットを参照展開しない", () => {
  const t = new Lv50AlphaSseTransform();
  const input =
    sseChoices([
      { index: 0, delta: { reasoning_content: "[[S1]]ZERO-1[[/S1]][[S2]]ZERO-2[[/S2]]" } },
      { index: 1, delta: { reasoning_content: "[[S1]]ONE-1[[/S1]]" } },
    ]) +
    sseChoices([
      { index: 1, delta: { content: "B:[[1]]+[[2]]" } },
      { index: 0, delta: { content: "A:[[1]]+[[2]]" } },
    ]) +
    "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 5);
  const parsed = parseSseByChoice(output);
  assert.equal(parsed.badLines.length, 0);
  assert.equal(parsed.sawDone, true);
  assert.equal(parsed.byIndex.get(0).content, "A:ZERO-1+ZERO-2");
  assert.equal(parsed.byIndex.get(1).content, "B:ONE-1+[[2]]");
  assert.equal(parsed.byIndex.get(1).reasoning, "[[S1]]ONE-1[[/S1]]");
  assert.equal(t.states().size, 2);
  assert.equal(t.stateFor(0).stats.expansions, 2);
  assert.equal(t.stateFor(1).stats.expansions, 1);
  assert.equal(t.stateFor(1).stats.missingRefs, 1);
  assert.equal(t.stateFor(1).snippetMap().has(2), false);
});

test("choice 分離（SSE）: index が無い choice は配列添字で分かれ、finish() の残りも choice ごとに flush される（index は付けない）", () => {
  const t = new Lv50AlphaSseTransform();
  const input =
    sseChoices([
      { delta: { reasoning_content: "[[S1]]ARR-0[[/S1]]" } },
      { delta: { reasoning_content: "[[S1]]ARR-1[[/S1]]" } },
    ]) +
    sseChoices([
      { delta: { content: "zero:[[1]] tail[[" } },
      { delta: { content: "one:[[1]] tail[[1" } },
    ]);
  let output = "";
  for (let i = 0; i < input.length; i += 7) output += t.push(input.slice(i, i + 7));
  output += t.finish();

  /* flush イベントは index を持たないため、通常イベント（配列添字ごと）と flush を分けて検証する */
  const contentByPos = new Map();
  const flushEvents = [];
  const badLines = [];
  for (const raw of output.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    let obj;
    try {
      obj = JSON.parse(payload);
    } catch {
      badLines.push(payload);
      continue;
    }
    if (obj.id === "qwenfree-lv50alpha-flush") {
      flushEvents.push(obj);
      continue;
    }
    const choices = obj.choices || [];
    for (let ci = 0; ci < choices.length; ci++) {
      const d = choices[ci].delta || {};
      if (typeof d.content === "string") contentByPos.set(ci, (contentByPos.get(ci) || "") + d.content);
    }
  }
  assert.equal(badLines.length, 0);
  assert.equal(contentByPos.get(0), "zero:ARR-0 tail");
  assert.equal(contentByPos.get(1), "one:ARR-1 tail");
  assert.equal(t.states().size, 2);
  assert.deepEqual([...t.states().keys()].sort(), ["pos:0", "pos:1"]);
  assert.equal(flushEvents.length, 2);
  for (const ev of flushEvents) {
    assert.equal(ev.choices.length, 1);
    assert.equal("index" in ev.choices[0], false, "元の choice に index が無い pos: キーは index を付けない");
  }
  assert.deepEqual(flushEvents.map((ev) => ev.choices[0].delta.content).sort(), ["[[", "[[1"].sort());
});

test("choice 分離（JSON）: choices ごとに別々のスニペット状態で展開する", () => {
  const body = {
    choices: [
      { index: 0, message: { reasoning_content: "[[S1]]ZERO[[/S1]]", content: "[[1]][[2]]" } },
      { index: 1, message: { reasoning_content: "[[S1]]ONE[[/S1]][[S2]]ONE2[[/S2]]", content: "[[1]][[2]]" } },
    ],
  };
  const out = JSON.parse(expandLv50AlphaJsonText(JSON.stringify(body)));
  assert.equal(out.choices[0].message.content, "ZERO[[2]]");
  assert.equal(out.choices[1].message.content, "ONEONE2");

  /* index が無い choice は配列添字で分離 */
  const noIndex = {
    choices: [
      { message: { reasoning_content: "[[S1]]A0[[/S1]]", content: "[[1]]" } },
      { message: { reasoning_content: "[[S1]]A1[[/S1]]", content: "[[1]]" } },
    ],
  };
  const out2 = JSON.parse(expandLv50AlphaJsonText(JSON.stringify(noIndex)));
  assert.equal(out2.choices[0].message.content, "A0");
  assert.equal(out2.choices[1].message.content, "A1");
});

/* ---------- 8. 展開増幅の上限ガード ---------- */

test("増幅ガード: 展開回数が MAX_EXPANSIONS を超えた参照タグは展開せずタグのまま流す", () => {
  assert.equal(MAX_EXPANSIONS, 256);
  const t = new Lv50AlphaSseTransform();
  const refs = MAX_EXPANSIONS + 5;
  const input =
    sseEvent({ reasoning_content: "[[S1]]AB[[/S1]]" }) +
    sseEvent({ content: "[[1]]".repeat(refs) + "END" }) +
    "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 17);
  const parsed = parseSse(output);
  assert.equal(parsed.badLines.length, 0);
  assert.equal(parsed.sawDone, true);
  assert.equal(t.state.stats.expansions, MAX_EXPANSIONS);
  assert.equal(t.state.stats.suppressedRefs, refs - MAX_EXPANSIONS);
  assert.equal(t.state.stats.expandedChars, MAX_EXPANSIONS * 2);
  assert.equal(parsed.content, "AB".repeat(MAX_EXPANSIONS) + "[[1]]".repeat(refs - MAX_EXPANSIONS) + "END");
});

test("増幅ガード: 展開総文字数が MAX_EXPANDED_CHARS を超える参照タグは展開せずタグのまま流す", () => {
  assert.equal(MAX_EXPANDED_CHARS, 500_000);
  const t = new Lv50AlphaSseTransform();
  const snippet = "x".repeat(120_000);
  const allowed = Math.floor(MAX_EXPANDED_CHARS / snippet.length);
  assert.equal(allowed, 4);
  const refs = allowed + 2;
  const input =
    sseEvent({ reasoning_content: `[[S1]]${snippet}[[/S1]]` }) +
    sseEvent({ content: "[[1]]".repeat(refs) + "Z" }) +
    "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 4096);
  const parsed = parseSse(output);
  assert.equal(parsed.badLines.length, 0);
  assert.equal(parsed.sawDone, true);
  assert.equal(t.state.stats.expansions, allowed);
  assert.equal(t.state.stats.expandedChars, allowed * snippet.length);
  assert.equal(t.state.stats.suppressedRefs, refs - allowed);
  assert.equal(parsed.content.length, allowed * snippet.length + (refs - allowed) * 5 + 1);
  assert.equal(parsed.content.endsWith("[[1]][[1]]Z"), true);
});

test("増幅ガード: 上限は choice 状態ごとに独立している", () => {
  const t = new Lv50AlphaSseTransform();
  const input =
    sseChoices([
      { index: 0, delta: { reasoning_content: "[[S1]]A[[/S1]]" } },
      { index: 1, delta: { reasoning_content: "[[S1]]B[[/S1]]" } },
    ]) +
    sseChoices([
      { index: 0, delta: { content: "[[1]]".repeat(MAX_EXPANSIONS + 2) } },
      { index: 1, delta: { content: "[[1]]".repeat(MAX_EXPANSIONS + 2) } },
    ]) +
    "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 64);
  const parsed = parseSseByChoice(output);
  assert.equal(t.stateFor(0).stats.expansions, MAX_EXPANSIONS);
  assert.equal(t.stateFor(1).stats.expansions, MAX_EXPANSIONS);
  assert.equal(t.stateFor(0).stats.suppressedRefs, 2);
  assert.equal(t.stateFor(1).stats.suppressedRefs, 2);
  assert.equal(parsed.byIndex.get(0).content, "A".repeat(MAX_EXPANSIONS) + "[[1]][[1]]");
  assert.equal(parsed.byIndex.get(1).content, "B".repeat(MAX_EXPANSIONS) + "[[1]][[1]]");
});

test("増幅ガード（JSON）: 上限を超えた参照タグは展開せずタグのまま残す", () => {
  const body = {
    choices: [
      {
        index: 0,
        message: {
          reasoning_content: "[[S1]]AA[[/S1]]",
          content: "[[1]]".repeat(MAX_EXPANSIONS + 3),
        },
      },
    ],
  };
  const out = JSON.parse(expandLv50AlphaJsonText(JSON.stringify(body)));
  assert.equal(
    out.choices[0].message.content,
    "AA".repeat(MAX_EXPANSIONS) + "[[1]]".repeat(3),
  );
});

/* ---------- 9. キーの名前空間分離（i: / pos:） ---------- */

test("キー分離（SSE）: 明示 index:1 の i:1 と index なし（配列添字 1）の pos:1 が衝突しない", () => {
  const t = new Lv50AlphaSseTransform();
  /* 配列位置 0 に明示 index:1 の choice、配列位置 1 に index なしの choice。
     旧来の「index が無ければ配列添字」方式だと両方 1 になり衝突していたケース。 */
  const input =
    sseChoices([
      { index: 1, delta: { reasoning_content: "[[S1]]EXPLICIT-ONE[[/S1]]" } },
      { delta: { reasoning_content: "[[S1]]IMPLICIT-POS-ONE[[/S1]]" } },
    ]) +
    sseChoices([
      { index: 1, delta: { content: "A:[[1]]" } },
      { delta: { content: "B:[[1]]" } },
    ]) +
    "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 5);
  const parsed = parseSseByKey(output);
  assert.equal(parsed.badLines.length, 0);
  assert.equal(parsed.sawDone, true);
  assert.equal(parsed.byKey.get("i:1").content, "A:EXPLICIT-ONE");
  assert.equal(parsed.byKey.get("pos:1").content, "B:IMPLICIT-POS-ONE");
  assert.equal(t.states().size, 2);
  assert.deepEqual([...t.states().keys()].sort(), ["i:1", "pos:1"]);
  assert.equal(t.stateFor("i:1").stats.expansions, 1);
  assert.equal(t.stateFor("pos:1").stats.expansions, 1);
});

test("キー分離（SSE）: 明示 index:0 の i:0 と index なし（配列添字 0）の pos:0 が衝突しない", () => {
  const t = new Lv50AlphaSseTransform();
  /* 別イベントで同じ配列位置 0 に、明示 index:0 の choice と index なしの choice が来ても別状態 */
  const input =
    sseChoices([{ delta: { reasoning_content: "[[S1]]IMPLICIT-ZERO[[/S1]]" } }]) +
    sseChoices([{ index: 0, delta: { reasoning_content: "[[S1]]EXPLICIT-ZERO[[/S1]]" } }]) +
    sseChoices([{ delta: { content: "P:[[1]]" } }]) +
    sseChoices([{ index: 0, delta: { content: "E:[[1]]" } }]) +
    "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 7);
  const parsed = parseSseByKey(output);
  assert.equal(parsed.badLines.length, 0);
  assert.equal(parsed.sawDone, true);
  assert.equal(parsed.byKey.get("pos:0").content, "P:IMPLICIT-ZERO");
  assert.equal(parsed.byKey.get("i:0").content, "E:EXPLICIT-ZERO");
  assert.deepEqual([...t.states().keys()].sort(), ["i:0", "pos:0"]);
});

test("キー分離: flush イベントは i: キーなら数値 index を付け、pos: キーなら index を付けない", () => {
  const t = new Lv50AlphaSseTransform();
  const input =
    sseChoices([
      { index: 3, delta: { reasoning_content: "[[S1]]THREE[[/S1]]" } },
      { delta: { reasoning_content: "[[S1]]POS-ONE[[/S1]]" } },
    ]) +
    sseChoices([
      { index: 3, delta: { content: "E:[[1]] tail[[" } },
      { delta: { content: "P:[[1]] tail[[1" } },
    ]) +
    "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 6);
  const parsed = parseSseByKey(output);
  assert.equal(parsed.badLines.length, 0);
  assert.equal(parsed.sawDone, true);
  assert.equal(parsed.byKey.get("i:3").content, "E:THREE tail");
  assert.equal(parsed.byKey.get("pos:1").content, "P:POS-ONE tail");
  const flushEvents = parsed.events.filter((ev) => ev.id === "qwenfree-lv50alpha-flush");
  assert.equal(flushEvents.length, 2);
  const withIndex = flushEvents.find((ev) => "index" in ev.choices[0]);
  const withoutIndex = flushEvents.find((ev) => !("index" in ev.choices[0]));
  assert.ok(withIndex, "i: キーの flush には index が付く");
  assert.ok(withoutIndex, "pos: キーの flush には index が付かない");
  assert.equal(withIndex.choices[0].index, 3);
  assert.equal(withIndex.choices[0].delta.content, "[[");
  assert.equal(withoutIndex.choices[0].delta.content, "[[1");
});

test("キー分離（JSON）: 明示 index:1 と index なし（配列添字 1）の choice が別状態で展開される", () => {
  const body = {
    choices: [
      { index: 1, message: { reasoning_content: "[[S1]]EXPLICIT[[/S1]]", content: "A:[[1]]" } },
      { message: { reasoning_content: "[[S1]]IMPLICIT[[/S1]]", content: "B:[[1]]" } },
    ],
  };
  const out = JSON.parse(expandLv50AlphaJsonText(JSON.stringify(body)));
  assert.equal(out.choices[0].message.content, "A:EXPLICIT");
  assert.equal(out.choices[1].message.content, "B:IMPLICIT");
});

/* ---------- 9b. 入力検証: 非負整数の index だけを i: キーにする ---------- */

test("入力検証（SSE）: 負数・小数・非数値の index は i: にせず pos: へフォールバックする", () => {
  const t = new Lv50AlphaSseTransform();
  const input =
    sseChoices([
      { index: -1, delta: { reasoning_content: "[[S1]]NEG[[/S1]]" } },
      { index: 1.5, delta: { reasoning_content: "[[S1]]FRAC[[/S1]]" } },
      { index: "0", delta: { reasoning_content: "[[S1]]STR[[/S1]]" } },
    ]) +
    sseChoices([
      { index: -1, delta: { content: "A:[[1]]" } },
      { index: 1.5, delta: { content: "B:[[1]]" } },
      { index: "0", delta: { content: "C:[[1]]" } },
    ]) +
    "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 5);
  const parsed = parseSseByKey(output);
  assert.equal(parsed.badLines.length, 0);
  assert.equal(parsed.sawDone, true);
  assert.deepEqual([...t.states().keys()].sort(), ["pos:0", "pos:1", "pos:2"]);
  for (const k of t.states().keys()) {
    assert.equal(k.startsWith("i:"), false, `非負整数でない index は i: キーを作らない（${k}）`);
  }
  assert.equal(t.states().has("i:-1"), false);
  assert.equal(t.states().has("i:1.5"), false);
  assert.equal(parsed.byKey.get("pos:0").content, "A:NEG");
  assert.equal(parsed.byKey.get("pos:1").content, "B:FRAC");
  assert.equal(parsed.byKey.get("pos:2").content, "C:STR");
});

test("入力検証: 同じ不正 index（-1）でも配列位置が違えば pos: で別状態になり、互いに混ざらない", () => {
  const t = new Lv50AlphaSseTransform();
  const input =
    sseChoices([
      { index: -1, delta: { reasoning_content: "[[S1]]ONE[[/S1]]" } },
      { index: -1, delta: { reasoning_content: "[[S1]]TWO[[/S1]]" } },
    ]) +
    sseChoices([
      { index: -1, delta: { content: "A:[[1]]" } },
      { index: -1, delta: { content: "B:[[1]]" } },
    ]) +
    "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 7);
  const parsed = parseSseByKey(output);
  assert.equal(parsed.badLines.length, 0);
  assert.equal(parsed.sawDone, true);
  assert.deepEqual([...t.states().keys()].sort(), ["pos:0", "pos:1"]);
  assert.equal(parsed.byKey.get("pos:0").content, "A:ONE");
  assert.equal(parsed.byKey.get("pos:1").content, "B:TWO");
});

test("入力検証（JSON）: 負数・小数・同じ不正 index は pos: で分離して展開する", () => {
  const body = {
    choices: [
      { index: -1, message: { reasoning_content: "[[S1]]NEG1[[/S1]]", content: "A:[[1]]" } },
      { index: -1, message: { reasoning_content: "[[S1]]NEG2[[/S1]]", content: "B:[[1]]" } },
      { index: 1.5, message: { reasoning_content: "[[S1]]FRAC[[/S1]]", content: "C:[[1]]" } },
      { index: "0", message: { reasoning_content: "[[S1]]STR[[/S1]]", content: "D:[[1]]" } },
    ],
  };
  const out = JSON.parse(expandLv50AlphaJsonText(JSON.stringify(body)));
  assert.equal(out.choices[0].message.content, "A:NEG1");
  assert.equal(out.choices[1].message.content, "B:NEG2");
  assert.equal(out.choices[2].message.content, "C:FRAC");
  assert.equal(out.choices[3].message.content, "D:STR");
});

test("入力検証: flush の index は i: キーの非負整数だけ（負数・小数・空の i: キーは index を付けない）", () => {
  const t = new Lv50AlphaSseTransform();
  /* 途中の参照タグを残して flush させる（残りバッファを一意にするため数字付き） */
  t.stateFor("i:-2").pushContent("neg[[12");
  t.stateFor("i:2.5").pushContent("frac[[13");
  t.stateFor("i:").pushContent("empty[[14");
  t.stateFor("i:0").pushContent("zero[[15");
  t.stateFor("i:3").pushContent("three[[16");
  const out = t.finish();
  const events = [];
  for (const raw of out.split("\n")) {
    if (!raw.startsWith("data:")) continue;
    events.push(JSON.parse(raw.slice(5).trim()));
  }
  assert.equal(events.length, 5);
  const byContent = new Map(events.map((ev) => [ev.choices[0].delta.content, ev.choices[0]]));
  assert.equal("index" in byContent.get("[[12"), false, "i:-2 は index を付けない");
  assert.equal("index" in byContent.get("[[13"), false, "i:2.5 は index を付けない");
  assert.equal("index" in byContent.get("[[14"), false, "i: は index を付けない");
  assert.equal(byContent.get("[[15").index, 0);
  assert.equal(byContent.get("[[16").index, 3);
  const indexed = events.filter((ev) => "index" in ev.choices[0]);
  assert.equal(indexed.length, 2, "i: のうち非負整数は 0 と 3 の 2 件だけ");
  for (const ev of indexed) assert.ok(Number.isInteger(ev.choices[0].index) && ev.choices[0].index >= 0);
});

/* ---------- 10. 保持 choice 状態数の上限（MAX_CHOICE_STATES） ---------- */

test("状態数上限: MAX_CHOICE_STATES 個を超える新規 choice は状態を作らず素通しする（ストリームは止めない）", () => {
  assert.equal(MAX_CHOICE_STATES, 8);
  const t = new Lv50AlphaSseTransform();
  const over = MAX_CHOICE_STATES; /* 9 個目（index 8）が上限超過 */
  let input = "";
  for (let n = 0; n <= over; n++) {
    input += sseChoices([{ index: n, delta: { reasoning_content: `[[S1]]C${n}[[/S1]]` } }]);
  }
  for (let n = 0; n <= over; n++) {
    input += sseChoices([{ index: n, delta: { content: `[[1]]` } }]);
  }
  /* 上限超過した choice にも後続チャンクが届く（素通しでストリームが続くこと） */
  input += sseChoices([{ index: over, delta: { content: "-tail" } }]);
  input += sseChoices([{ index: 0, delta: { content: "-again:[[1]]" } }]);
  input += "data: [DONE]\n\n";

  const output = transformInChunks(t, input, 11);
  const parsed = parseSseByKey(output);
  assert.equal(parsed.badLines.length, 0);
  assert.equal(parsed.sawDone, true);
  assert.equal(t.states().size, MAX_CHOICE_STATES);
  for (let n = 0; n < over; n++) {
    assert.equal(t.states().has(`i:${n}`), true, `i:${n} は保持される`);
    assert.equal(parsed.byKey.get(`i:${n}`).content.startsWith(`C${n}`), true, `i:${n} は展開される`);
  }
  assert.equal(t.states().has(`i:${over}`), false, "9 個目の choice は状態を作らない");
  assert.equal(parsed.byKey.get(`i:${over}`).content, "[[1]]-tail", "上限超過の choice は展開せず素通し");
  assert.equal(t.stateFor("i:0").stats.expansions, 2, "既存 choice の展開は続行する");
  assert.equal(parsed.byKey.get("i:0").content, "C0-again:C0");
});

test("状態数上限: 新規キーが pos: でも上限を超えたら状態を作らず素通しする", () => {
  const t = new Lv50AlphaSseTransform();
  let input = "";
  /* 先に i:0..i:7 の 8 個で埋める */
  for (let n = 0; n < MAX_CHOICE_STATES; n++) {
    input += sseChoices([{ index: n, delta: { reasoning_content: `[[S1]]E${n}[[/S1]]` } }]);
  }
  /* 9 個目は index なし（pos:0 キー） */
  input += sseChoices([{ delta: { reasoning_content: "[[S1]]POS[[/S1]]" } }]);
  input += sseChoices([{ delta: { content: "[[1]]-ok" } }]);
  input += "data: [DONE]\n\n";
  const output = transformInChunks(t, input, 9);
  const parsed = parseSseByKey(output);
  assert.equal(parsed.badLines.length, 0);
  assert.equal(parsed.sawDone, true);
  assert.equal(t.states().size, MAX_CHOICE_STATES);
  assert.equal(t.states().has("pos:0"), false);
  assert.equal(parsed.byKey.get("pos:0").content, "[[1]]-ok");
});

test("状態数上限（JSON）: 9 個目の choice は状態を作らずタグのまま残す", () => {
  const choices = [];
  for (let n = 0; n <= MAX_CHOICE_STATES; n++) {
    choices.push({
      index: n,
      message: { reasoning_content: `[[S1]]J${n}[[/S1]]`, content: "[[1]]" },
    });
  }
  const out = JSON.parse(expandLv50AlphaJsonText(JSON.stringify({ choices })));
  for (let n = 0; n < MAX_CHOICE_STATES; n++) {
    assert.equal(out.choices[n].message.content, `J${n}`);
  }
  assert.equal(out.choices[MAX_CHOICE_STATES].message.content, "[[1]]");
});

/* ---------- 11. 全 choice 合計の展開予算（MAX_TOTAL_*） ---------- */

test("全体予算: 定数は choice 単位の上限と同じか少し広めの値を持つ", () => {
  assert.equal(MAX_TOTAL_EXPANSIONS, 512);
  assert.equal(MAX_TOTAL_EXPANDED_CHARS, 1_000_000);
  assert.ok(MAX_TOTAL_EXPANSIONS >= MAX_EXPANSIONS);
  assert.ok(MAX_TOTAL_EXPANDED_CHARS >= MAX_EXPANDED_CHARS);
});

test("全体予算: 全 choice 合計の展開回数が MAX_TOTAL_EXPANSIONS を超えたら以降の参照タグを展開しない", () => {
  const t = new Lv50AlphaSseTransform();
  const perChoiceRefs = 250; /* 1 choice あたりの上限 256 には届かない */
  assert.ok(perChoiceRefs < MAX_EXPANSIONS);
  const snippets = ["A", "B", "C"];
  let input = sseChoices(
    snippets.map((s, n) => ({ index: n, delta: { reasoning_content: `[[S1]]${s}[[/S1]]` } })),
  );
  input += sseChoices(
    snippets.map((_, n) => ({ index: n, delta: { content: "[[1]]".repeat(perChoiceRefs) } })),
  );
  input += "data: [DONE]\n\n";

  const output = transformInChunks(t, input, 64);
  const parsed = parseSseByKey(output);
  assert.equal(parsed.badLines.length, 0);
  assert.equal(parsed.sawDone, true);
  /* 合計 750 回の参照のうち、全体予算 512 回だけ展開し残りはタグのまま */
  const totalExpansions =
    t.stateFor(0).stats.expansions + t.stateFor(1).stats.expansions + t.stateFor(2).stats.expansions;
  assert.equal(totalExpansions, MAX_TOTAL_EXPANSIONS);
  assert.equal(t.totalExpansionBudget().expansions, MAX_TOTAL_EXPANSIONS);
  const suppressed = [0, 1, 2].map((n) => t.stateFor(n).stats.suppressedRefs);
  assert.equal(suppressed[0], 0);
  assert.equal(suppressed[1], 0);
  assert.equal(suppressed[2], perChoiceRefs - (MAX_TOTAL_EXPANSIONS - 2 * perChoiceRefs));
  assert.equal(parsed.byKey.get("i:0").content, "A".repeat(perChoiceRefs));
  assert.equal(parsed.byKey.get("i:1").content, "B".repeat(perChoiceRefs));
  const remaining = MAX_TOTAL_EXPANSIONS - 2 * perChoiceRefs; /* 12 回 */
  assert.equal(parsed.byKey.get("i:2").content, "C".repeat(remaining) + "[[1]]".repeat(perChoiceRefs - remaining));
});

test("全体予算: 全 choice 合計の展開総文字数が MAX_TOTAL_EXPANDED_CHARS を超えたら以降の参照タグを展開しない", () => {
  const t = new Lv50AlphaSseTransform();
  const snippet = "x".repeat(120_000);
  const perChoiceAllowed = Math.floor(MAX_EXPANDED_CHARS / snippet.length);
  assert.equal(perChoiceAllowed, 4);
  assert.equal(2 * perChoiceAllowed * snippet.length, 960_000);
  assert.ok(960_000 < MAX_TOTAL_EXPANDED_CHARS);
  assert.ok(960_000 + snippet.length > MAX_TOTAL_EXPANDED_CHARS);
  const refs = 4;
  let input = sseChoices([
    { index: 0, delta: { reasoning_content: `[[S1]]${snippet}[[/S1]]` } },
    { index: 1, delta: { reasoning_content: `[[S1]]${snippet}[[/S1]]` } },
    { index: 2, delta: { reasoning_content: `[[S1]]${snippet}[[/S1]]` } },
  ]);
  input += sseChoices([
    { index: 0, delta: { content: "[[1]]".repeat(refs) } },
    { index: 1, delta: { content: "[[1]]".repeat(refs) } },
    { index: 2, delta: { content: "[[1]]".repeat(refs) } },
  ]);
  input += "data: [DONE]\n\n";

  const output = transformInChunks(t, input, 4096);
  const parsed = parseSseByKey(output);
  assert.equal(parsed.badLines.length, 0);
  assert.equal(parsed.sawDone, true);
  /* choice 0・1 が各 4 回（480,000 文字）で合計 960,000 文字。choice 2 は全体予算を超えるので 0 回 */
  assert.equal(t.stateFor(0).stats.expansions, perChoiceAllowed);
  assert.equal(t.stateFor(1).stats.expansions, perChoiceAllowed);
  assert.equal(t.stateFor(2).stats.expansions, 0);
  assert.equal(t.stateFor(2).stats.suppressedRefs, refs);
  assert.equal(t.totalExpansionBudget().expandedChars, 960_000);
  assert.equal(parsed.byKey.get("i:2").content, "[[1]]".repeat(refs));
  assert.equal(parsed.byKey.get("i:0").content.length, 480_000);
  assert.equal(parsed.byKey.get("i:1").content.length, 480_000);
});

test("全体予算: Lv50AlphaSnippetState に共有予算オブジェクトを渡すと全 choice 合計で抑止される", () => {
  const sharedCount = { expansions: MAX_TOTAL_EXPANSIONS, expandedChars: 0 };
  const s1 = new Lv50AlphaSnippetState(sharedCount);
  s1.ingestReasoning("[[S1]]OK[[/S1]]");
  assert.equal(s1.pushContent("[[1]]"), "[[1]]");
  assert.equal(s1.stats.suppressedRefs, 1);
  assert.equal(s1.stats.expansions, 0);
  assert.equal(s1.sharedBudget(), sharedCount);

  const sharedChars = { expansions: 0, expandedChars: MAX_TOTAL_EXPANDED_CHARS };
  const s2 = new Lv50AlphaSnippetState(sharedChars);
  s2.ingestReasoning("[[S1]]OK[[/S1]]");
  assert.equal(s2.pushContent("[[1]]"), "[[1]]");
  assert.equal(s2.stats.suppressedRefs, 1);

  /* 予算オブジェクトを共有する 2 状態は、片方の展開がもう片方の残り予算を減らす */
  const budget = { expansions: MAX_TOTAL_EXPANSIONS - 1, expandedChars: 0 };
  const a = new Lv50AlphaSnippetState(budget);
  const b = new Lv50AlphaSnippetState(budget);
  a.ingestReasoning("[[S1]]A[[/S1]]");
  b.ingestReasoning("[[S1]]B[[/S1]]");
  assert.equal(a.pushContent("[[1]]"), "A");
  assert.equal(budget.expansions, MAX_TOTAL_EXPANSIONS);
  assert.equal(b.pushContent("[[1]]"), "[[1]]");
  assert.equal(b.stats.suppressedRefs, 1);
});

test("全体予算（JSON）: 全 choice 合計の展開回数が上限を超えたら残りをタグのままにする", () => {
  const perChoiceRefs = 250;
  const choices = [0, 1, 2].map((n) => ({
    index: n,
    message: {
      reasoning_content: `[[S1]]${String.fromCharCode(65 + n)}[[/S1]]`,
      content: "[[1]]".repeat(perChoiceRefs),
    },
  }));
  const out = JSON.parse(expandLv50AlphaJsonText(JSON.stringify({ choices })));
  assert.equal(out.choices[0].message.content, "A".repeat(perChoiceRefs));
  assert.equal(out.choices[1].message.content, "B".repeat(perChoiceRefs));
  const remaining = MAX_TOTAL_EXPANSIONS - 2 * perChoiceRefs;
  assert.equal(
    out.choices[2].message.content,
    "C".repeat(remaining) + "[[1]]".repeat(perChoiceRefs - remaining),
  );
});
