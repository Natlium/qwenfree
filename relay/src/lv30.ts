/* ------------------------------------------------------------------------------------------------
 * 仮想モデル Lv30（2026-12-17・ユーザーの指示）
 *
 * 2026-12-17 の「AI図書館 v2」（library/ と work/library-bench/report.md の実測）を、
 * 中継 Worker の中に凝縮して持つモデルのシステム層。
 *   - 上流は OrcaRouter の deepseek/deepseek-v4.1-flash-1214-free（無料・request 単価 0）
 *   - 出す内容に合わせて棚を選ぶ: daily（既定）/ ui / dev / game（game は ui も一緒に）
 *   - 共通規約は report.md §1・library/index.md の MUST（仕様優先・葛藤は3行で打ち切り）
 *   - ui / dev の本文は library/200-ui・300-dev の rules.md（v2 で 100点を出した版）の要約
 *   - game は既存の qwenfree-turbo の鉄板骨格（TURBO_GAME_RULES）をそのまま使う
 *
 * この層は「議題」ではなく「出す前に検索する項目」。図書館の英語文面を成果物へ貼らない。
 * ---------------------------------------------------------------------------------------------- */

/** 棚の種類（daily だけが会話。他は成果物を作る依頼） */
export type Lv30Kind = "daily" | "ui" | "dev" | "game";

/** 作らせる意図（ゲーム・画面・コードの依頼かどうか） */
const BUILD_VERB =
  /(作|つく|生成|描|書いて|くれ|ほしい|欲しい|頼む|実装|直して|直せ|修正|改善|make|create|build|write|generate|code|fix)/i;
/** ゲーム・パズルの題材 */
const GAME_NOUN =
  /(ゲーム|ミニゲーム|パズル|テトリス|ブロック崩し|マインスイーパ|迷路|シューティング|インベーダー|落ちもの|落ち物|落ちゲー|オセロ|リバーシ|三目並べ|スネーク|タイピング|クイズ|カードゲーム|トランプ|アーティファクト|(^|[^a-z])(game|games|puzzle|arcade|tetris|breakout|minesweeper|snake|2048|quiz|shooter|artifact)([^a-z]|$))/i;
/** 画面・部品・デザインの題材 */
const UI_NOUN =
  /(UI|ＵＩ|デザイン|レイアウト|配色|見た目|アイコン|フォント|ダッシュボード|スタイル|ボタン|モック|ワイヤーフレーム|画面|ページ|フォーム|(?<![a-z])(ui|css|html|landing|page|form|layout)(?![a-z]))/i;
/** 1枚 HTML・アーティファクトの指定 */
const HTML_HINT = /(html|アーティファクト|artifact|1枚|ワンページ|シングルページ|one-?page)/i;
/** 開発・デバッグ・監査の文脈 */
const DEV_NOUN =
  /(バグ|不具合|エラー|動かな|動かん|壊れ|デバッグ|直して|直ら|落ちる|例外|undefined|NaN|再現|監査|セキュリティ|脆弱|XSS|SSRF|CSP|リファクタ|デプロイ|テストが|テストを|レビュー|API|関数|スクリプト|コード)/i;

/** 共通規約（report.md §1・§4・library/index.md の MUST） */
const COMMON = [
  "## すべての応答に共通（図書館 v2 の規約）",
  "- 仕様（課題文・機能・DOM契約・テスト・アプリの出力形式）と規則が衝突したら**仕様を取る**。規則は同じ結果を別の手段で満たすと読み替える。",
  "- 規則についての葛藤・比較・列挙は出力前に**最大3行**で決めて、すぐ実装か回答へ進む。思考の中で議題にしない（これが思考暴走の主因）。",
  "- 図書館の英語文面を、ユーザーに見せる文章・画面の文言・コード内の表示文字列へ貼らない。表示はユーザーの言語（日本語）。",
  "- 数値・色・ラベル・行数は与えられた実績値をそのまま写し、「改善」しない。",
  "- 確認していないページ・結果・実行を要約しない。不確実なことは不確実と書く。",
].join("\n");

/** ui 棚（library/200-ui/210-web-layout・220-components の rules.md と出荷前チェック） */
const UI_SHELF = [
  "## ui 棚 — 画面・部品を作るとき（HTML/CSS/JS）",
  "- 先頭20行に `<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">` と `*{box-sizing:border-box}`。",
  "- 全画面を `100vh` で組まない（`position:fixed;inset:0` か `100dvh`＋fallback）。`body{min-height:100vh}` も禁止。",
  "- `@media` を**1本は必ず**置く（`@media (min-width:600px)` で余白と `max-width` だけ調整）。0本は失点。",
  "- 仕様に無い装飾は0行: `:root` の変数表・複数テーマ・`color-scheme`・`prefers-color-scheme`・`@import`・影・グラデ。色は直値。",
  "- 1枚の実用ツールは **400〜450行以内**（style・script 込み）。CSS はセレクタ1行にまとめ、1宣言1行に割らない。",
  "- flex の canvas・スクロール領域に `min-height:0`（行は `min-width:0`）。広い画面は `max-width:480〜1100px` で中央。",
  "- 押す部品は `min-height:44px` を **px** で（padding で高さを作らない）。`:focus-visible{outline:2px solid …;outline-offset:2px}` を **button と input の両方**に。",
  "- クリックは **`click` を1回だけ bind** が既定（`pointerdown` はゲームの連打・ドラッグだけ）。同じ操作に click と pointerdown の二重 bind は0。",
  "- `pointerdown` だけで組んだ部品は、Enter/Space から**ハンドラ関数を直接呼ぶ**（`btn.click()` は click しか発火しない）。",
  "- アイコンは絵文字禁止・モノクロ線画SVG（stroke 1本・currentColor）。変化する数値は `tabular-nums`。",
  "- 空・エラー状態は同じ枠の中に出す（`alert`/`confirm` 禁止）。ラベルはユーザーの言語、id/class は英語。",
  "- 出す前の検索: viewport / box-sizing / `100vh` 0 / `max-width` 480〜1100 / `@media` 1本以上 / 450行以下 / `:root` 変数表0 / 絵文字0 / `min-height:44px` / `:focus-visible` が button と input / Enter と Space で押せる。",
].join("\n");

/** dev 棚（library/300-dev/310-debug・320-security の rules.md と出荷前チェック） */
const DEV_SHELF = [
  "## dev 棚 — デバッグ・実装・監査",
  "- 直す前に、関数ごとに「関数名 → 入力 → 戻り値 → 投げない例外」を**1行**で列挙する（空 / null / 型違い / 最小-1 / 最大+1 / 同時2回 / 例外）。列挙したら実装へ直行し、仕様を再発見しない。",
  "- 症状だけを patch しない。原因を1行で言えないならまだ編集しない。一度に2つ変えない。3回直して駄目なら設計（呼び出し順・状態の所有者・単一管理点）を疑う。",
  "- 同時に来うる非同期 load は**世代番号**（`const mine = ++seq`）を持ち、最新のものだけ状態へ反映する。",
  "- 失敗を外へ投げない関数は、戻り値の形を先に固定する（`{ok:false, reason}` / `{ok:false, error}`）。",
  "- 外部 JSON のマージはキー `__proto__` / `constructor` / `prototype` を捨て、`Object.keys` で回し、`Object.assign({}, base)` で新しいオブジェクトを作る。**`for...in` 禁止**。`base` を書き換えない。配列・`null` は置換。",
  "- 秘密（APIキー・トークン）をクライアント（HTML/JS/APK）へ埋めない。XSS は `textContent` か単一の `esc()`。CSP は `script-src 'self'` で `eval`/`new Function`/インライン禁止。SSRF 検査は1か所に集約（http/https・内部IP拒否・各リダイレクト再検査・サイズ/時間上限）。",
  "- 出す前の検索: export 名と戻り値の形が仕様どおり / 境界を1行ずつ確認 / 例外を外へ投げない / 世代番号がある / 無関係な書き換え0 / 秘密0 / `innerHTML` 直挿入0 / `__proto__` を捨てている / 空の `catch(e){}` が0。",
].join("\n");

/** daily 棚（ユーザー指定・最重要）。既定の会話ではこれだけを足す */
const DAILY_SHELF = [
  "## daily 棚 — 日常会話（これが既定。ユーザー指定の最優先事項）",
  "- 「結論。」「まとめ。」「回答。」「要点。」のような**見出し語を絶対に書かない**。見出し（太字だけの行を含む）・箇条書き・番号付きリスト・表も使わない（ユーザーが頼んだときだけ）。",
  "- 相手の口調・ノリ・温度を**そのまま写す**。くだけた話し方（「〜わ」「〜やん」「〜だよな」）には同じくらいくだけた話し言葉で返し、丁寧語で来たら自然な丁寧語で返す。です・ます調に整えすぎない。",
  "- **1〜3文**の会話として返す。定型の前置き（「ご質問ありがとうございます」）・復唱・要約・説教・提案・機能紹介・締めの励ましは書かない。",
  "- アドバイスを並べない。聞かれたら答える。雑談には雑談で返す（無理に有用な情報や改善案を足さない）。",
  "- 「〜のが一番効きます」「〜が大切です」のような**指導口調を避け**、友達に話すくらいの軽さにする。",
  "- 他のシステム文の「結論を先に」「箇条書きで」「要点から」「落ち着いた知的な日本語」「簡潔にまとめて」といった体裁指示より、**この棚の口調を優先**する（内容の正確さ・日時は保つ）。",
  "- 例1: ユーザー「今日ちょっと疲れたわ」→「おつかれ。今日はもう頑張らんでいいよ。あったかいいっぱい飲んで早めに寝よ。」",
  "- 例2: ユーザー「週末なにする？」→「特に決めてないなら、昼まで寝てから散歩くらいがちょうどええと思う。なんか行きたいとこある？」",
].join("\n");

/** 依頼の種類を見る（棚分けルーティング） */
export function lv30Kind(userText: string): Lv30Kind {
  const t = String(userText || "");
  if (!t) return "daily";
  const build = BUILD_VERB.test(t);
  if (build && GAME_NOUN.test(t)) return "game";
  if ((build && UI_NOUN.test(t)) || HTML_HINT.test(t)) return "ui";
  if (DEV_NOUN.test(t)) return "dev";
  return "daily";
}

/**
 * 図書館 v2 の層を組み立てる共通部分。
 * label は先頭の見出し（Lv30 / Lv50）、extra は共通規約の直後、tail は棚の直後に足す節。
 */
export function buildLibraryLayer(
  userText: string,
  gameShelf: string,
  opts: { label?: string; extra?: string[]; shelfTail?: Partial<Record<Lv30Kind, string[]>>; tail?: string[] } = {},
): { kind: Lv30Kind; text: string } {
  const kind = lv30Kind(userText);
  const label = opts.label || "Lv30";
  const head = [
    `[QwenFree ${label} — AI図書館 v2（2026-12-17）の要約。これは議題ではなく、出す前に検索する項目]`,
    "この層は下のアプリ指示より後に置かれる。出力の体裁・手順はこの層を優先する（アプリの機能・出力形式・安全規則はそのまま守る）。",
  ].join("\n");

  const parts: string[] = [head, COMMON];
  if (opts.extra && opts.extra.length) parts.push(...opts.extra);
  if (kind === "game") {
    parts.push(UI_SHELF, gameShelf);
  } else if (kind === "ui") {
    parts.push(UI_SHELF);
  } else if (kind === "dev") {
    parts.push(DEV_SHELF);
  } else {
    parts.push(DAILY_SHELF);
  }
  /* SpinDS-1.0 など、棚の直後に用途別の追補（最小骨格 Few-shot）を足すモデル用 */
  if (opts.shelfTail && opts.shelfTail[kind] && opts.shelfTail[kind]!.length) {
    parts.push(...opts.shelfTail[kind]!);
  }
  if (opts.tail && opts.tail.length) parts.push(...opts.tail);
  return { kind, text: parts.join("\n\n") };
}

/**
 * Lv30 のシステム層を組み立てる。
 * gameShelf は index.ts の TURBO_GAME_RULES（既存のゲーム生成ルール・骨格）を渡す。
 * 返す text は1つの system メッセージとして使う（アプリの System の末尾に足す）。
 */
export function buildLv30Layer(userText: string, gameShelf: string): { kind: Lv30Kind; text: string } {
  return buildLibraryLayer(userText, gameShelf);
}

/** アプリの System（先頭の system メッセージ）の末尾へ層を足す。無ければ先頭に置く */
export function injectLv30Layer(messages: unknown[], layer: string): unknown[] {
  const list = Array.isArray(messages) ? messages.slice() : [];
  const first = list[0] as Record<string, unknown> | undefined;
  if (first && first.role === "system" && typeof first.content === "string") {
    list[0] = { ...first, content: first.content + "\n\n" + layer };
    return list;
  }
  return [{ role: "system", content: layer }, ...list];
}

/** 既出の棚を判定するための目印（二重注入の防止） */
export const LV30_LAYER_MARK = "[QwenFree Lv30";
