// QwenFree ~Local の単体テスト（Node 標準 test ランナー）。
// web/public/app.js の IIFE 内にある純粋ロジック区間（QF-MEMO / QF-PERF / QF-LIB）を抽出して評価し、
// 静的な組み込み（HTML のトグル ID・SVG・AndroidManifest/MainActivity）も確認する。
// 実行: node --test tests/local.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const appPath = fileURLToPath(new URL("../web/public/app.js", import.meta.url));
const htmlPath = fileURLToPath(new URL("../web/public/index.html", import.meta.url));
const manifestPath = fileURLToPath(new URL("../android/AndroidManifest.xml", import.meta.url));
const activityPath = fileURLToPath(new URL("../android/src/jp/ashisu/qwenfreelocal/MainActivity.java", import.meta.url));
const appSrc = readFileSync(appPath, "utf8");
const htmlSrc = readFileSync(htmlPath, "utf8");
const manifestSrc = readFileSync(manifestPath, "utf8");
const activitySrc = readFileSync(activityPath, "utf8");

function extractBetween(beginTag, endTag, names) {
  const start = appSrc.indexOf(`/* ${beginTag}-BEGIN`);
  const end = appSrc.indexOf(`/* ${endTag}-END */`);
  assert.ok(start >= 0 && end > start, `${beginTag}..${endTag} の区間が見つかる`);
  const bodyStart = appSrc.indexOf("*/", start) + 2;
  const body = appSrc.slice(bodyStart, end);
  return new Function(body + `\nreturn { ${names.join(", ")} };`)();
}

/* QF-MEMO 〜 QF-PERF をまとめて評価（QF-LIB は qfClampMemo / QF_MEMO_MAX_CHARS を使う） */
const lib = extractBetween("QF-MEMO", "QF-PERF", [
  "QF_MEMO_MAX_CHARS",
  "qfClampMemo",
  "qfPickDualMemo",
  "qfAcceptAutoMemo",
  "QF_PERF_CHARS_PER_TOKEN",
  "qfEstimateTokens",
  "qfCalcTokPerSec",
  "qfBuildPerfSnapshot",
  "qfFormatPerf",
  "QF_LIBRARY_SHELVES",
  "qfLibrarySearch",
  "qfLibraryMemo",
  "qfComposeMemoBlock",
  "qfMemoPrefixSuffixLen",
  "qfCreateMemoStreamSplitter",
  "qfCreateThinkStreamSplitter",
  "QF_LOCAL_PRESET",
  "QF_LLAMA_GUIDE",
  "QF_LLAMA_MODELS",
  "qfLlamaServerCommand",
  "qfLlamaCurlCommand",
  "qfLlamaDirectUrl",
  "QF_LOCAL_VERSION",
  "QF_LOCAL_REPO",
  "QF_LOCAL_TAG_PREFIX",
  "QF_LOCAL_RELEASES_API",
  "qfParseLocalVersion",
  "qfCompareVersions",
  "qfPickLatestLocalRelease",
  "QF_TERMUX_ALLOW_EXTERNAL_CMD",
  "qfBuildTermuxBridgeStatus",
  "qfValidateTermuxInstallSpec",
  "qfDescribeTermuxResult",
]);

/* ---------- 重要メモ（手動編集・固定）の純粋ロジック ---------- */

test("重要メモ: qfClampMemo は既定で 600 字に切り詰め、短い文はそのまま返す", () => {
  assert.equal(lib.QF_MEMO_MAX_CHARS, 600);
  assert.equal(lib.qfClampMemo("短いメモ"), "短いメモ");
  const long = "あ".repeat(900);
  assert.equal(lib.qfClampMemo(long).length, 600);
  assert.equal(lib.qfClampMemo(long), "あ".repeat(600));
  assert.equal(lib.qfClampMemo(long, "bad").length, 600);
  assert.equal(lib.qfClampMemo(long, -5).length, 600);
  assert.equal(lib.qfClampMemo(null), "");
});

test("重要メモ固定: qfPickDualMemo は固定中メモを自動抽出より優先し、解除で最新の自動抽出へ戻る", () => {
  const pin = { locked: true, text: "  - 制約: 固定した重要メモ\n- 事実: 色は変えない  ", at: 123 };
  const auto = "- 自動抽出: 最新ターンのメモ";
  assert.equal(lib.qfPickDualMemo(pin, auto), "- 制約: 固定した重要メモ\n- 事実: 色は変えない");
  assert.equal(lib.qfPickDualMemo(null, auto), auto);
  assert.equal(lib.qfPickDualMemo({ locked: false, text: "旧メモ" }, auto), auto);
  assert.equal(lib.qfPickDualMemo({ locked: true, text: "   " }, auto), auto);
  assert.equal(lib.qfPickDualMemo(null, ""), "");
  const longPin = { locked: true, text: "い".repeat(800) };
  assert.equal(lib.qfPickDualMemo(longPin, auto).length, 600);
  assert.equal(lib.qfPickDualMemo(longPin, auto).startsWith("い"), true);
});

test("重要メモ上書き防止: 固定中（locked）は自動抽出 <memo> を受け付けない", () => {
  assert.equal(lib.qfAcceptAutoMemo(true), false);
  assert.equal(lib.qfAcceptAutoMemo(false), true);
  assert.equal(lib.qfAcceptAutoMemo(undefined), true);
});

/* ---------- TTFT / tok/s の純粋ロジック（既存相当の回帰） ---------- */

test("tok/s 概算: 受信文字数ベース（1.8字=1トークン）と経過時間から計算し、30ms 未満は 30ms に丸める", () => {
  assert.equal(lib.QF_PERF_CHARS_PER_TOKEN, 1.8);
  assert.equal(lib.qfEstimateTokens(0), 0);
  assert.equal(lib.qfEstimateTokens(-10), 0);
  assert.equal(lib.qfEstimateTokens(180), 100);
  assert.equal(lib.qfCalcTokPerSec(100, 1000), 100);
  assert.equal(lib.qfCalcTokPerSec(0, 1000), 0);
  assert.equal(lib.qfCalcTokPerSec(100, 0), 0);
  assert.ok(Math.abs(lib.qfCalcTokPerSec(1, 0.1) - 1000 / 30) < 1e-9);
});

test("TTFT / tok/s 確定値 / 表示形式の回帰", () => {
  const pending = lib.qfBuildPerfSnapshot({ ttft_ms: null, chars: 0 });
  assert.equal(pending.ttft_ms, null);
  assert.equal(lib.qfFormatPerf(Object.assign({}, pending, { pending: true })), "TTFT …");
  const arrived = lib.qfBuildPerfSnapshot({ ttft_ms: 200, gen_ms: 1000, chars: 720, exact: false });
  assert.equal(lib.qfFormatPerf(arrived), "TTFT 0.2s · ~400 tok/s");
  const exact = lib.qfBuildPerfSnapshot({ ttft_ms: 180, gen_ms: 900, chars: 720, tokens: 350, exact: true });
  assert.equal(lib.qfFormatPerf(exact), "TTFT 0.2s · 389 tok/s");
  assert.equal(lib.qfFormatPerf(exact).includes("~"), false);
  assert.equal(lib.qfFormatPerf(null), "");
});

/* ---------- AI図書館（十進分類ルーター） ---------- */

test("AI図書館: 棚は 000 / 100 / 300 の3つで、内容は肯定の確定事実と正の1行テンプレートだけ", () => {
  assert.deepEqual(lib.QF_LIBRARY_SHELVES.map((s) => s.code), ["000", "100", "300"]);
  for (const shelf of lib.QF_LIBRARY_SHELVES) {
    assert.ok(shelf.name.startsWith(shelf.code));
    assert.ok(shelf.keywords.length >= 8, shelf.code + " のキーワード");
    assert.ok(shelf.facts.length >= 2, shelf.code + " の確定事実");
    assert.ok(shelf.templates.length >= 1, shelf.code + " のテンプレート");
    const text = shelf.facts.concat(shelf.templates).join("\n");
    /* 否定文・禁止例のトラップ語を入れない（肯定の確定事実と正の1行テンプレートのみ） */
    assert.equal(/ない|しない|禁止|するな|ません|消さな/.test(text), false, shelf.code + " に否定文が混入: " + text);
  }
  const s100 = lib.QF_LIBRARY_SHELVES.find((s) => s.code === "100");
  for (const kw of ["矩形", "重な", "AABB", "isHit", "ゲーム", "衝突", "当たり判定"]) {
    assert.ok(s100.keywords.includes(kw), "100 のキーワードに " + kw);
  }
});

test("AI図書館ルーター: 量子化＋首都→000、矩形 isHit→100（300 へ誤爆しない）、CSV 分割→300、無関係→null", () => {
  const t1 = "日本の首都はどこですか？また、ローカルLLMを2ビットに強く量子化すると何が起きるか、2文で分かりやすく教えてください。";
  const t2 = "JavaScriptで2つの矩形 a, b (x, y, w, h) が重なっているか判定する関数 isHit(a, b) を簡潔に書いて。";
  const t3 = "JavaScriptで 'a,,b,' をカンマで分割して空文字も残す関数 splitCsvSimple(s) を1つ書いて。";
  assert.equal(lib.qfLibrarySearch(t1).code, "000");
  assert.equal(lib.qfLibrarySearch(t2).code, "100");
  assert.equal(lib.qfLibrarySearch(t3).code, "300");
  assert.equal(lib.qfLibrarySearch("AABB 衝突判定 ゲーム").code, "100");
  assert.equal(lib.qfLibrarySearch("こんにちは"), null);
  assert.equal(lib.qfLibrarySearch(""), null);
  assert.equal(lib.qfLibrarySearch(null), null);
});

test("AI図書館メモ: 棚の確定事実とテンプレートを <memo> ブロックにまとめ、デュアル思考メモ（600字上限）と同居できる", () => {
  const shelf = lib.qfLibrarySearch("矩形の当たり判定 AABB isHit");
  const memo = lib.qfLibraryMemo(shelf);
  assert.ok(memo.startsWith("[AI図書館 100 "));
  assert.ok(memo.includes("確定事実:"));
  assert.ok(memo.includes("AABB"));
  assert.equal(memo.includes("<memo>"), false);

  const block = lib.qfComposeMemoBlock(memo, "  - 固定した重要メモ  ");
  assert.ok(block.startsWith("<memo>\n"));
  assert.ok(block.endsWith("\n</memo>"));
  assert.ok(block.includes(memo));
  assert.ok(block.includes("[重要メモ（前ターン確定）]\n- 固定した重要メモ"));

  const long = "あ".repeat(900);
  const capped = lib.qfComposeMemoBlock("", long);
  assert.equal(capped.length < 700, true);
  assert.equal(capped.includes("あ".repeat(601)), false);

  assert.equal(lib.qfComposeMemoBlock("", ""), "");
  assert.equal(lib.qfComposeMemoBlock(null, null), "");
});

/* ---------- フロント側 <memo> ストリーム分離（llama-server 直接接続用） ---------- */

test("<memo> 分離: チャンク境界を跨いでも メモ と 本文 に分かれ、タグの無い応答はそのまま本文", () => {
  const sp = lib.qfCreateMemoStreamSplitter();
  let memo = "";
  let content = "";
  for (const chunk of ["<me", "mo>メモ\n</mem", "o>本文で", "す"]) {
    const out = sp.push(chunk);
    memo += out.memo;
    content += out.content;
  }
  const tail = sp.flush();
  memo += tail.memo;
  content += tail.content;
  assert.equal(memo, "メモ\n");
  assert.equal(content, "本文です");

  const plain = lib.qfCreateMemoStreamSplitter();
  let pc = "";
  for (const chunk of ["こんにちは ", "これは < 1 です"]) pc += plain.push(chunk).content;
  const pt = plain.flush();
  pc += pt.content;
  assert.equal(pc, "こんにちは これは < 1 です");
  assert.equal(pt.memo, "");
});

test("<memo> 分離: 未閉じタグは flush で安全に確定し、前後の本文と複数ブロックも扱える", () => {
  const sp1 = lib.qfCreateMemoStreamSplitter();
  const a = sp1.push("<memo>未閉じのメモ");
  const b = sp1.flush();
  assert.equal(a.content + b.content, "");
  assert.equal(a.memo + b.memo, "未閉じのメモ");

  const sp2 = lib.qfCreateMemoStreamSplitter();
  let m = "";
  let c = "";
  for (const ch of ["前文 ", "<memo>メモ1</memo>", " 中 ", "<memo>メモ2</memo>", " 後文"]) {
    const o = sp2.push(ch);
    m += o.memo;
    c += o.content;
  }
  const t = sp2.flush();
  m += t.memo;
  c += t.content;
  assert.equal(m, "メモ1メモ2");
  assert.equal(c, "前文  中  後文");

  const sp3 = lib.qfCreateMemoStreamSplitter();
  const p1 = sp3.push("abc<");
  assert.equal(p1.content, "abc");
  const p2 = sp3.push("def");
  assert.equal(p1.content + p2.content, "abc<def");
  assert.equal(sp3.flush().content, "");
});

/* ---------- フロント側 <think>/<thought> ストリーム分離（v6.10.2） ---------- */

test("<think> 分離: 通常・チャンク境界跨ぎ（大文字小文字無視）・未閉じ flush・<thought> 対応", () => {
  const sp = lib.qfCreateThinkStreamSplitter();
  const a = sp.push("前置<think>考え中</think>後置");
  assert.equal(a.think, "考え中");
  assert.equal(a.content, "前置後置");
  const f = sp.flush();
  assert.equal(f.think + f.content, "");

  /* チャンク境界跨ぎ＋大文字小文字無視（<THINK> / </Thi>） */
  const sp2 = lib.qfCreateThinkStreamSplitter();
  let think = "";
  let content = "";
  for (const chunk of ["本文A<TH", "INK>思考", "中</Thi", "nk>本文", "B"]) {
    const o = sp2.push(chunk);
    think += o.think;
    content += o.content;
  }
  const t2 = sp2.flush();
  think += t2.think;
  content += t2.content;
  assert.equal(think, "思考中");
  assert.equal(content, "本文A本文B");

  /* <thought> と未閉じタグの flush */
  const sp3 = lib.qfCreateThinkStreamSplitter();
  const o3 = sp3.push("前<thought>未閉じの思考");
  assert.equal(o3.content, "前");
  assert.equal(o3.think, "未閉じの思考");
  const f3 = sp3.flush();
  assert.equal(f3.think, "");
  assert.equal(f3.content, "");

  /* タグの無い応答・タグに見える断片はそのまま本文 */
  const sp4 = lib.qfCreateThinkStreamSplitter();
  let c4 = "";
  for (const chunk of ["a <t", "h ではなく < 1 です", " <thx>"]) c4 += sp4.push(chunk).content;
  c4 += sp4.flush().content;
  assert.equal(c4, "a <th ではなく < 1 です <thx>");

  /* 対にならない閉じタグは本文に残さない */
  const sp5 = lib.qfCreateThinkStreamSplitter();
  let c5 = "";
  for (const chunk of ["前<", "/think>後"]) c5 += sp5.push(chunk).content;
  c5 += sp5.flush().content;
  assert.equal(c5, "前後");
});

test("思考内 <memo> 分離: <think> の中の <memo> を重要メモへ分離し、思考メイン・本文にタグを残さない", () => {
  const thinkSp = lib.qfCreateThinkStreamSplitter();
  const thinkMemoSp = lib.qfCreateMemoStreamSplitter();
  const contentMemoSp = lib.qfCreateMemoStreamSplitter();
  let thinkMain = "";
  let memo = "";
  let content = "";
  const route = (t) => {
    if (t.think) { const m = thinkMemoSp.push(t.think); thinkMain += m.content; memo += m.memo; }
    if (t.content) { const m = contentMemoSp.push(t.content); content += m.content; memo += m.memo; }
  };
  for (const ch of ["<thi", "nk>思考A<me", "mo>重要メモ</me", "mo>思考B</th", "ink>本文A<memo>本文", "メモ</memo>本文B"]) {
    route(thinkSp.push(ch));
  }
  route(thinkSp.flush());
  const tmf = thinkMemoSp.flush(); thinkMain += tmf.content; memo += tmf.memo;
  const cmf = contentMemoSp.flush(); content += cmf.content; memo += cmf.memo;
  assert.equal(thinkMain, "思考A思考B");
  assert.equal(memo, "重要メモ本文メモ");
  assert.equal(content, "本文A本文B");
  assert.equal(/<\/?(?:think|thought|memo)>/i.test(thinkMain + memo + content), false);
});

test("思考ライブ表示の組み込み: autoOpenLive で自動展開・思考/思考内 memo 分割器・reasoning-format の注意書き", () => {
  assert.match(appSrc, /const thinkSplitter = qfCreateThinkStreamSplitter\(\);/);
  assert.match(appSrc, /const thinkMemoSplitter = opts\.localMemoSplit \? qfCreateMemoStreamSplitter\(\) : null;/);
  assert.match(appSrc, /const autoOpenLive = \(\) => \{/);
  assert.ok(appSrc.includes("autoOpenLive();"));
  assert.ok(lib.QF_LLAMA_GUIDE.note.includes("--reasoning-format deepseek"));
  assert.ok(lib.QF_LLAMA_GUIDE.note.includes("思考"));
  /* 起動コマンド本体には未知オプションのリスクがあるため足さない */
  assert.equal(lib.QF_LLAMA_GUIDE.termux.includes("--reasoning-format"), false);
  assert.equal(lib.QF_LLAMA_GUIDE.pc.includes("--reasoning-format"), false);
});

/* ---------- llama-server プリセット・導入ガイド・モデルラインナップ ---------- */

test("llama-server プリセット: 接続先とモデル名が一致し、ガイドに Termux / PC の起動コマンドがある", () => {
  assert.equal(lib.QF_LOCAL_PRESET.url, "http://127.0.0.1:8080/v1");
  assert.equal(lib.QF_LOCAL_PRESET.model, "local-model");
  assert.equal(lib.QF_LOCAL_PRESET.apiFormat, "openai");
  assert.ok(lib.QF_LLAMA_GUIDE.termux.includes("pkg install llama-cpp"));
  assert.ok(lib.QF_LLAMA_GUIDE.termux.includes("llama-server -hf mradermacher/Qwen2.5-1.5B-Instruct-abliterated-i1-GGUF:IQ2_XXS"));
  assert.ok(lib.QF_LLAMA_GUIDE.termux.includes("--host 127.0.0.1 --port 8080 -t 4 -fa 1"));
  assert.ok(lib.QF_LLAMA_GUIDE.pc.includes("-m Qwen2.5-1.5B-Instruct-abliterated.i1-IQ2_XXS.gguf"));
  assert.ok(lib.QF_LLAMA_GUIDE.pc.includes("--host 127.0.0.1 --port 8080 -t 4 -fa 1"));
  assert.ok(lib.QF_LLAMA_GUIDE.note.includes("127.0.0.1:8080"));
});

test("Termux 1回セットアップ: llama-server 確認と ~/.shortcuts/Start-QwenFree-Local.sh 作成、Termux:Widget の説明と pkg 未検証の注意", () => {
  const g = lib.QF_LLAMA_GUIDE;
  assert.ok(g.termuxSetup.includes("command -v llama-server"));
  assert.ok(g.termuxSetup.includes("pkg install -y llama-cpp"));
  assert.ok(g.termuxSetup.includes("mkdir -p ~/.shortcuts"));
  assert.ok(g.termuxSetup.includes("> ~/.shortcuts/Start-QwenFree-Local.sh <<'EOF'"));
  assert.ok(g.termuxSetup.includes("llama-server -hf mradermacher/Qwen2.5-1.5B-Instruct-abliterated-i1-GGUF:IQ2_XXS --host 127.0.0.1 --port 8080 -t 4 -fa 1"));
  assert.ok(g.termuxSetup.includes("chmod +x ~/.shortcuts/Start-QwenFree-Local.sh"));
  assert.ok(g.termuxSetup.includes("Termux:Widget"));
  assert.ok(g.termuxSetupNote.includes("Termux:Widget"));
  assert.ok(g.termuxSetupNote.includes("1タップ"));
  /* 未検証の前提を明記し「確実」と書かない */
  assert.ok(g.termuxSetupNote.includes("pkg install llama-cpp"));
  assert.ok(g.termuxSetupNote.includes("環境により"));
  assert.ok(g.termuxSetupNote.includes("未検証"));
  assert.equal(/確実/.test(g.termuxSetup + g.termuxSetupNote), false);
});

test("モデルラインナップ: 無検閲（abliterated / Heretic）精鋭 7 本のみ（通常版なし）・実在確認済みサイズ", () => {
  const models = lib.QF_LLAMA_MODELS;
  assert.equal(models.length, 7);
  assert.deepEqual(models.map((m) => m.id), ["1.5b", "1.7b", "e2b", "3b", "coder3b", "4b", "6b"]);
  const repos = models.map((m) => m.repo);
  const expectedRepos = [
    "mradermacher/Qwen2.5-1.5B-Instruct-abliterated-i1-GGUF",
    "Vortecks/LFM3-1.7B-Heretic-Abliterated-GGUF",
    "huihui-ai/Huihui-gemma-4-E2B-it-qat-q4_0-unquantized-abliterated-GGUF",
    "mradermacher/Qwen2.5-3B-Instruct-abliterated-GGUF",
    "bartowski/Qwen2.5-Coder-3B-Instruct-abliterated-GGUF",
    "mradermacher/Huihui-Qwen3.5-4B-abliterated-GGUF",
    "DavidAU/Qwen3-6B-Hivemind-Instruct-Heretic-Abliterated-Uncensored-NEO-Imatrix-GGUF",
  ];
  assert.deepEqual(repos, expectedRepos);
  /* 通常版（非 abliterated）は含めない */
  for (const r of repos) assert.ok(/abliterated|Heretic/i.test(r), r);
  assert.equal(repos.includes("Qwen/Qwen2.5-1.5B-Instruct-GGUF"), false);
  const variants = models.reduce((n, m) => n + m.variants.length, 0);
  assert.equal(variants, 12);

  const byId = Object.fromEntries(models.map((m) => [m.id, m]));
  /* 1.5B の実測環境は EPYC 4コア（S23 実測ではない） */
  assert.equal(byId["1.5b"].note, "日本語対応・EPYC 4コア環境で CPU 23〜30 tok/s 実測（S23 未実測）");
  for (const m of models) assert.equal(m.note.includes("Galaxy S23 で CPU"), false, m.id + " の note");
  assert.equal(byId["1.5b"].variants[0].file, "Qwen2.5-1.5B-Instruct-abliterated.i1-IQ2_XXS.gguf");
  assert.equal(byId["1.5b"].variants[0].size, "487 MiB");
  assert.equal(byId["1.5b"].variants[0].bytes, 511018304);

  assert.equal(byId["1.7b"].variants[0].file, "LFM3-1.7B-Heretic-Abliterated-Q4_K_M.gguf");
  assert.equal(byId["1.7b"].variants[0].size, "1.0 GiB");
  assert.equal(byId["1.7b"].variants[0].bytes, 1099627040);
  assert.equal(byId["1.7b"].variants[1].file, "LFM3-1.7B-Heretic-Abliterated-Q2_K.gguf");
  assert.equal(byId["1.7b"].variants[1].size, "715 MiB");
  assert.equal(byId["1.7b"].variants[1].bytes, 750153760);

  assert.equal(byId["e2b"].variants[0].file, "Huihui-gemma-4-E2B-it-qat-q4_0-unquantized-abliterated-Q4_K.gguf");
  assert.equal(byId["e2b"].variants[0].size, "3.2 GiB");
  assert.equal(byId["e2b"].variants[0].bytes, 3416118240);

  assert.equal(byId["3b"].variants[0].file, "Qwen2.5-3B-Instruct-Abliterated.Q4_K_M.gguf");
  assert.equal(byId["3b"].variants[0].size, "2.0 GiB");
  assert.equal(byId["3b"].variants[1].file, "Qwen2.5-3B-Instruct-Abliterated.Q2_K.gguf");
  assert.equal(byId["3b"].variants[1].size, "1.3 GiB");

  assert.ok(byId["coder3b"].variants.some((v) => v.file === "Qwen2.5-Coder-3B-Instruct-abliterated-Q4_K_M.gguf" && v.size === "1.8 GiB"));
  assert.ok(byId["coder3b"].variants.some((v) => v.file === "Qwen2.5-Coder-3B-Instruct-abliterated-Q2_K.gguf" && v.size === "1.2 GiB"));

  assert.equal(byId["4b"].variants[0].file, "Huihui-Qwen3.5-4B-abliterated.Q4_K_M.gguf");
  assert.equal(byId["4b"].variants[0].size, "2.5 GiB");
  assert.equal(byId["4b"].variants[1].file, "Huihui-Qwen3.5-4B-abliterated.Q2_K.gguf");
  assert.equal(byId["4b"].variants[1].size, "1.7 GiB");

  assert.ok(byId["6b"].variants.some((v) => v.size === "3.4 GiB"));
  assert.ok(byId["6b"].variants.some((v) => v.size === "2.0 GiB"));
  assert.equal(byId["6b"].ctx, "-c 2048");

  const cmd15 = lib.qfLlamaServerCommand(byId["1.5b"], byId["1.5b"].variants[0]);
  assert.equal(cmd15, "llama-server -hf mradermacher/Qwen2.5-1.5B-Instruct-abliterated-i1-GGUF:IQ2_XXS --host 127.0.0.1 --port 8080 -t 4 -fa 1");
  const cmd17 = lib.qfLlamaServerCommand(byId["1.7b"], byId["1.7b"].variants[0]);
  assert.equal(cmd17, "llama-server -hf Vortecks/LFM3-1.7B-Heretic-Abliterated-GGUF:Q4_K_M --host 127.0.0.1 --port 8080 -t 4 -fa 1");
  const cmd6 = lib.qfLlamaServerCommand(byId["6b"], byId["6b"].variants[1]);
  assert.ok(cmd6.endsWith("--host 127.0.0.1 --port 8080 -t 4 -fa 1 -c 2048"));
  /* 全コマンドが -hf <repo>:<quant> --host 127.0.0.1 --port 8080 -t 4 -fa 1 形式に統一されている */
  for (const m of models) {
    for (const v of m.variants) {
      const c = lib.qfLlamaServerCommand(m, v);
      assert.ok(c.startsWith("llama-server -hf " + m.repo + ":" + v.quant + " --host 127.0.0.1 --port 8080 -t 4 -fa 1"), c);
    }
  }
  const curl15 = lib.qfLlamaCurlCommand(byId["1.5b"], byId["1.5b"].variants[0]);
  assert.equal(curl15, "curl -L -o Qwen2.5-1.5B-Instruct-abliterated.i1-IQ2_XXS.gguf \"https://huggingface.co/mradermacher/Qwen2.5-1.5B-Instruct-abliterated-i1-GGUF/resolve/main/Qwen2.5-1.5B-Instruct-abliterated.i1-IQ2_XXS.gguf\"");

  /* 全 12 バリアントに GGUF 直接ダウンロード URL（resolve/main・実在確認済み repo/file から組み立て） */
  let dlCount = 0;
  for (const m of models) {
    for (const v of m.variants) {
      const u = lib.qfLlamaDirectUrl(m, v);
      assert.equal(u, "https://huggingface.co/" + m.repo + "/resolve/main/" + v.file);
      assert.ok(u.startsWith("https://huggingface.co/"));
      assert.ok(u.includes("/resolve/main/"));
      assert.equal(/\s/.test(u), false);
      dlCount += 1;
    }
  }
  assert.equal(dlCount, 12);
  assert.equal(lib.qfLlamaDirectUrl(byId["1.7b"], byId["1.7b"].variants[1]), "https://huggingface.co/Vortecks/LFM3-1.7B-Heretic-Abliterated-GGUF/resolve/main/LFM3-1.7B-Heretic-Abliterated-Q2_K.gguf");
});

/* ---------- アプリ更新（GitHub Releases 経由の更新確認・ワンタップ APK 更新） ---------- */

test("アプリ更新: バージョン定数とタグ解析（local-v6.10.3 → [6,10,3]、local-v 以外は null）", () => {
  assert.equal(lib.QF_LOCAL_VERSION, "6.10.3");
  assert.equal(lib.QF_LOCAL_REPO, "Natlium/qwenfree");
  assert.equal(lib.QF_LOCAL_TAG_PREFIX, "local-v");
  assert.equal(lib.QF_LOCAL_RELEASES_API, "https://api.github.com/repos/Natlium/qwenfree/releases?per_page=20");
  assert.deepEqual(lib.qfParseLocalVersion("local-v6.10.2"), [6, 10, 2]);
  assert.deepEqual(lib.qfParseLocalVersion("local-v6.10"), [6, 10]);
  assert.deepEqual(lib.qfParseLocalVersion("local-v10.0.0"), [10, 0, 0]);
  assert.equal(lib.qfParseLocalVersion("v6.10"), null);
  assert.equal(lib.qfParseLocalVersion("v6.11"), null);
  assert.equal(lib.qfParseLocalVersion("local-v"), null);
  assert.equal(lib.qfParseLocalVersion("local-v6.x.1"), null);
  assert.equal(lib.qfParseLocalVersion("local-v6.10.2-beta"), null);
  assert.equal(lib.qfParseLocalVersion(""), null);
  assert.equal(lib.qfParseLocalVersion(null), null);
  assert.equal(lib.qfParseLocalVersion(undefined), null);
});

test("アプリ更新: qfCompareVersions は semver 比較（-1 / 0 / 1）", () => {
  assert.equal(lib.qfCompareVersions([6, 10, 1], [6, 10, 2]), -1);
  assert.equal(lib.qfCompareVersions([6, 10, 2], [6, 10, 1]), 1);
  assert.equal(lib.qfCompareVersions([6, 10, 1], [6, 10, 1]), 0);
  assert.equal(lib.qfCompareVersions([6, 10], [6, 10, 0]), 0);
  assert.equal(lib.qfCompareVersions([6, 2, 0], [6, 10, 0]), -1);
  assert.equal(lib.qfCompareVersions([7, 0, 0], [6, 99, 99]), 1);
  assert.equal(lib.qfCompareVersions("6.10.1", "6.10.2"), -1);
  assert.equal(lib.qfCompareVersions("6.10.2", "6.10.2-local"), 0);
  assert.equal(lib.qfCompareVersions("v6.11", "6.10.2"), 1);
});

test("アプリ更新: qfPickLatestLocalRelease は local-v* のみ・draft 除外・本体タグ v6.11 無視・asset 抽出", () => {
  const apk2 = "https://github.com/Natlium/qwenfree/releases/download/local-v6.10.2/QwenFree-Local.apk";
  const html2 = "https://github.com/Natlium/qwenfree/releases/download/local-v6.10.2/QwenFree-Local.html";
  const releases = [
    { tag_name: "v6.11", draft: false, name: "本体 v6.11", html_url: "https://github.com/Natlium/qwenfree/releases/tag/v6.11",
      assets: [{ name: "QwenFree-Local.apk", browser_download_url: "https://example.com/wrong-v611.apk" }] },
    { tag_name: "local-v6.10.2", draft: false, prerelease: false, name: "QwenFree ~Local v6.10.2", body: "更新メモ", html_url: "https://github.com/Natlium/qwenfree/releases/tag/local-v6.10.2",
      assets: [
        { name: "QwenFree-Local.apk", browser_download_url: apk2 },
        { name: "QwenFree-Local.html", browser_download_url: html2 },
        { name: "other.txt", browser_download_url: "https://github.com/Natlium/qwenfree/releases/download/local-v6.10.2/other.txt" },
      ] },
    { tag_name: "local-v6.10.3", draft: true, name: "下書き v6.10.3", body: "下書き", html_url: "https://example.com/draft",
      assets: [{ name: "QwenFree-Local.apk", browser_download_url: "https://example.com/draft.apk" }] },
    { tag_name: "local-v6.10.1", draft: false, name: "QwenFree ~Local v6.10.1", body: "今の版", html_url: "https://github.com/Natlium/qwenfree/releases/tag/local-v6.10.1", assets: [] },
  ];
  const picked = lib.qfPickLatestLocalRelease(releases, "6.10.1");
  assert.equal(picked.hasUpdate, true);
  assert.equal(picked.tag, "local-v6.10.2");
  assert.deepEqual(picked.version, [6, 10, 2]);
  assert.equal(picked.name, "QwenFree ~Local v6.10.2");
  assert.equal(picked.body, "更新メモ");
  assert.equal(picked.apkUrl, apk2);
  assert.equal(picked.htmlUrl, html2);
  assert.equal(picked.htmlPageUrl, "https://github.com/Natlium/qwenfree/releases/tag/local-v6.10.2");

  /* 現在の版（local-v6.10.1）が最新なら hasUpdate=false（本体 v6.11 が混ざっても無視） */
  const latest = lib.qfPickLatestLocalRelease([
    { tag_name: "v6.11", draft: false, name: "本体 v6.11", html_url: "https://github.com/Natlium/qwenfree/releases/tag/v6.11", assets: [] },
    { tag_name: "local-v6.10.1", draft: false, name: "QwenFree ~Local v6.10.1", body: "今の版", html_url: "https://github.com/Natlium/qwenfree/releases/tag/local-v6.10.1", assets: [] },
  ], "6.10.1");
  assert.equal(latest.hasUpdate, false);
  assert.equal(latest.tag, "local-v6.10.1");
  assert.equal(latest.apkUrl, "");
  assert.equal(latest.htmlUrl, "");

  /* 本体タグだけ・draft だけ・壊れた入力は null */
  assert.equal(lib.qfPickLatestLocalRelease([{ tag_name: "v6.11", draft: false, body: "本体" }], "6.10.1"), null);
  assert.equal(lib.qfPickLatestLocalRelease([{ tag_name: "local-v6.10.3", draft: true }], "6.10.1"), null);
  assert.equal(lib.qfPickLatestLocalRelease([{ tag_name: "local-vbad", draft: false }], "6.10.1"), null);
  assert.equal(lib.qfPickLatestLocalRelease([], "6.10.1"), null);
  assert.equal(lib.qfPickLatestLocalRelease(null, "6.10.1"), null);
  assert.equal(lib.qfPickLatestLocalRelease(undefined, "6.10.1"), null);
});

/* ---------- 組み込み確認（回帰防止） ---------- */

test("index.html: 図書館／デュアルのトグルと、プリセット・導入ガイド・ラインナップの要素がある", () => {
  for (const id of [
    "op-library", "op-dual", "op-library-state", "op-dual-state",
    "preset-llama", "preset-llama-status", "llama-guide",
    "guide-cmd-termux", "guide-cmd-pc", "guide-copy-termux", "guide-copy-pc", "guide-note", "llama-models",
    "guide-cmd-termux-setup", "guide-copy-termux-setup", "guide-termux-setup-note", "termux-setup-block",
  ]) {
    assert.ok(htmlSrc.includes(`id="${id}"`), "index.html に id=" + id);
  }
  assert.equal(htmlSrc.includes("s-url-preset"), false);
  assert.equal(htmlSrc.includes("field-url"), false);
  assert.ok(htmlSrc.includes("<title>QwenFree ~Local</title>"));
  /* ボタン絵文字禁止（トグル・プリセット・ガイドのボタン内に絵文字を置かない） */
  const btnBlock = htmlSrc.slice(htmlSrc.indexOf('id="op-library"') - 200, htmlSrc.indexOf('id="op-library-state"'));
  assert.ok(btnBlock.includes("<svg"));
  assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(btnBlock), false);
});

test("app.js 組み込み: 図書館メモ注入・フロント分離・ローカル二重思考が接続されている", () => {
  assert.match(appSrc, /qfLibrarySearch\(plainUserText\)/);
  assert.match(appSrc, /qfComposeMemoBlock\(libraryShelf \? qfLibraryMemo\(libraryShelf\) : "", carryMemo\)/);
  assert.match(appSrc, /localMemoSplit: localDualOn/);
  assert.match(appSrc, /const memoSplitter = opts\.localMemoSplit \? qfCreateMemoStreamSplitter\(\) : null;/);
  assert.match(appSrc, /function dualThinkingAvailable\(model\)/);
  assert.match(appSrc, /dualBtn\.hidden = !avail;/);
  assert.match(appSrc, /libBtn\.hidden = !libAvail;/);
  /* ラインナップ描画は textContent を使う（XSS 安全） */
  assert.match(appSrc, /cmdEl\.textContent = cmd;/);
  assert.match(appSrc, /file\.textContent = v\.file;/);
  assert.match(appSrc, /repo\.textContent = entry\.repo;/);
  /* 設定ラインナップ: 全バリアントに GGUF 直接ダウンロードリンク（_blank / noopener noreferrer / SVGのみ） */
  assert.match(appSrc, /dl\.className = "btn small lm-dl";/);
  assert.match(appSrc, /dl\.href = qfLlamaDirectUrl\(entry, v\);/);
  assert.match(appSrc, /dl\.target = "_blank";/);
  assert.match(appSrc, /dl\.rel = "noopener noreferrer";/);
  assert.match(appSrc, /dlLabel\.textContent = "GGUF を直接ダウンロード";/);
  assert.match(appSrc, /card\.id = "lm-" \+ entry\.id;/);
  /* コンポーザーのモデル選択: 無検閲7本のセクション（GGUF DL・設定で見る／導入・選択） */
  assert.match(appSrc, /box\.appendChild\(buildModelLineupSection\(pick\)\);/);
  assert.match(appSrc, /fallbackBox\.appendChild\(buildModelLineupSection\(pickModelChoice\)\);/);
  assert.match(appSrc, /dlText\.textContent = "GGUF DL";/);
  assert.match(appSrc, /sel\.textContent = "選択";/);
  assert.match(appSrc, /goto\.textContent = "設定で見る／導入";/);
  assert.match(appSrc, /card\.scrollIntoView\(\{ block: "start", behavior: "auto" \}\);/);
  assert.match(appSrc, /card\.focus\(\{ preventScroll: true \}\);/);
  assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test("GGUF DL選択設定で見る／導入"), false);
  assert.match(appSrc, /\/\* QF-LIB-BEGIN/);
  assert.match(appSrc, /\/\* QF-LIB-END \*\//);
});

test("Android: 別パッケージ jp.ashisu.qwenfreelocal・ラベル QwenFree ~Local・cleartext 許可・assets 起動", () => {
  assert.ok(manifestSrc.includes('package="jp.ashisu.qwenfreelocal"'));
  assert.ok(manifestSrc.includes('android:label="QwenFree ~Local"'));
  assert.ok(manifestSrc.includes('android:usesCleartextTraffic="true"'));
  assert.ok(manifestSrc.includes('android:versionCode="4"'));
  assert.ok(manifestSrc.includes('android:versionName="6.10.3-local"'));
  assert.equal(manifestSrc.includes('android:versionCode="3"'), false);
  assert.equal(manifestSrc.includes('android:versionCode="2"'), false);
  assert.equal(manifestSrc.includes('android:versionCode="1"'), false);
  assert.equal(manifestSrc.includes("jp.ashisu.qwenchat"), false);
  assert.ok(activitySrc.includes('HOME_URL = "file:///android_asset/index.html"'));
  assert.ok(activitySrc.includes("settings.setAllowUniversalAccessFromFileURLs(true)"));
  assert.ok(activitySrc.includes('HOME_PREFIX = "file:///android_asset/"'));
  /* GGUF 直接ダウンロード等の外部 URL を WebView 内で固まらせず外部ブラウザ／ダウンローダーへ渡す */
  assert.ok(activitySrc.includes("public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request)"));
  assert.ok(activitySrc.includes("webView.setDownloadListener(new DownloadListener()"));
  assert.ok(activitySrc.includes("openExternal(url);"));
  assert.ok(activitySrc.includes("new Intent(Intent.ACTION_VIEW, Uri.parse(url))"));
  assert.ok(activitySrc.includes('s.equals("http") || s.equals("https") || s.equals("mailto")'));
});

test("アプリ更新 UI 組み込み: 設定の GitHub Releases セクション・APP_VERSION・CSP に api.github.com を阻む指定なし", () => {
  assert.ok(appSrc.includes('const APP_VERSION = "6.10.3-local";'));
  for (const id of ["updater-sec", "updater-current", "updater-check", "updater-check-label", "updater-status", "updater-detail"]) {
    assert.ok(htmlSrc.includes(`id="${id}"`), "index.html に id=" + id);
  }
  assert.ok(htmlSrc.includes("アプリ更新（GitHub Releases）"));
  assert.ok(htmlSrc.includes("更新を確認"));
  assert.ok(htmlSrc.includes("<strong id=\"updater-current\">v6.10.3-local</strong>"));
  /* 主ページ（設定シート）には CSP meta を置いていない（api.github.com への connect を阻む CSP がない） */
  const mainHead = htmlSrc.slice(0, htmlSrc.indexOf("<body>"));
  assert.equal(/Content-Security-Policy/i.test(mainHead), false);
  assert.match(appSrc, /fetch\(QF_LOCAL_RELEASES_API,/);
  assert.match(appSrc, /https:\/\/api\.github\.com\/repos\/" \+ QF_LOCAL_REPO \+ "\/releases\?per_page=20/);
  assert.match(appSrc, /setUpdaterStatus\("最新バージョンです（" \+ picked\.tag \+ "）", "ok"\);/);
  assert.match(appSrc, /notes\.textContent = res\.body\.length > 400 \? res\.body\.slice\(0, 400\) \+ "…" : res\.body;/);
  assert.match(appSrc, /a\.target = "_blank";/);
  assert.match(appSrc, /a\.rel = "noopener noreferrer";/);
  assert.match(appSrc, /"APK を更新ダウンロード"/);
  assert.match(appSrc, /"単一HTMLを開く"/);
  assert.match(appSrc, /"Release ページ"/);
  assert.match(appSrc, /\$\("updater-check"\)\.addEventListener\("click", checkAppUpdate\);/);
  /* アップデータ UI のブロックに絵文字なし・SVG あり */
  const updaterBlock = htmlSrc.slice(htmlSrc.indexOf('id="updater-sec"'), htmlSrc.indexOf("<h3 class=\"sec\">このアプリ</h3>"));
  assert.ok(updaterBlock.includes("<svg"));
  assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(updaterBlock), false);
  /* 更新メモ・新バージョン名は textContent で描画（XSS 安全） */
  assert.match(appSrc, /title\.textContent = res\.name \|\| res\.tag;/);
});

/* ---------- v6.10.3: Termux 裏ワンタップ導入（RUN_COMMAND バックグラウンド連携） ---------- */

test("Termux ブリッジ状態: qfBuildTermuxBridgeStatus はブリッジ無し・壊れた JSON でも安全にフォールバックする", () => {
  const fb = lib.qfBuildTermuxBridgeStatus(null, true);
  assert.deepEqual(fb, { termuxInstalled: false, permissionGranted: false, online: true, bridge: false });
  const fb2 = lib.qfBuildTermuxBridgeStatus(undefined, false);
  assert.deepEqual(fb2, { termuxInstalled: false, permissionGranted: false, online: false, bridge: false });
  const broken = lib.qfBuildTermuxBridgeStatus("{not json", true);
  assert.equal(broken.bridge, false);
  assert.equal(broken.online, true);
  assert.equal(broken.termuxInstalled, false);
  assert.equal(broken.permissionGranted, false);
  const ok = lib.qfBuildTermuxBridgeStatus(JSON.stringify({ termuxInstalled: true, permissionGranted: true, online: true, bridge: true }), false);
  assert.deepEqual(ok, { termuxInstalled: true, permissionGranted: true, online: true, bridge: true });
  /* online が欠けている／非 boolean ならフォールバック */
  const noOnline = lib.qfBuildTermuxBridgeStatus(JSON.stringify({ termuxInstalled: true, permissionGranted: false, bridge: true }), true);
  assert.equal(noOnline.online, true);
  assert.equal(noOnline.bridge, true);
  const objInput = lib.qfBuildTermuxBridgeStatus({ termuxInstalled: "yes", permissionGranted: 1, online: false, bridge: true }, true);
  assert.equal(objInput.termuxInstalled, false);
  assert.equal(objInput.permissionGranted, false);
  assert.equal(objInput.online, false);
  assert.equal(objInput.bridge, true);
});

test("Termux インストール指定検証: 正常系・シェルインジェクション拒否・非 Hugging Face URL 拒否", () => {
  const good = {
    repo: "mradermacher/Qwen2.5-1.5B-Instruct-abliterated-i1-GGUF",
    quant: "IQ2_XXS",
    filename: "Qwen2.5-1.5B-Instruct-abliterated.i1-IQ2_XXS.gguf",
    url: "https://huggingface.co/mradermacher/Qwen2.5-1.5B-Instruct-abliterated-i1-GGUF/resolve/main/Qwen2.5-1.5B-Instruct-abliterated.i1-IQ2_XXS.gguf",
    startServer: true,
  };
  assert.deepEqual(lib.qfValidateTermuxInstallSpec(good), { ok: true, error: "" });
  /* 全 12 バリアントが検証を通る */
  let count = 0;
  for (const m of lib.QF_LLAMA_MODELS) {
    for (const v of m.variants) {
      const r = lib.qfValidateTermuxInstallSpec({ repo: m.repo, quant: v.quant, filename: v.file, url: lib.qfLlamaDirectUrl(m, v), startServer: true });
      assert.equal(r.ok, true, m.id + " " + v.file + " " + r.error);
      count += 1;
    }
  }
  assert.equal(count, 12);

  /* シェルメタ文字を完全拒否 */
  const bads = [
    { ...good, filename: "x.gguf; rm -rf ~" },
    { ...good, filename: "x.gguf && id" },
    { ...good, filename: "x.gguf|sh" },
    { ...good, filename: "x.gguf$(whoami)" },
    { ...good, filename: "x.gguf`id`" },
    { ...good, filename: "x.gguf'quote" },
    { ...good, filename: 'x.gguf"quote' },
    { ...good, filename: "x.gguf\nrm -rf ~" },
    { ...good, filename: "x.gguf>out" },
    { ...good, filename: "x.gguf\\escape" },
    { ...good, repo: "org/repo;id" },
    { ...good, repo: "org/repo$(id)" },
    { ...good, repo: "../etc/passwd" },
    { ...good, quant: "Q4_K_M;id" },
    { ...good, quant: "Q4 K" },
    { ...good, filename: "notgguf.bin" },
    { ...good, filename: "../evil.gguf" },
  ];
  for (const b of bads) {
    const r = lib.qfValidateTermuxInstallSpec(b);
    assert.equal(r.ok, false, JSON.stringify(b));
    assert.ok(r.error.length > 0);
  }

  /* 非 Hugging Face URL・http・別ドメイン・パスインジェクション拒否 */
  const badUrls = [
    "https://evil.example.com/mradermacher/Qwen2.5-1.5B-Instruct-abliterated-i1-GGUF/resolve/main/x.gguf",
    "http://huggingface.co/mradermacher/Qwen2.5-1.5B-Instruct-abliterated-i1-GGUF/resolve/main/x.gguf",
    "https://huggingface.co.evil.com/org/repo/resolve/main/x.gguf",
    "https://huggingface.co/org/repo/resolve/main/x.gguf;id",
    "https://huggingface.co/org/repo/resolve/main/x.gguf$(id)",
    "https://huggingface.co/org/repo/../secret/x.gguf",
    "https://huggingface.co/org//repo/x.gguf",
    "javascript:alert(1)",
    "",
  ];
  for (const u of badUrls) {
    const r = lib.qfValidateTermuxInstallSpec({ ...good, url: u });
    assert.equal(r.ok, false, u);
  }
  assert.equal(lib.qfValidateTermuxInstallSpec(null).ok, false);
  assert.equal(lib.qfValidateTermuxInstallSpec({}).ok, false);
});

test("Termux 結果表示: qfDescribeTermuxResult は完了・起動済み・未導入・失敗を分かりやすく案内する", () => {
  const started = lib.qfDescribeTermuxResult(JSON.stringify({ ok: true, event: "started", message: "開始しました" }));
  assert.equal(started.ok, true);
  assert.equal(started.message, "開始しました");
  const empty = lib.qfDescribeTermuxResult("");
  assert.equal(empty.ok, true);
  assert.equal(empty.empty, true);
  const startedNoMsg = lib.qfDescribeTermuxResult(JSON.stringify({ ok: true, event: "started" }));
  assert.ok(startedNoMsg.message.includes("バックグラウンド導入を開始"));
  const done = lib.qfDescribeTermuxResult(JSON.stringify({ ok: true, event: "result", exitCode: 0, stdout: "QF_DL_DONE\nQF_SERVER_STARTED\n", stderr: "" }));
  assert.equal(done.ok, true);
  assert.equal(done.message, "モデル導入＆起動完了");
  const running = lib.qfDescribeTermuxResult(JSON.stringify({ ok: true, event: "result", exitCode: 0, stdout: "QF_DL_DONE\nQF_SERVER_ALREADY_RUNNING\n" }));
  assert.equal(running.message, "モデル導入完了（llama-server は起動済み）");
  const noLlama = lib.qfDescribeTermuxResult(JSON.stringify({ ok: true, event: "result", exitCode: 0, stdout: "NO_LLAMA_CPP\nQF_DL_DONE\nNO_LLAMA_CPP\n" }));
  assert.equal(noLlama.message, "DL完了（llama-server は未導入）");
  const dl = lib.qfDescribeTermuxResult(JSON.stringify({ ok: true, event: "result", exitCode: 0, stdout: "QF_DL_DONE\nQF_SERVER_SKIPPED\n" }));
  assert.ok(dl.message.startsWith("DL完了"));
  const failed = lib.qfDescribeTermuxResult(JSON.stringify({ ok: false, event: "result", exitCode: 1, stdout: "QF_DL_FAILED\n", stderr: "curl: (22)" }));
  assert.equal(failed.ok, false);
  assert.ok(failed.message.includes("ダウンロードに失敗"));
  const errmsg = lib.qfDescribeTermuxResult(JSON.stringify({ ok: false, event: "result", exitCode: -1, stdout: "", stderr: "", errmsg: "allow-external-apps property is not set" }));
  assert.equal(errmsg.ok, false);
  assert.ok(errmsg.message.includes("Termux で実行できませんでした"));
  const explicit = lib.qfDescribeTermuxResult(JSON.stringify({ ok: true, exitCode: 0, message: "カスタム完了", stdout: "", stderr: "" }));
  assert.equal(explicit.message, "カスタム完了");
  const broken = lib.qfDescribeTermuxResult("{broken");
  assert.equal(broken.ok, false);
});

test("Android v6.10.3: RUN_COMMAND 権限・queries・ACCESS_NETWORK_STATE・TermuxResultReceiver・ブリッジ", () => {
  const receiverPath = fileURLToPath(new URL("../android/src/jp/ashisu/qwenfreelocal/TermuxResultReceiver.java", import.meta.url));
  const receiverSrc = readFileSync(receiverPath, "utf8");
  assert.ok(manifestSrc.includes("com.termux.permission.RUN_COMMAND"));
  assert.ok(manifestSrc.includes("android.permission.ACCESS_NETWORK_STATE"));
  assert.ok(/<queries>[\s\S]*<package android:name="com\.termux" \/>[\s\S]*<\/queries>/.test(manifestSrc));
  assert.ok(manifestSrc.includes('android:name=".TermuxResultReceiver"'));
  assert.ok(manifestSrc.includes('android:exported="false"'));
  assert.ok(manifestSrc.includes("jp.ashisu.qwenfreelocal.TERMUX_RESULT"));
  assert.ok(receiverSrc.includes("MainActivity.handleTermuxResult"));
  /* Bridge 登録と JS インターフェース名 */
  assert.ok(activitySrc.includes('addJavascriptInterface(new TermuxBridge(), "QwenFreeTermux")'));
  assert.ok(activitySrc.includes("public boolean isAvailable()"));
  assert.ok(activitySrc.includes("public boolean hasPermission()"));
  assert.ok(activitySrc.includes("public boolean isOnline()"));
  assert.ok(activitySrc.includes("public String getStatus()"));
  assert.ok(activitySrc.includes("public void openAppPermissions()"));
  assert.ok(activitySrc.includes("public void openTermux()"));
  assert.ok(activitySrc.includes("public String installModel(String repo, String quant, String filename, String url, boolean startServer)"));
  /* RUN_COMMAND Intent の extras と PendingIntent（FLAG_MUTABLE を Android 12+ で付与） */
  assert.ok(activitySrc.includes("svc.setClassName(TERMUX_PACKAGE, TERMUX_RUN_COMMAND_SERVICE)"));
  assert.ok(activitySrc.includes("svc.setAction(ACTION_RUN_COMMAND)"));
  assert.ok(activitySrc.includes('"com.termux.RUN_COMMAND_PATH", "/data/data/com.termux/files/usr/bin/sh"'));
  assert.ok(activitySrc.includes('"com.termux.RUN_COMMAND_ARGUMENTS", new String[]{"-c", script}'));
  assert.ok(activitySrc.includes('"com.termux.RUN_COMMAND_WORKDIR", "/data/data/com.termux/files/home"'));
  assert.ok(activitySrc.includes('"com.termux.RUN_COMMAND_BACKGROUND", true'));
  assert.ok(activitySrc.includes('"com.termux.RUN_COMMAND_PENDING_INTENT", pending'));
  assert.ok(activitySrc.includes("PendingIntent.getBroadcast("));
  assert.ok(activitySrc.includes("PendingIntent.FLAG_MUTABLE"));
  assert.ok(activitySrc.includes("resultIntent.setPackage(getPackageName())"));
  assert.ok(activitySrc.includes("TermuxResultReceiver.class"));
  /* 結果は window.__qfTermuxResult へ JSON で返す */
  assert.ok(activitySrc.includes("window.__qfTermuxResult && window.__qfTermuxResult("));
  assert.ok(activitySrc.includes("JSONObject.quote(json)"));
  /* スクリプトの必須要素 */
  assert.ok(activitySrc.includes('mkdir -p \\"$HOME/qwenfree-models\\"'));
  assert.ok(activitySrc.includes('command -v curl >/dev/null 2>&1 || pkg install -y curl'));
  assert.ok(activitySrc.includes('command -v llama-server >/dev/null 2>&1 || pkg install -y llama-cpp'));
  assert.ok(activitySrc.includes('echo \\"NO_LLAMA_CPP\\"'));
  assert.ok(activitySrc.includes('curl -fL --retry 2 -C - -o'));
  assert.ok(activitySrc.includes("Start-QwenFree-Local.sh"));
  assert.ok(activitySrc.includes("nohup llama-server -m"));
  assert.ok(activitySrc.includes("--host 127.0.0.1 --port 8080 -t 4 -fa 1"));
  assert.ok(activitySrc.includes("server.log"));
  /* 検証: HF https 限定・シェルメタ拒否・トークン検証・例外を返す */
  assert.ok(activitySrc.includes("https://huggingface.co/"));
  assert.ok(activitySrc.includes("static String validateTermuxSpec"));
  assert.ok(activitySrc.includes("EXTRA_TERMUX_TOKEN"));
  assert.ok(activitySrc.includes("SecurityException"));
});

test("Web v6.10.3 組み込み: 2ステップ設定カード・裏で導入ボタン・権限案内・APK以外フォールバック", () => {
  assert.equal(lib.QF_TERMUX_ALLOW_EXTERNAL_CMD, "mkdir -p ~/.termux && grep -qxF 'allow-external-apps = true' ~/.termux/termux.properties 2>/dev/null || echo 'allow-external-apps = true' >> ~/.termux/termux.properties; termux-reload-settings");
  for (const id of [
    "termux-connect-block", "guide-cmd-termux-external", "guide-copy-termux-external",
    "termux-open-permissions", "termux-connect-note", "termux-connect-status",
  ]) {
    assert.ok(htmlSrc.includes(`id="${id}"`), "index.html に id=" + id);
  }
  const guideSrc = htmlSrc.slice(htmlSrc.indexOf('id="llama-guide"'), htmlSrc.indexOf("</details>", htmlSrc.indexOf('id="llama-guide"')));
  const connectIdx = guideSrc.indexOf('id="termux-connect-block"');
  const setupIdx = guideSrc.indexOf('id="termux-setup-block"');
  assert.ok(connectIdx > 0 && setupIdx > connectIdx, "2ステップカードは既存 Termux スクリプト枠の上");
  assert.ok(guideSrc.includes("初回2ステップ"));
  assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(guideSrc), false);
  /* app.js 側のブリッジ連携 */
  assert.match(appSrc, /function qfBuildTermuxBridgeStatus/);
  assert.match(appSrc, /function qfValidateTermuxInstallSpec/);
  assert.match(appSrc, /function getTermuxStatus\(\)/);
  assert.match(appSrc, /window\.QwenFreeTermux/);
  assert.match(appSrc, /api\.installModel\(spec\.repo, spec\.quant, spec\.filename, spec\.url, true\)/);
  assert.match(appSrc, /window\.__qfTermuxResult = function \(raw\)/);
  assert.match(appSrc, /label\.textContent = "裏で導入（Termux）"/);
  assert.match(appSrc, /label\.textContent = "オフライン中"/);
  assert.match(appSrc, /APK版でのみ Termux 裏起動に対応/);
  assert.match(appSrc, /Termux を入れてください/);
  assert.match(appSrc, /権限が必要です/);
  assert.match(appSrc, /b\.textContent = "アプリ権限を開く"/);
  assert.match(appSrc, /api\.openAppPermissions\(\)/);
  assert.match(appSrc, /actions\.appendChild\(makeTermuxButton\(entry, v, \$\("llama-models-status"\), "lm-termux"\)\)/);
  assert.match(appSrc, /vrow\.appendChild\(makeTermuxButton\(entry, v, opStatus, "op-termux"\)\)/);
  assert.match(appSrc, /guide-copy-termux-external/);
  assert.match(appSrc, /termux-open-permissions/);
});

/* ---------- v6.10.4-ndk: 完全 Termux レス化の土台（NDK JNI / CI） ---------- */

const nativeBridgePath = fileURLToPath(new URL("../android/src/jp/ashisu/qwenfreelocal/LlamaNativeBridge.java", import.meta.url));
const nativeCppPath = fileURLToPath(new URL("../android/native/qwenfree_llama_jni.cpp", import.meta.url));
const nativeCmakePath = fileURLToPath(new URL("../android/native/CMakeLists.txt", import.meta.url));
const buildShPath = fileURLToPath(new URL("../android/build.sh", import.meta.url));
const workflowPath = fileURLToPath(new URL("../ci/qwenfree-local-ndk-apk.yml", import.meta.url));

test("NDKブリッジ: LlamaNativeBridge は UnsatisfiedLinkError を握りつぶし、QwenFreeNative が MainActivity に登録される", () => {
  const bridgeSrc = readFileSync(nativeBridgePath, "utf8");
  assert.ok(bridgeSrc.includes('System.loadLibrary("qwenfree_llama")'));
  assert.ok(bridgeSrc.includes("catch (UnsatisfiedLinkError"));
  assert.ok(bridgeSrc.includes("public static boolean isAvailable()"));
  for (const m of ["nativeIsBuilt", "nativeLoadModel", "nativeUnloadModel", "nativeGenerate", "nativeRequestStop", "nativeGetLastError"]) {
    assert.ok(bridgeSrc.includes(m), m);
  }
  assert.ok(activitySrc.includes('addJavascriptInterface(new NativeBridge(), "QwenFreeNative")'));
  /* 既存ブリッジは残す */
  assert.ok(activitySrc.includes('addJavascriptInterface(new TermuxBridge(), "QwenFreeTermux")'));
  assert.ok(activitySrc.includes('addJavascriptInterface(new Bridge(), "AndroidBridge")'));
  for (const m of [
    "public boolean isAvailable()", "public String downloadModel", "public String listModels()",
    "public String loadModel", "public String unloadModel()", "public String generate(", "public String stop()",
  ]) {
    assert.ok(activitySrc.includes(m), "NativeBridge: " + m);
  }
  assert.ok(activitySrc.includes("window.__qfNativeEvent && window.__qfNativeEvent("));
  assert.ok(activitySrc.includes("JSONObject.quote(json)"));
  assert.ok(activitySrc.includes("https://huggingface.co/"));
  assert.ok(activitySrc.includes("validateNativeFilename"));
  assert.ok(activitySrc.includes("validateNativeUrl"));
  assert.ok(activitySrc.includes('new File(getFilesDir(), "models")'));
  assert.ok(activitySrc.includes("Range") && activitySrc.includes('"bytes=" + existing + "-"'));
});

test("NDKネイティブ: b13638 の拡張バッチ API と UTF-8 分割バッファ・固定 CMake オプション", () => {
  const cpp = readFileSync(nativeCppPath, "utf8");
  const cmake = readFileSync(nativeCmakePath, "utf8");
  for (const s of [
    "llama_batch_ext_init", "llama_batch_ext_add_token", "llama_batch_ext_set_pos",
    "llama_batch_ext_set_output_logits", "llama_process", "LLAMA_PROCESS_TYPE_DECODE",
    "llama_model_load_from_file", "llama_init_from_model", "llama_model_get_vocab",
    "llama_tokenize", "llama_token_to_piece", "llama_vocab_is_eog",
    "llama_sampler_chain_init", "llama_sampler_init_top_p", "llama_sampler_init_temp", "llama_sampler_init_dist",
    "utf8_complete_prefix_len", "onToken", "abort_callback",
  ]) assert.ok(cpp.includes(s), "cpp: " + s);
  for (const s of [
    "LLAMA_BUILD_TESTS      OFF", "LLAMA_BUILD_EXAMPLES   OFF", "LLAMA_BUILD_SERVER     OFF",
    "LLAMA_BUILD_TOOLS      OFF", "LLAMA_BUILD_COMMON     OFF", "BUILD_SHARED_LIBS      OFF",
    "GGML_NATIVE            OFF", "GGML_OPENMP            OFF", "GGML_LLAMAFILE         OFF",
    "add_subdirectory", "LLAMA_CPP_DIR", "max-page-size=16384",
  ]) assert.ok(cmake.includes(s), "cmake: " + s);
  const buildSh = readFileSync(buildShPath, "utf8");
  assert.ok(buildSh.includes("NATIVE_LIB"));
  assert.ok(buildSh.includes("lib/arm64-v8a/libqwenfree_llama.so"));
  assert.ok(buildSh.includes("zip -q -0"));
  assert.ok(buildSh.includes('zipalign" -f -P 16 4'));
});

test("NDK CI: workflow_dispatch・固定 b13638・arm64-v8a/API29/c++_static・Artifact と任意 Release", () => {
  const wf = readFileSync(workflowPath, "utf8");
  for (const s of [
    "workflow_dispatch", 'default: "b13638"', "cbe12fcefd4a7380bc3fafce8b91f6309e0f79f4",
    "ndk;27.2.12479018", "arm64-v8a", "android-29", "c++_static",
    "actions/upload-artifact@v4", "QwenFree-Local-ndk-apk", "apksigner", "zipalign", "libqwenfree_llama.so",
    "local-ndk-", "--latest=false", "ANDROID_KEYSTORE_BASE64", "ref: local-ndk",
  ]) assert.ok(wf.includes(s), "workflow: " + s);
  assert.ok(wf.includes("permissions:") && wf.includes("contents: write"));
});
