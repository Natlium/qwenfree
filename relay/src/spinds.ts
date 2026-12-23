/* ------------------------------------------------------------------------------------------------
 * 仮想モデル SpinDS-1.0（2026-12-18・ユーザーの指示「SpinDS-1.0 というモデルを作って欲しい」）
 *
 * Lv50 の図書館 v2（daily / ui / dev / game の棚）＋チャンク思考（あ行方式）を土台に、
 * SPIN 独自の強化を足したモデル。上流は Lv30・Lv50 と同じ OrcaRouter の無料 DeepSeek V4.1。
 *   1. 最小骨格 Few-shot（game / ui）: 初期化順・スマホはみ出し・rAF暴走・入力二重発火を
 *      最初から防ぐ15行程度の検証済み骨格を棚に組み込む（長文化しないよう引き算で厳選）。
 *   2. チャンク思考＋4項目自己点検: コード出力前に [CHECK] init-order / viewport-fit /
 *      input-once / no-leak を思考の中だけで1回照合する。
 *   3. 用途別ハイパーパラメータ: daily は reasoning_effort none（思考なし・自然口調・見出し禁止）、
 *      ui / game / dev は medium（高品質・高密度）— 中継 index.ts の handleSpinDSChat で切り替える。
 *   4. 本文へのチャンク記号・メタラベル漏洩ゼロを厳守。
 *
 * 計測の根拠: work/spinds-bench/（Lv50 vs SpinDS-1.0 比較実測）。
 * ---------------------------------------------------------------------------------------------- */

import { buildLibraryLayer, type Lv30Kind } from "./lv30";
import { CHUNK_THINKING_RULES } from "./lv50";

/** モデル ID（フロント・中継でこの文字列を使う。旧 SpinDS-1.0 → highB-v1 に改名） */
export const SPINDS_MODEL = "highB-v1";

/** 二重注入の目印 */
export const SPINDS_LAYER_MARK = "[QwenFree highB-v1";

/**
 * ui 棚の最小骨格 Few-shot（15行・コピーして使う）。
 * 初期化順（init-order）・スマホはみ出し（viewport-fit）・入力二重発火（input-once）を
 * コードの形で最初から防ぐ。
 */
export const SPINDS_UI_SKELETON = [
  "### ui 最小骨格 Few-shot（15行・写して差分だけ埋める）",
  "```html",
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  "<style>*{box-sizing:border-box}body{margin:0;background:#0b0b0b;color:#e6e6e6;font:15px/1.5 system-ui,sans-serif}",
  "#app{max-width:720px;margin:0 auto;padding:16px;display:flex;flex-direction:column;gap:12px;min-width:0}",
  "@media (min-width:600px){#app{padding:24px;gap:16px}}",
  "button{min-height:44px;padding:0 12px;border:1px solid #2c2c2c;border-radius:2px;background:#161616;color:inherit;font:inherit;cursor:pointer}",
  "button:focus-visible,input:focus-visible{outline:2px solid #4fb3c9;outline-offset:2px}",
  "input{min-height:44px;padding:0 12px;border:1px solid #2c2c2c;border-radius:2px;font:inherit;min-width:0}",
  '.row{display:flex;gap:8px;min-width:0}.row>*{min-width:0}</style>',
  '<div id="app"><div class="row"><input id="q"><button id="go" type="button">追加</button></div><div id="list"></div></div>',
  "<script>",
  "function init(){var q=document.getElementById('q'),btn=document.getElementById('go'),list=document.getElementById('list'),items=[];",
  "function render(){list.textContent=items.join(' / ')} function add(){var t=q.value.trim();if(!t)return;items.push(t);q.value='';render()}",
  "btn.addEventListener('click',add);q.addEventListener('keydown',function(e){if(e.key==='Enter'){e.preventDefault();add()}});render()}",
  "if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init,{once:true});else init();</script>",
  "```",
].join("\n");

/**
 * game 棚の最小骨格 Few-shot（15行・コピーして使う）。
 * init-order / viewport-fit / input-once / rAF暴走なし を構造で防ぐ。
 */
export const SPINDS_GAME_SKELETON = [
  "### game 最小骨格 Few-shot（15行・写して update/draw/act の中身だけ埋める）",
  "```html",
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  "<style>*{box-sizing:border-box}html,body{margin:0;height:100%;background:#0b0b0b;color:#e6e6e6;font:15px/1.5 system-ui,sans-serif;overflow:hidden}",
  "#wrap{width:100%;max-width:480px;height:100%;margin:0 auto;padding:8px;display:flex;flex-direction:column;gap:8px}",
  "#hud{display:flex;gap:12px;font-variant-numeric:tabular-nums}canvas{flex:1 1 auto;min-height:0;width:100%;display:block;touch-action:none}",
  "button{min-height:44px;padding:0 12px;border:1px solid #2c2c2c;border-radius:2px;background:#161616;color:inherit;font:inherit}",
  "button:focus-visible{outline:2px solid #4fb3c9;outline-offset:2px}@media (min-width:600px){#wrap{padding:16px}}</style>",
  '<div id="wrap"><div id="hud">スコア <span id="score" data-testid="score">0</span> <span id="state" data-testid="state" data-state="ready">準備</span></div>',
  '<canvas id="cv" data-testid="board"></canvas><button id="go" data-testid="start" type="button">スタート</button></div>',
  "<script>",
  "var cv=document.getElementById('cv'),ctx=cv.getContext('2d'),W=0,H=0,dpr=1,raf=0,state='ready',lastT=0;",
  "function fit(){var r=cv.getBoundingClientRect();W=Math.max(1,Math.round(r.width));H=Math.max(1,Math.round(r.height));dpr=Math.min(window.devicePixelRatio||1,3);cv.width=Math.round(W*dpr);cv.height=Math.round(H*dpr);ctx.setTransform(dpr,0,0,dpr,0,0);draw()}",
  "function start(){if(state==='playing')return;state='playing';document.getElementById('state').dataset.state='playing';document.getElementById('go').hidden=true;lastT=performance.now();if(!raf)raf=requestAnimationFrame(loop)}",
  "function loop(t){raf=0;if(state!=='playing')return;var dt=Math.min(0.05,Math.max(0,(t-lastT)/1000)||1/60);lastT=t;update(dt);draw();if(state==='playing')raf=requestAnimationFrame(loop)}",
  "document.getElementById('go').addEventListener('click',start);window.addEventListener('keydown',function(e){if(e.ctrlKey||e.metaKey||e.altKey||e.repeat)return;if(e.key===' ')e.preventDefault();act(e.key)});window.addEventListener('resize',fit);fit();</script>",
  "```",
  "### game 骨格の必須ルール（初期描画とゲームオーバー）",
  "- state==='ready' の初期描画（fit→draw）はタイトルと操作案内だけを描く。**開始前・一時停止中に「ゲームオーバー」「Enterで再開」を描かず、ゲームオーバー判定もしない。**",
  "- 落下・衝突・ゲームオーバー判定とゲームオーバーの表示は state==='playing' の間だけ（update() の中だけ）。state='over' にするのは playing 中に実際に衝突・積み上がったときだけ。",
  "- start() は盤面・落下中のピース・スコア・行数を初期化してから state='playing' にする（前回の over や空の盤面を引き継がない）。",
  "- state==='over' でも Enter と画面のスタート/リスタートボタンは同じ start() を呼ぶ。",
].join("\n");

/** チャンク思考の末尾に足す4項目自己点検（思考の中だけで1行、出力には書かない） */
export const SPINDS_CHECK_RULES = [
  "## 出力前の4項目点検（思考の中だけ・1行だけ・最終出力に絶対に書かない）",
  "- コードの直前に思考（reasoning）の最後で1回だけ: [CHECK] init-order / viewport-fit / input-once / no-leak → OK/NG だけ（説明・再確認・コードの下書きは書かない。NG だけ直す）。",
  "- **項目ごとに `Now check \"...\" okay.` のような自己問答・確認文を繰り返さない。全チェックは1回だけ1行で済ませ、同じ確認文を二度繰り返さない**（確認文の反復はトークンを使い切り本文が空になる原因なので厳禁）。",
  "- **[CHECK] 行は思考欄にだけ書く。本文（content・ユーザーに見える出力）には [CHECK] を1文字も書かない。** 本文の1文字目は必ずコードフェンス（```html / ```artifact:html など）で始め、前置き文（「以下に〜を実装しました。」「こちらです。」など）・見出し・説明・[CHECK] 行を本文の頭に書かない。",
].join("\n");

/** 最後尾の再確認（思考の短縮を正のテンプレートで固定する。v4: 禁止例の英文を消し、書式を正の形だけにする） */
export const SPINDS_FINAL_REMINDER = [
  "## 最重要（最後に再確認）",
  "- 思考は1行1ラベル。行頭は `[` のみ。書いてよいのは `[ラベル] OK` と `[ラベル] NG→修正`（1〜3語）だけ。英文・和文・コードは思考に1文字も書かない。15 行を超える前に出力へ進む。",
  "- [CHECK] は思考欄の最後の1行だけ。照合したらそのまま出力へ進む。本文はコードフェンス（```html 等）から始め、[CHECK] 行・前置き文・見出し・説明を本文に書かない。",
  "- 思考を使わない設定（reasoning 欄が無い／空の）ときは、`[ラベル]` も `[CHECK]` も一切出力せず、本文の1文字目からコードフェンス（```html 等）を始める。",
  "- 確認文（`Now check \"...\" okay.` 等）を項目ごとに繰り返さない。全チェックは1回だけ1行で済ませ、同じ確認文を二度繰り返さない。",
  "- JS で使う id / data-testid は HTML に実在する名前だけにする（getElementById は null になり得る。未確認のまま OK にしない）。",
  "- 最終出力はコードとフェンスのみ。前置き文・見出し（`##`・`**ファイル名**`）・日本語コメント・JSDoc・解説を書かない。ゲーム棚の「Outside the block at most two sentences」よりこのルールを優先し、コードブロックの前後の文は0文にする。",
  "- 最終出力（本文・HTML・コード・コメント）に [短縮ラベル]・[CHECK]・骨格メモを一切書かない。",
  "- ゲームでは state==='ready' の初期描画に「ゲームオーバー」を出さない（初期表示はタイトルと操作案内だけ）。落下・衝突・ゲームオーバー判定は state==='playing' の間だけ行う。",
].join("\n");

/** デュアル思考（2枠: 思考メイン ＋ 重要メモ枠、2026-12-19 の本人構想）の層の目印 */
export const DUAL_THINKING_LAYER_MARK = "[QwenFree Dual Thinking";

/** 重要メモ枠の 4 カテゴリ（不変の制約・確定した事実・却下案と理由・最終チェック項目） */
export const DUAL_MEMO_CATEGORIES = [
  "不変の制約（守り続ける条件・禁止事項）",
  "確定した事実（採用した方針・決めた値）",
  "却下した案と理由",
  "最終チェック項目",
] as const;

/**
 * デュアル思考が有効なときだけ足すレイヤー（2枠のみ: 思考メイン ＋ 重要メモ。3枠は使わない）。
 * 思考欄（reasoning）の中で、重要メモだけを `<memo>...</memo>` に短く箇条書きでまとめさせる。
 * 本文（content）には `<memo>` タグも重要メモも絶対に出さない。
 */
export function buildDualThinkingLayer(): string {
  return [
    DUAL_THINKING_LAYER_MARK + " — 2枠: 思考メイン ＋ 重要メモ]",
    "## デュアル思考（2枠）",
    "- 思考欄（reasoning）の中だけに、`<memo>` と `</memo>` で囲んだ**重要メモ**を短い箇条書き（1〜5行、各1行・30字以内）で書く。",
    "- 重要メモに書いてよいのは次の4カテゴリだけ:" +
      DUAL_MEMO_CATEGORIES.map((c, i) => "（" + ["①", "②", "③", "④"][i] + "）" + c).join(" ") + "。",
    "- 思考メインには従来どおり考え・確認・[CHECK] を書く（1行1ラベル・[CHECK] は最後の1行）。重要メモは思考メインと分けて `<memo>...</memo>` にまとめる。",
    "- **`<memo>` / `</memo>` タグと重要メモの内容は、本文（content・ユーザーに見える出力）に絶対に書かない。** 本文は従来どおりコードフェンス／回答だけ。",
    "- 入力に `[重要メモ（前ターン確定）]` のブロックがあれば、前ターンまでの確定事項として引き継ぎ、矛盾しないように使う。",
    "- デュアル思考の指定が無い・オフのときは `<memo>` タグも重要メモも一切書かない。",
    "- 思考を使わない設定（reasoning 欄が無い／空）のときは、`<memo>`・`[memo]`・重要メモ・点検ラベル・`[CHECK]` のいずれも出力せず、本文の1文字目からコードフェンス（```html 等）を始める。",
  ].join("\n");
}

/**
 * SpinDS-1.0 のシステム層を組み立てる。
 * Lv50 と同じ図書館 v2 ＋ チャンク思考に、ui / game の最小骨格 Few-shot と
 * 4項目自己点検を足す。daily / dev には骨格を足さない（短く保つ）。
 */
export function buildSpinDSLayer(userText: string, gameShelf: string): { kind: Lv30Kind; text: string } {
  return buildLibraryLayer(userText, gameShelf, {
    label: SPINDS_MODEL,
    shelfTail: {
      ui: [SPINDS_UI_SKELETON],
      game: [SPINDS_GAME_SKELETON],
    },
    tail: [SPINDS_CHECK_RULES, CHUNK_THINKING_RULES, SPINDS_FINAL_REMINDER],
  });
}
