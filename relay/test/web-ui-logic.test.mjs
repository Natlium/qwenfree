// Web（web/public/app.js）側の v6.10 追加ロジックの単体テスト。
// ブラウザ用 IIFE の中にある純粋関数区間（QF-MEMO / QF-PERF）を抽出して Node で評価する。
// 実行: node --test test/web-ui-logic.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const appPath = fileURLToPath(new URL("../../web/public/app.js", import.meta.url));
const appSrc = readFileSync(appPath, "utf8");

function extractBlock(tag, names) {
  const start = appSrc.indexOf(`/* ${tag}-BEGIN`);
  const end = appSrc.indexOf(`/* ${tag}-END */`);
  assert.ok(start >= 0 && end > start, `${tag} の区間が見つかる`);
  const bodyStart = appSrc.indexOf("*/", start) + 2;
  const body = appSrc.slice(bodyStart, end);
  return new Function(body + `\nreturn { ${names.join(", ")} };`)();
}

const perf = extractBlock("QF-PERF", [
  "QF_PERF_CHARS_PER_TOKEN",
  "qfEstimateTokens",
  "qfCalcTokPerSec",
  "qfBuildPerfSnapshot",
  "qfFormatPerf",
]);
const memo = extractBlock("QF-MEMO", [
  "QF_MEMO_MAX_CHARS",
  "qfClampMemo",
  "qfPickDualMemo",
  "qfAcceptAutoMemo",
]);

/* ---------- 重要メモ（手動編集・固定）の純粋ロジック ---------- */

test("重要メモ: qfClampMemo は既定で 600 字に切り詰め、短い文はそのまま返す", () => {
  assert.equal(memo.QF_MEMO_MAX_CHARS, 600);
  assert.equal(memo.qfClampMemo("短いメモ"), "短いメモ");
  const long = "あ".repeat(900);
  assert.equal(memo.qfClampMemo(long).length, 600);
  assert.equal(memo.qfClampMemo(long), "あ".repeat(600));
  /* 保存値が壊れていても既定上限へフォールバックする */
  assert.equal(memo.qfClampMemo(long, "bad").length, 600);
  assert.equal(memo.qfClampMemo(long, -5).length, 600);
  assert.equal(memo.qfClampMemo(null), "");
});

test("重要メモ固定: qfPickDualMemo は固定中メモを自動抽出より優先し、解除で最新の自動抽出へ戻る", () => {
  const pin = { locked: true, text: "  - 制約: 固定した重要メモ\n- 事実: 色は変えない  ", at: 123 };
  const auto = "- 自動抽出: 最新ターンのメモ";
  /* 固定中は固定メモがそのまま dual_memo（trim 済み） */
  assert.equal(memo.qfPickDualMemo(pin, auto), "- 制約: 固定した重要メモ\n- 事実: 色は変えない");
  /* 固定していない（null / locked:false）なら最新ターンの自動抽出へ戻る */
  assert.equal(memo.qfPickDualMemo(null, auto), auto);
  assert.equal(memo.qfPickDualMemo({ locked: false, text: "旧メモ" }, auto), auto);
  /* 空の固定メモは使わない */
  assert.equal(memo.qfPickDualMemo({ locked: true, text: "   " }, auto), auto);
  /* どちらも無ければ空 */
  assert.equal(memo.qfPickDualMemo(null, ""), "");
  /* 固定メモも 600 字上限 */
  const longPin = { locked: true, text: "い".repeat(800) };
  assert.equal(memo.qfPickDualMemo(longPin, auto).length, 600);
  assert.equal(memo.qfPickDualMemo(longPin, auto).startsWith("い"), true);
});

test("重要メモ上書き防止: 固定中（locked）は自動抽出 <memo> を受け付けない", () => {
  assert.equal(memo.qfAcceptAutoMemo(true), false);
  assert.equal(memo.qfAcceptAutoMemo(false), true);
  assert.equal(memo.qfAcceptAutoMemo(undefined), true);
});

/* ---------- TTFT / tok/s の純粋ロジック ---------- */

test("tok/s 概算: 受信文字数ベース（1.8字=1トークン）と経過時間から計算し、30ms 未満は 30ms に丸めて暴走を防ぐ", () => {
  assert.equal(perf.QF_PERF_CHARS_PER_TOKEN, 1.8);
  assert.equal(perf.qfEstimateTokens(0), 0);
  assert.equal(perf.qfEstimateTokens(-10), 0);
  assert.equal(perf.qfEstimateTokens(180), 100);
  assert.equal(perf.qfCalcTokPerSec(100, 1000), 100);
  assert.equal(perf.qfCalcTokPerSec(0, 1000), 0);
  assert.equal(perf.qfCalcTokPerSec(100, 0), 0);
  /* 1 word が 0.1ms で届いても下限 30ms で計算する */
  assert.ok(Math.abs(perf.qfCalcTokPerSec(1, 0.1) - 1000 / 30) < 1e-9);
});

test("TTFT: 最初のトークン前は null・到着後にリクエスト開始からのmsを返す", () => {
  const pending = perf.qfBuildPerfSnapshot({ ttft_ms: null, chars: 0 });
  assert.equal(pending.ttft_ms, null);
  assert.equal(pending.tok_s, 0);
  assert.equal(pending.exact, false);
  assert.equal(perf.qfFormatPerf(pending), "");
  assert.equal(perf.qfFormatPerf(Object.assign({}, pending, { pending: true })), "TTFT …");

  const arrived = perf.qfBuildPerfSnapshot({ ttft_ms: 200, gen_ms: 1000, chars: 720, exact: false });
  assert.equal(arrived.ttft_ms, 200);
  assert.equal(arrived.exact, false);
  assert.equal(arrived.tokens, null);
  assert.equal(arrived.est_tokens, 400);
  assert.equal(arrived.tok_s, 400);
  assert.equal(perf.qfFormatPerf(arrived), "TTFT 0.2s · ~400 tok/s");
});

test("tok/s 確定値: usage.completion_tokens が届いたら ~ なしの確定値に差し替える", () => {
  const approx = perf.qfBuildPerfSnapshot({ ttft_ms: 180, gen_ms: 900, chars: 720, exact: false });
  assert.equal(perf.qfFormatPerf(approx).startsWith("TTFT 0.2s · ~"), true);

  const exact = perf.qfBuildPerfSnapshot({ ttft_ms: 180, gen_ms: 900, chars: 720, tokens: 350, exact: true });
  assert.equal(exact.exact, true);
  assert.equal(exact.tokens, 350);
  assert.equal(exact.tok_s, Math.round(350 / 0.9));
  assert.equal(perf.qfFormatPerf(exact), "TTFT 0.2s · 389 tok/s");
  assert.equal(perf.qfFormatPerf(exact).includes("~"), false);
});

test("表示形式: TTFT 0.2s · 404 tok/s の形に丸め、usage が無いプロバイダは概算のまま自然に表示する", () => {
  assert.equal(perf.qfFormatPerf({ ttft_ms: 76, tok_s: 404, exact: true }), "TTFT 0.1s · 404 tok/s");
  assert.equal(perf.qfFormatPerf({ ttft_ms: 1234, tok_s: 12, exact: false }), "TTFT 1.2s · ~12 tok/s");
  assert.equal(perf.qfFormatPerf({ ttft_ms: null, tok_s: 100, exact: false }), "~100 tok/s");
  assert.equal(perf.qfFormatPerf({ ttft_ms: 20, tok_s: 0, exact: false }), "TTFT 0.0s");
  assert.equal(perf.qfFormatPerf(null), "");
  /* usage が 0 や不正値なら確定値にしない */
  const bad = perf.qfBuildPerfSnapshot({ ttft_ms: 100, gen_ms: 500, chars: 90, tokens: 0, exact: true });
  assert.equal(bad.exact, false);
  assert.equal(bad.tokens, null);
});

/* ---------- app.js への組み込み確認（回帰防止） ---------- */

test("app.js 組み込み: 重要メモの編集・固定コントロールはモノクロ線画SVGで、textarea.value / textContent 描画を守る", () => {
  /* 記憶メモの手動編集・固定ボタン（SVG）がある */
  assert.match(appSrc, /class="memo-tool memo-edit"/);
  assert.match(appSrc, /class="memo-tool memo-lock"/);
  assert.match(appSrc, /class="think-memo-input" maxlength="600"/);
  assert.match(appSrc, /think-memo-count/);
  /* 保存先 localStorage キーと復元 */
  assert.match(appSrc, /qwenfree-v6-dualmemo-pin-v1/);
  assert.match(appSrc, /memoPin = qfLoadMemoPin\(\)/);
  /* 固定中は appendMemo が自動抽出を弾く */
  assert.match(appSrc, /if \(!qfAcceptAutoMemo\(memoLocked\)\)/);
  /* XSS 安全: textarea は value、表示は textContent */
  assert.match(appSrc, /memoInputEl\.value = memoRaw\.slice\(0, 600\)/);
  assert.match(appSrc, /memoTextEl\.textContent = memoRaw/);
  /* デュアル思考のリクエストには固定メモが dual_memo として乗る（latestDualMemo 経由） */
  assert.match(appSrc, /if \(memo\) body\.dual_memo = memo\.slice\(0, 600\)/);
  /* 計測は応答ヘッダ（think-perf）と比較カード（cmp-perf）、保存後の再表示にも対応 */
  assert.match(appSrc, /class="think-perf"/);
  assert.match(appSrc, /perf\.className = "cmp-perf"/);
  assert.match(appSrc, /rec\.perf = \{/);
  assert.match(appSrc, /d\.usage\.completion_tokens/);
});
