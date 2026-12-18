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

test("choice 分離（SSE）: index が無い choice は配列添字で分かれ、finish() の残りも choice ごとに flush される", () => {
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
  const parsed = parseSseByChoice(output);
  assert.equal(parsed.badLines.length, 0);
  assert.equal(parsed.byIndex.get(0).content, "zero:ARR-0 tail[[");
  assert.equal(parsed.byIndex.get(1).content, "one:ARR-1 tail[[1");
  assert.equal(t.states().size, 2);
  const flushEvents = parsed.events.filter((ev) => ev.id === "qwenfree-lv50alpha-flush");
  assert.equal(flushEvents.length, 2);
  assert.deepEqual(flushEvents.map((ev) => ev.choices[0].index).sort(), [0, 1]);
  assert.equal(flushEvents.find((ev) => ev.choices[0].index === 1).choices[0].delta.content, "[[1");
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
