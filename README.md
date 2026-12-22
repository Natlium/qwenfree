# QwenFree（v6.10）

ローカルLLM / OpenAI互換APIで動く、黒基調のチャットアプリ。
**v6.0 から、Web 版は Cloudflare Workers（静的アセット＋セキュリティヘッダー）＋中継 Worker の
2 本立て**になり、ソースは `web/` と `relay/` に分かれています。
Android 版は **v6.0 から Web 版（`https://room-chat.natlium0000.workers.dev/`）を WebView で開く構成**
になりました（同じ画面・同じ機能）。

- Web 版（v6.10）: <https://room-chat.natlium0000.workers.dev>
- 中継 Worker: <https://qwenfree-relay.natlium0000.workers.dev>

## ディレクトリ構成

| パス | 中身 | デプロイ |
| --- | --- | --- |
| `web/` | **最新 v6.10 の Web アプリ本体**（`public/` の HTML/CSS/JS ＋ `src/index.ts` ＋ `wrangler.jsonc`。最小4本のスキルは `public/skills.js`） | Worker `room-chat` |
| `relay/` | **最新の中継 Worker**（OpenAI 互換の上流（TokenHarbor＋Groq＋Gemini）へのプロキシ＋`/search`＋**`/read-url`**＋部屋API＋`/feedback`＋`/pair/*`。`src/index.ts` / `room.ts` / `search.ts` / **`readurl.ts`** / `weather.ts` / `news.ts` / `feedback.ts` / `pair.ts` / `rate.ts`） | Worker `qwenfree-relay` |
| `android/` | Android WebView アプリ（v6.10 / aapt2 + javac + d8 + apksigner でローカルビルド） | ローカルビルド（`.github/workflows/android-apk.yml` 同梱） |
| `index.html` | v6.10 の単一HTML（`web/public` を 1 枚にまとめたもの。Android の予備アセット。生成は `tools/build-single.mjs`） | — |

各ディレクトリの詳細は [`web/README.md`](web/README.md) と [`relay/README.md`](relay/README.md)。

### `index.html` の扱い（重要）

- **Android 版 v6.9 は `https://room-chat.natlium0000.workers.dev/` を直接開きます**
  （`MainActivity` の `HOME_URL`）。Web 版と同じ v6.9 の画面（proto-type・スキル・`/web-check`・カテゴリ別メモリ・最適なパフォーマンス・端末ペアリング・招待URL・フィードバックなど）が
  そのまま入り、更新は Worker のデプロイだけで反映されます。
- `android/build.sh` はリポジトリ直下の `index.html` があれば `assets/index.html` に同梱しますが、
  **任意**です（無くてもビルドは通り、`assets/` が空でもエラーになりません）。
  直下の `index.html` は **v6.9 の単一HTML**（`web/public` の HTML/CSS/JS と `skills.js`,
  `artifact-sandbox.html` を 1 枚にまとめたもの）で、オフライン時の予備として同梱されます。
- WebView 側は `file://` を使わないので、`setAllowFileAccess(false)` /
  `setAllowUniversalAccessFromFileURLs(false)` にしてあります。v6.5 では **`isInAppUrl()` は https のみ**
  （`http` は拒否）を通し、外部 URL は `http` / `https` / `mailto` の 3 スキームだけを外部ブラウザで開きます。
- 読み上げ・生成中の継続・完了通知は WebView の `AndroidBridge`
  （`setGenerating` / `notifyDone` / `getVoices` / `setVoice` / `speak` / `stopSpeak` /
  `startVoiceInput`）経由で行います（`web/public/app.js` 側で連携）。
- 旧 `relay-worker.js`（v5.5 の単一ファイル中継。`Access-Control-Allow-Origin: *`）は v6.5 で削除しました。
  中継は `relay/` だけです。

## v6.10 のポイント（2026-12-17）— マルチAI比較（2〜3モデルを並列送信して見比べる）

- コンポーザーに「比較」トグル（モノクロの線画 SVG＝天秤）を追加。オンにすると比較対象の
  **2〜3モデル**を選ぶパネルが開く。初期値は **`Lv30` と `qwenfree-turbo`**（どちらも標準接続で生きている別経路）
  なので、何も設定しなくてもそのまま送信できる。
- 送信すると選んだモデルへ**並列**にリクエストを送り、**モデルごとの比較カード**にストリーム表示する。
  カードにはモデル名・所要時間（・文字数）・思考（開閉可）・エラー時の案内と「再試行」を出す。
  PC 幅では横並び、スマホ幅（〜390px）では `minmax(240px, 1fr)` で縦積みになり、はみ出さない。
- 各カードの**アーティファクト（HTML/SVG）はその場でプレビュー**でき、全画面・コピー・保存も動く。
- **「採用」**を押すと、その回答だけが通常の回答として**会話履歴に確定**する（他のカードは片付く）。
  次のターンは採用した回答の続きになり、`[[memory: …]]` も採用した1本からだけ拾う。
- 比較は1対1の会話用（部屋ではトグルを隠し、従来どおり選択中の1モデルで答える）。
- **Gemini（Google AI Studio）の無料モデルを標準に追加**（同日）。中継が `gemini/` 接頭辞で Google へ振り分け、
  モデル一覧（設定・コンポーザー）と比較パネルに **`gemini-4-hydrogen` / `gemini-3-flash-preview` /
  `gemini-3.5-flash-lite` / `gemini-3.1-flash-lite`** の4件が「（Gemini）」付きで並ぶ。
  既存の `Lv30`・`qwenfree-turbo`・`:free`・`groq/` はそのまま。
- `APP_VERSION = "6.10"`、Android `versionCode 60` / `versionName "6.10"`（署名鍵は `CN=QwenFree Local` のまま）。

### v6.10 追加（同日）— 429 / 402 の自動一時停止と、生きているモデルへの自動逃がし

- **中継（`relay/src/index.ts`）**: 上流が 429 / 402 を返したら `Retry-After`（またはエラー文の「try again in 5.5s」など）から
  回復までの秒数を出し、**プロバイダ＋上流モデル単位**でメモリに覚える（下限 5 秒・上限 24 時間・期限は延びる方向にだけ更新）。
- **自動逃がし**: `qwenfree-turbo` / `auto` / `Lv50+α` / `Lv50` / `Lv30` / 通常モデルのどれでも、主モデルが停止中・または上流が 429 / 402 / 5xx を
  返した時点で、生きている実用モデルへ自動で切り替えて回答する。
  優先順は **Groq `gpt-oss-120b` → Gemini `gemini-3.5-flash-lite` / `gemini-4-hydrogen` / `gemini-3-flash-preview` /
  `gemini-3.1-flash-lite` → TokenHarbor `deepseek-v4.1-flash:free` → OrcaRouter**（最大 3 候補・画像つきは Groq を除外）。
  Lv30 は図書館 v2 の層、turbo は骨格ルールを付けたまま逃がす。
- **レスポンス**: 逃がした先は `X-QwenFree-Fallback-Model` / `X-QwenFree-Fallback-From`、停止したモデルは
  `X-QwenFree-Paused: <ID>|<429\|402>|<残り秒>`。`GET /v1/models` の各モデルにも `cooldown_until`（ISO）/ `cooldown_reason` /
  `cooldown_seconds_left` / `cooldown_status` が付く（CORS の `Access-Control-Expose-Headers` で公開）。
- **Web（`web/public/app.js` / `style.css`）**: 429 / 402 の期限を端末の `localStorage`（`qwenfree-v6-cooldown-v1`）にも保存し、
  エッジ再起動やリロードに左右されず即判定する。モデル一覧・比較パネル・設定のセレクトに
  **「・一時停止中（回復目安 約52分後 / 12/18 09:00）」** を出し、コンポーザーのモデルタイルにも「（一時停止中）」を添える。
  自動選択と起動挨拶は停止中モデルを避けて生きているモデルを使い、逃がしで別モデルが答えたときは
  回答の下に **「〇〇 が制限中のため △△ で回答しました」** の小さな注記を出す。
  中継自身の回数制限（`X-QwenFree-Limit: relay`）はモデルの停止と区別して覚えない。

### v6.10 追加（2026-12-18）— 仮想モデル `Lv50`（図書館 v2 ＋ チャンク思考）

- 2026-12-17 に計測した**チャンク思考（あ行方式）**を `Lv30` の図書館 v2 基盤に重ねた上位モデル `Lv50` を追加。
  上流は `Lv30` と同じ OrcaRouter の `deepseek/deepseek-v4.1-flash-1214-free`（無料）。
  標準（Default API）の一覧・入力欄のモデル選択の**先頭**に並び、マルチ比較パネルからも選べる（`proto-type` 版は出さない）。
- **チャンク思考**（`relay/src/lv50.ts`）: 実装・回答前の確認は思考の中だけで短縮ラベル（`[API-SIG] OK` など）を並べて行い、
  文に拡張しない。**短縮ラベル・メタラベル・チェックリストは最終出力（本文・コード・HTML・コメント）に一切出さない。**
- `daily` の口調追従・「結論。」などの見出し語／笘書き禁止と、`ui` / `dev` / `game` の棚は `Lv30` のまま維持
  （`Lv30` もそのまま残している）。
- 429 / 402 の自動一時停止と自動逃がしは `Lv50` でもそのまま動く（OrcaRouter のクールダウンは `Lv30` と共有）。
  応答ヘッダーは `X-QwenFree-Lv50` / `X-QwenFree-Lv50-Shelf`。

### v6.10 追加（2026-12-18）— 仮想モデル `Lv50+α`（思考内コードの複写・連結）

- `Lv50` をそのまま残したうえで、上位モデル **`Lv50+α`**（ID `lv50-alpha`、表示名 `Lv50+α`）を追加した。
  基盤は `Lv50` と同じ「AI図書館 v2 ＋ チャンク思考」で、上流も同じ OrcaRouter の
  `deepseek/deepseek-v4.1-flash-1214-free`（無料。クールダウンは `Lv30` / `Lv50` と共有）。
- **思考内コードの複写・連結**（`relay/src/lv50alpha.ts`）: 思考（reasoning）の中で書いたコードや
  HTML / JS / CSS のブロックを `[[S1]]...[[/S1]]`、`[[S2]]...[[/S2]]` のように番号付きタグで保存し、
  本文（content）では同じコードを書き直さず `[[1]]`、`[[2]]` のように参照タグを置くだけで、中継が
  思考のスニペットへ即時展開する。`[[1]][[2]][[3]]` のように並べれば連結され、同じ番号の再利用もできる。
  HTML の色コード `#fff` や Markdown の見出し `#` と衝突しない専用タグ。日常会話などコード不要なときは
  タグを使わず普通に短く返す。
- **ストリーム変換**（`relay/src/index.ts` の `relayLv50Alpha`）: SSE の `reasoning_content` / `reasoning` から
  `[[S(\d+)]]...[[/S\1]]` を抽出して保持し、`content` の `[[(\d+)]]` を対応スニペットへ置換して流す。
  ネットワークのチャンク境界・SSE 行境界・タグの途中（`[[` / `[[S1` / `[[1]` など）で切れても判定できるよう
  バッファリングし、未知番号・未閉じタグはそのまま流す安全フォールバックを備える。非ストリーム JSON も同様に展開する。
  スニペット状態は choice ごとに分離し、キーは明示 `index` が非負整数（`Number.isInteger(raw) && raw >= 0`）なら `i:<index>`、
  無ければ（負数・小数・非数値も含む）配列添字で `pos:<添字>`（明示 index と代替添字が絶対に衝突しない）。
  `choiceIndexFromKey` も `i:` キーの非負整数だけを数値 `index` として扱う。保持する choice 状態は `MAX_CHOICE_STATES`（8 個）までで、
  超えた新規 choice は状態を作らずスニペット保存・展開もせずそのまま素通しする（ストリームは止めない）。
  flush も choice ごと（`i:` キーは数値 `index` を付け、`pos:` キーは `index` を付けない）。
  展開は 1 choice 状態あたり `MAX_EXPANSIONS`（256 回）・`MAX_EXPANDED_CHARS`（500,000 文字）まで、
  さらに応答全体（全 choice 合計）でも `MAX_TOTAL_EXPANSIONS`（512 回）・`MAX_TOTAL_EXPANDED_CHARS`（1,000,000 文字）までで、
  上限を超えた参照タグは展開せずタグのまま流す（ストリームは止めない）。
  展開は文字列置換のみで、既存の `esc()`・`sandbox="allow-scripts"`（`allow-same-origin` なし）・厳格 CSP は変更していない。
  応答ヘッダーは `X-QwenFree-Lv50Alpha` / `X-QwenFree-Lv50Alpha-Shelf`。
- **フロント**（`web/public/app.js`）: 標準（Default API）の一覧・コンポーザーのモデルパネル・比較パネルに
  **`Lv50+α` を先頭（`Lv50` の上）、次に `Lv50`、`Lv30`…** の順で並べる（ID は `lv50-alpha`、`proto-type` 版は出さない）。
  429 / 402 の一時停止表示・自動逃がしの注記・自動選択の回避は `Lv50` と共通。
- **テスト**: `relay/test/lv50alpha.test.mjs`（チャンク境界・複数連結 `[[1]][[2]][[3]]`・未知番号フォールバック・
  未閉じタグ・choice ごとの状態分離・`i:`/`pos:` キー分離・非負整数 index の入力検証・choice 状態数上限・展開回数/総文字数の上限ガード
  （choice 単位・全 choice 合計）・非ストリーム JSON など 42 件）と
  `relay/test/relay-integration.test.mjs`（Worker の fetch を通した層注入・展開・429 自動逃がしなど 5 件）。
  実行は `cd relay && node --test test/`（要 Node と esbuild）。計 47 件。

### v6.10 追加（2026-12-19）— 仮想モデル `highB-v1`（Gemini Helium ベース・追試合格）

- `highB-v1`（旧 `SpinDS-1.0` を改名）のベースモデルを Gemini Helium（`gemini-helium`）へ切り替え、
  `relay/src/spinds.ts` の `buildSpinDSLayer`（図書館 v2 ＋ チャンク思考 ＋ ui / game 最小骨格 Few-shot ＋
  4 項目点検）を適用した仮想モデルを一覧の先頭に追加した。上流は Gemini（`GEMINI_API_KEY` を使用）。
- 比較追試 `work/spinds-bench/runs/report.md` の `highb-round1`（Lv50 round1 基準・9/9 完走・事前登録合格）:
  dev 1,943 tok（−56.9%・21/21 合格）/ ui 3,581 tok（−62.4%・100点）/ game 4,910 tok（+1.5%・同等・100点）、
  全 9 回漏れ 0。計測は Gemini ネイティブ API の `usageMetadata`（`candidatesTokenCount` + `thoughtsTokenCount`）で行い、
  本番は同じ `thinkingLevel low` 相当（`reasoning_effort: "low"`）・`max_tokens` 32,768（コード）/ 4,096（日常会話）。
- 応答ヘッダーは `X-QwenFree-HighB`（`gemini:gemini-helium`）/ `X-QwenFree-HighB-Shelf`。
  Gemini の 429 / 402 / 5xx は層を付けたまま従来の自動逃がし（`runFailover`）で生きているモデルへ逃がす。
  Gemini は `seed` を受け付けない（400）ため `prepareGeminiPayload` で除去する。
- フロントは QwenFree グループの先頭に `highB-v1` を表示（`proto-type` 版は出さない）。
  テストは `relay/test/highb.test.mjs` 3 件を追加し、`cd relay && npm test` は 56/56 PASS。
- 2026-12-19 修正（テトリス初期描画・CHECK 漏れ）: `relay/src/spinds.ts` の `SPINDS_GAME_SKELETON` /
  `SPINDS_CHECK_RULES` / `SPINDS_FINAL_REMINDER` を最小修正し、「`[CHECK]` は思考欄の最後の1行だけ・本文は1文字目から
  コードフェンス（前置き文0文、ゲーム棚の『Outside the block at most two sentences』より優先）」と
  「`state==='ready'` の初期描画はタイトルと操作案内だけ・落下/衝突/ゲームオーバー判定は `state==='playing'` の間だけ・
  `start()` で初期化」を明記。本文に漏れた `[CHECK]` 行は中継の軽い保険（`HighBCheckLeakFilter` /
  `HighBCheckSseSanitizer` / `sanitizeHighBJsonText`、SSE・非ストリーム JSON 両対応、reasoning は不変）で除去する。
  `relay/test/highb.test.mjs` に 3 件追加し、`cd relay && npm test` は 59/59 PASS。
- 2026-12-19 修正（思考 `reasoning_content` 表示）: `highB-v1` の上流を Gemini ネイティブ API
  （`https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:streamGenerateContent?alt=sse` /
  `:generateContent`）へ切り替え、`x-goog-api-key` で認証して `thinkingConfig: { includeThoughts: true, thinkingLevel }` を渡す。
  `thinkingLevel` はクライアントの `reasoning_effort`（`low` / `medium` / `high`、未指定・不明は `low`）を反映し、
  UI の「思考：低／中／高」が効く（`web/public/app.js` も `highB-v1` へ `reasoning_effort` を送る）。
  応答は OpenAI 互換へ変換し、`part.thought === true` のテキストを `delta.reasoning_content`（非ストリームは
  `message.reasoning_content`）、通常テキストを `delta.content` / `message.content` に分け、最後に `finish_reason` と
  `data: [DONE]` を返す。429 / 402 / 5xx は上流の Response をそのまま返して従来どおり `markCooldown`・`runFailover` で
  自動逃がし、`relayHighBCleaned` の `[CHECK]` 保険（本文のみ・reasoning 不変）もそのまま通す。
  `relay/test/highb.test.mjs` にネイティブ SSE / JSON 変換・`thinkingLevel` 反映・分割チャンク・単体変換のテストを追加し、
  `cd relay && npm test` は 63/63 PASS。単一 HTML（`index.html` / `downloads/QwenFree-v6.10.html`）も再ビルド。
- 2026-12-20 修正（思考無限ループ抑止＋本文空リトライ）: Groq 逃がし中の `gpt-oss-120b` が思考で
  `Now check "空・エラー状態は同じ枠の中に出す" okay.` のような確認文を延々繰り返し、思考だけでトークンを使い切って
  本文が空になる事象への対策。
  - プロンプト: `relay/src/spinds.ts` の `SPINDS_CHECK_RULES` / `SPINDS_FINAL_REMINDER` に
    「項目ごとに `Now check "..." okay.` のような自己問答を繰り返さない。全チェックは1回だけ1行で済ませ、
    同じ確認文を二度繰り返さない」を明記。
  - 中継保険（`relay/src/index.ts`）: `detectReasoningLoop`（24 文字以上の同一単位が連続 4 回以上でループ判定・
    短い文の倍数や同じ記号の並びは誤検知しない）と `HighBSseGuard` を追加。思考ループを検知したら上流ストリームを
    安全に打ち切り、本文がまだ 1 文字も出ていない場合は同じ逃がし先のまま `reasoning_effort: "low"` で 1 回だけ
    自動リトライして同じ SSE ストリームの続きとして本文を流し、`[DONE]` を 1 回だけ返す。ループが無くても本文が空のまま
    終了した場合（`length` 打ち切り等）も SSE / 非ストリーム JSON の両方で同じく `low` に 1 回だけリトライする。
    通常の正常応答は行単位で即時透過し、エラー応答（`!upstream.ok`）はそのまま返す。
  - テスト: `relay/test/highb.test.mjs` にループ抑止（Groq 逃がし SSE）・本文空リカバリー（SSE / 非ストリーム JSON）・
    `detectReasoningLoop` 単体の 4 件を追加し、`cd relay && npm test` は 67/67 PASS。
- 2026-12-22 追加（デュアル思考: 2枠 UI ＋ 中継再注入）:
  - **2枠のみ**（思考メイン ＋ 重要メモ枠。3枠は使わない）。重要メモは ① 不変の制約 ② 確定した事実
    ③ 却下案と理由 ④ 最終チェック項目 の 4 カテゴリに限定し、思考欄の中だけに `<memo>...</memo>` で短く書かせる
    （`relay/src/spinds.ts` の `buildDualThinkingLayer()`。`highB-v1` で `dual_thinking` が有効なときだけ注入）。
  - 中継（`relay/src/index.ts`）: 
    - リクエストの `dual_thinking`（未指定の `highB-v1` は ON、`false` で従来の1枠）で切替。応答ヘッダーに
      `X-QwenFree-Dual-Thinking: 1`（CORS の `Access-Control-Expose-Headers` にも追加）。
    - `DualThinkingSplitter` が `reasoning_content` / `reasoning` のストリームをリアルタイム分離し、通常思考は
      そのまま、重要メモは `delta.reasoning_memo`（非ストリームは `message.reasoning_memo`）へ。タグ `<memo>` /
      `</memo>` はどちらにも残さず、チャンク境界跨ぎ・未閉じタグでも安全に flush する。
    - 本文（content）に漏れた `<memo>...</memo>` は `HighBCheckLeakFilter`（`stripMemo`）で SSE / JSON 両方から除去。
    - 前ターンの重要メモは `dual_memo`（または assistant メッセージの `reasoning_memo`）から取り出し、制御文字・タグを
      落として最大 600 文字に切り詰め、`[重要メモ（前ターン確定）]` ブロックとして system 指示の末尾へ再注入。
    - `HighBSseGuard` の `low` 自動リトライ時は途中の重要メモを `initialMemo` として引き継ぐ。`dual_thinking: false`
      では層・再注入・ヘッダー・分離のすべてを行わない（完全後方互換）。
  - Web（`web/public/app.js` / `style.css` / `index.html`）: 思考タイルを「思考メイン」「重要メモ」の 2 枠に
    拡張（PC は横 2 列、390px 幅は縦積み。メモが空の回答は従来の1枠表示のまま）。送信中は `onMemo` でリアルタイム更新し、
    会話履歴に `reasoning_memo` / `reasoning_content` を保存してリロード後も 2 枠で見直せる。`highB-v1` 選択時だけ
    コンポーザーに「デュアル」トグル（既定 ON・モノクロ線画 SVG・絵文字なし）を表示し、OFF 時は `dual_thinking: false` を送る。
    送信時は直近の assistant の `reasoning_memo`（600 字以内）を `dual_memo` として送る。
  - テスト: `relay/test/dual-thinking.test.mjs` に 10 件（タグ分離・チャンク境界・未閉じタグ・本文漏れ除去・
    600字上限の再注入・`dual_thinking: false` 後方互換・リトライ引き継ぎ等）を追加し、`cd relay && npm test` は 77/77 PASS。
    単一 HTML・`android/assets/index.html` を再ビルドし、APK も同一鍵（CN=QwenFree Local）で再ビルド。

### v6.10 追加（2026-12-18）— アーティファクトの版履歴（前の版へ戻す）とモデル一覧の生存数・回復予定

- **アーティファクトの版履歴（`web/public/app.js` / `style.css`）**: 会話の中でアーティファクト（HTML / SVG）が生成・
  更新されるたびに、直近 6 版（`ARTIFACT_HISTORY_MAX`）を会話内の版履歴として保持する（v1, v2, … の通し番号）。
  スレッドを開き直したときは、その会話のメッセージから版履歴を作り直す。
- プレビュー枠のヘッダーに、**モノクロ線画 SVG の左右矢印（前の版へ戻す / 次の版へ進む）＋「`v1 / v2`」＋「最新へ」**を追加。
  戻るを押すとプレビュー表示が即座にその版へ切り替わり（HTML の iframe を新しい版の内容で描き直す）、
  「最新へ」で最新の動く版へ戻せる。古い枠のヘッダーにも同じ切替が出る。
  比較カードの下書きとユーザー発言内のアーティファクトは版履歴に入れない。
  ストリーミング途中版（`truncated: true`、コードブロックがまだ閉じていないもの）も登録せず、完成版だけを履歴に入れる。
  履歴ボタンのツールチップ / `aria-label` には「会話内の直近アーティファクト履歴」であることを明記する。
- **モデル一覧の「制限外数・回復予定」**: コンポーザーのモデル選択パネルに、クライアントが把握している
  クールダウン（`qwenfree-v6-cooldown-v1`、429 / 402）をもとに **「制限外 23/26」**（クールダウン制限の外にある
  実モデル数 / 一覧の実モデル数。実稼働確認ではない）を小さくモノクロ表示。クールダウン中のモデルの横に
  **「`12/19 09:00 回復予定`」**（1 時間未満は「残り 約N分」、当日は「HH:MM 回復予定」）を小さくモノクロで添える。
  既存の開発会社ごとの 9 グループ表示とスマホレイアウトはそのまま（はみ出しなし）。

## v6.9 のポイント（2026-12-16）— カテゴリ別メモリ（棚分けルーティング）＋ DeepSeek 自己選別の最小4スキル

### 1. スキルを6本 → 最小4本に整理（DeepSeek V4.1 の自己選別に沿う）

6本のスキル全文とパズル対戦の結果を DeepSeek V4.1 に渡して「実際にゲームを作るとき、どれが助けになり、
どれが冗長か」を選ばせた結果（`downloads/deepseek-arena/raw/review-skills.md`）に沿って整理した。

- **残す4本**: `game-forge` / `room-game` / `debug-lite` / `web-check`。
- **削除**: `mono-ui`。核心の3行（黒背景・細線・角丸2px・絵文字なし / `tabular-nums` /
  「動きは1か所・飾りを1つ外す」）だけを `game-forge` の意匠節へ移植。
- **統合**: `read-url` ＋ `security-check` → **`web-check`**（「取得」と「監査」の2節）。
  SSRF の検査は取得側の防御節に一本化し、監査節からは「上の防御と同じ検査だけにする」と参照させる。
- **`game-forge` 強化**: ① `e.key` の正規化（1文字だけ小文字化した値で小文字リテラルと比べない＝
  矢印キー全滅バグの根拠）② `KEYS` 表＋`moveDir()` の単一入口・修飾キーと `e.repeat` の排除
  ③ 盤面生成は完成形からの合法手ウォーク（上限付きループ・再帰禁止）④ 予算
  （18,000〜21,000 トークン / 20〜22KB / 700〜800行、思考に設計メモを書かない）。
- **`debug-lite` 瘦せ**: 外部リソース節を参照1行に。「PCでキーが効かない」＝ `e.key` 正規化の非対称を追記。
- **`room-game` は現状維持**（唯一 QwenRoom API を知るスキル）。
- 保存済みの廃止スキル（`mono-ui` / `read-url` / `security-check`）は初期化時に落ちる（ユーザーが追加したものは残る）。

### 2. カテゴリ別メモリ（棚分けルーティング）

- 用途別のメモリ棚 `game`（ゲーム生成の鉄則20行）・`ui`（UI・デザインの基準）・`daily`（日常会話）・
  `dev`（開発・監査）を持ち、**proto-type のときだけ**、会話の内容と選ばれたスキルに合う棚のメモリだけを
  System に動的注入する（日常会話にゲームの棚は読み込まず、ゲーム生成ではゲームの棚＋ `game-forge` を読む）。
- `ui` 棚は X で共有されたデザイン基準5セットのエッセンスを凝縮したもの
  （AI臭さの禁止・トークンスケール統一・主色1色＋コントラストAA・出力前の「装飾を1つ削る」チェック）。
  ゲームの盤面・UI も対象なので、**ゲームのときは `ui` 棚も一緒に読み込む**。
- ルーティングは「指定スキル（`game-forge`/`room-game` → game、`debug-lite`/`web-check` → dev）→
  本文の手がかり → どれも当たらなければ `daily`」の順。注入は合計 4,000 字まで。
- 設定の「スキル・メモリ（proto-type）」で、棚の閲覧・追加・削除・ON/OFFができる
  （タブで3棚を切り替える簡潔なUI。ペアリングの引き継ぎにも含まれる）。

### 3. その他

- `APP_VERSION = "6.9"`、Android `versionCode 58` / `versionName "6.9"`（署名鍵は `CN=QwenFree Local` のまま）。- 単一HTMLの生成を `tools/build-single.mjs` に切り出した（`node tools/build-single.mjs`）。

### 4. 仮想モデル `qwenfree-turbo`（中継 Worker の爆速モデル）

日常会話を **1〜2 秒台**で返し、ゲーム生成も数秒で書き上げる独自モデル。中継 Worker が裏で振り分けるので、
フロントからは普通のモデル名として見える（標準（Default API）の一覧の先頭に「qwenfree-turbo（爆速）」）。

- **爆速**: Groq の `openai/gpt-oss-120b`（短い入力は `gpt-oss-20b`）を思考 `low` で呼ぶ。
  実測はブラウザ経由で最初の文字まで 0.75 秒 / 完了 1.19 秒（日常会話）。
- **ゲーム生成**: 「ゲーム/パズル/1枚HTMLを作って」の意図を中継が見つけたら、Gen 1 で蒸留した鉄板骨格
  （統一キー表・rAF の停止条件・再開ボタン・モノクロ 1 枚 HTML・思考 5 行・予算 8〜12KB）を System に足して生成する。
  実測は約 4.6〜4.9 秒（思考込み・思考の表示は約 5 秒）で、ブロック崩しを 1 枚の HTML として出力。
- **自動フォールバック**: Groq の無料枠（10 RPM / 100 RPD / 8K TPM）に当たったとき（429 / 413 / 400 / 5xx・
  12 秒タイムアウト・画像つき入力）は、TokenHarbor の `deepseek-v4.1-flash:free` へ自動で切り替えて応答を返す
  （ストリーミング・非ストリーミングの両方）。
- 応答ヘッダー `X-QwenFree-Turbo` に `groq:<model>` か `fallback:<model>` を残す（動作確認用・秘密は含めない）。

### 5. 仮想モデル `Lv30`（中継 Worker の図書館 v2 モデル・2026-12-17）

2026-12-17 の「AI図書館 v2」（`library/` と `work/library-bench/report.md` の実測。UI-1 は図書館 v2 で 100点／
生成コード 297行、DEV-1 は 100点）を中継 Worker の中に凝縮して持つ独自モデル。
標準（Default API）の一覧と入力欄のモデル選択の**先頭**に `Lv30` として並ぶ（`proto-type` 版は出さない）。

- **上流**: OrcaRouter `https://api.orcarouter.ai/v1` の `deepseek/deepseek-v4.1-flash-1214-free`（無料・request 単価 0）。
  キーは Worker シークレット `ORCAROUTER_API_KEY`（値はコード・ログ・README に書かない）。
- **棚分け**: 最後の発話から `daily`（既定）/ `ui` / `dev` / `game` を選び、図書館 v2 の層を System の末尾に足す
  （`game` は `ui` も一緒に、ゲーム骨格は `qwenfree-turbo` と同じ `TURBO_GAME_RULES`）。
- **共通規約**: 仕様と規則が衝突したら仕様を取る。葛藤は出力前に3行で打ち切る（思考暴走の抑制）。
- **`ui` 棚**: viewport＋box-sizing、`100vh` 禁止、`@media` 1本以上、`:root` 変数表・複数テーマを書かない、
  400〜450行以内、44px（px指定）、`:focus-visible`、`click` 1本既定、出荷前セルフチェック。
- **`dev` 棚**: 入力ドメイン1行列挙、同時 load の世代番号、戻り値の形固定、
  プロトタイプ汚染対策（`__proto__`/`constructor`/`prototype` 除外・`for...in` 禁止）。
- **`daily` 棚（ユーザー指定）**: 「結論。」のような見出し語を出さない。箇条書き・太字見出しも使わず、
  相手の口調・ノリに合わせて1〜3文で返す（定型の前置き・説教・提案を書かない）。
  このため Lv30 では「最適なパフォーマンス」のコアテンプレート・最適化指示・`[REQUEST - DYNAMIC]` 整形を重ねない。
- **パラメータ**: コード生成は `reasoning_effort: "medium"`・`max_tokens` 32,768（ベンチと同じ条件）、
  日常会話は `reasoning_effort: "low"`・4,096。応答ヘッダー `X-QwenFree-Lv30` / `X-QwenFree-Lv30-Shelf` に振り分けを残す。
- **実測（2026-12-17・本番）**: 日常会話 約2秒（低effort・100字前後の自然な口調）、UI生成 31〜39秒、ゲーム生成 53〜59秒。
  page の JS 例外 0・CSP 違反 0（途中描画の SVG 警告と、起動挨拶の TokenHarbor 429 は Lv30 と無関係）。

## v6.8 のポイント（2026-12-16）— `proto-type` モデル（厳選6本のスキル）・`/read-url`・`optPerf` の誤爆修正

### 1. モデル一覧に「無印」と「proto-type」

- 設定のモデル選択と入力欄のモデル一覧に、**各実モデル（標準は `:free` と `groq/`、カスタムは全件）ごとに
  無印と `{modelId} proto-type` の 2 行**を並べた。★（お気に入り）も無印 / proto-type をそれぞれ持てる。
- 内部 ID は `proto-type::<実モデルID>`（例: `proto-type::deepseek-v4.1-flash:free`）。
  保存値・お気に入り・ペアリングはこの ID のまま扱い、**API へ送るときだけ実モデル ID に戻す**。
- 入力欄のタイルは `proto · deepseek-v4.1-flash:free` と表示し、その隣に「スキル」チップが出る。

### 2. スキル（proto-type のときだけ有効）

- **無印のモデル**: 従来どおりスキルを一切注入しない。
- **proto-type のモデル**: System プロンプトにスキル名＋1行説明のカタログを常時載せ、
  **今回使うスキルの `SKILL.md` 本文だけ**を `【スキル本文】` として動的注入する。
  選ばれ方は「入力の `/スキル名`（例: `/game-forge`）> 入力欄のスキルチップ > 内容からの自動マッチ」の順。
  自動マッチはスキルごとの手がかり（語）で判定し、ルーム向けゲームは `room-game` を優先する。
- 設定の「スキル（proto-type）」で **ON/OFF・追加・編集・削除**、`/初期スキルを戻す` で組み込み6本を復元できる。
  追加・編集は SKILL.md（frontmatter の `name` / `description` は読み取って外す）をそのまま貼れる。
  ボタンに絵文字は使わず、モノクロの線画と文字だけ。
- 組み込み6本（`web/public/skills.js`）: `game-forge` / `room-game` / `debug-lite` / `mono-ui` / `read-url` / `security-check`。
  出典とライセンスは [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)（Apache-2.0 / MIT、`licenses/` に本文）。

### 3. `GET /read-url`（中継 Worker）— SSRF 対策込み

proto-type で URL を貼ると（`/read-url` または read-url スキルが選ばれたとき）、中継 Worker が
ページを取得して本文テキストを返し、アプリはそれを**外部データとして明示したブロック**として文脈に添える。

- `http://` / `https://` のみ・ユーザー情報（`user:pass@`）不可・ポートは 80/443 のみ。
- `localhost` / `*.local` / `*.internal` / メタデータ名を拒否。IP リテラルは直接、ホスト名は
  **DNS over HTTPS（1.1.1.1）で A/AAAA を引いてから** プライベート（10/8・172.16/12・192.168/16）・
  ループバック（127/8・::1）・リンクローカル（169.254/16・fe80::/10）・CGNAT（100.64/10）・
  マルチキャスト・予約帯・IPv4 埋め込み IPv6 を拒否（403）。
- リダイレクトは `redirect: "manual"` で自分で追い、**各ホップで同じ検証**（最大 5 回）。
- 本文 2MB・全体 20 秒・テキスト 20,000 字まで。HTML は script/style/noscript/svg/iframe 等を落として本文抽出。
- レート制限は既存の `RateBox`（IP 単位・全拠点共有）で 10 回/分。
- 本番実測: `example.com` 200／`http://127.0.0.1` 403／`169.254.169.254` 403／`file://` 400／Origin 無し 403／
  `httpbin.org/redirect/2` は 2 ホップ追って本文取得。

### 4. `optPerfOutputFormat()` の誤爆修正

「最適なパフォーマンス」の出力形式の自動判定に渡す文字列を、**ユーザーが打った生入力だけ**に限定した
（`send()` 内の `plainUserText`）。スキル本文や読み込んだページの本文に「絵」「画像」「作」があっても、
`希望する出力形式：```image …` を勝手に付けない（`/スキル名` は送信本文から外す）。

### 5. その他

- `APP_VERSION = "6.8"`、Android `versionCode 57` / `versionName "6.8"`（署名鍵は `CN=QwenFree Local` のまま）。
- 設定シートの横スクロールバーを解消（`.sheet-body { overflow-x: hidden }`）。
- 入力欄のモデル一覧は、お気に入りのモデルでも proto-type 行が抜けないようにした（出した ID を覚えて補完）。

## v6.7 のポイント（2026-12-15）— セキュリティ残件の解消（招待URLのフラグメント化・フィードバック閲覧API・GETレート制限・サンドボックスCSP）

1. **招待URLをフラグメント（`#room=CODE`）に変更**（`web/public/app.js` の `inviteUrl()`）。
   フラグメントはブラウザからサーバーへ送られないため、アクセスログや `Referer` にルームコードが残りません。
   読み込み側（`handleInviteFromUrl()`）は `#room=` を優先し、旧 `?room=` も後方互換で読みます。
   入室後は `history.replaceState` で URL からコードを消します（`clearInviteQuery()`）。
2. **`FeedbackBox` の件数上限と管理者用の閲覧API**:
   - `MAX_FEEDBACK = 1000` を超えたら古い行から削除（スパムでストレージが肥大化しない）。
   - `GET /feedback/list?limit=`（既定200・上限1000）を追加。`FEEDBACK_ADMIN_TOKEN` と
     `Authorization: Bearer ...` を **SHA-256 に落としてから定数時間比較**し、一致時だけ新しい順の JSON を返します。
     管理スクリプトから叩けるよう、この経路だけ Origin 完全一致を要求しません（CORS ヘッダーは付けません）。未設定・不一致は 401。
3. **`GET /room/:code/{messages,memory,presence,game}` にレート制限**（`relay/src/index.ts`、`RateBox`、1IP 240回/分）。
   アプリは 2 秒ごとに 3 本（messages / presence / game）を読むので 1 クライアント 90 回/分。
   背面タブはブラウザがタイマーを絞るため、実測でも通常利用では当たりません（ローカルで 240 回目から 429・`Retry-After` 付きを確認）。
4. **単一HTML版のアーティファクトサンドボックスに CSP メタタグを追加**（`web/public/artifact-sandbox.html`）。
   `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; connect-src 'none'; base-uri 'none'; form-action 'none';`
   Blob URL で開く単一HTML版でも、配信版（HTTP ヘッダーの `SANDBOX_CSP`）と同じ制限が効きます。
5. **`allow-modals` を削除**（アーティファクト／ルームゲームの iframe は `sandbox="allow-scripts"` のみ）。
   無限 `alert()` によるフリーズや、偽の入力画面を出すフィッシングを防ぎます。
6. **ペアリング適用時の API キー保護**（`applyImportedSettings()`）。
   接続先 URL が変わるインポートで `apikey` が含まれていない場合、既存の `S.apikey` を引き継がず空にします。
   接続先だけ差し替えて既存キーを外部 URL へ送らせる経路を塞ぎました（同じ接続先のインポートでは従来どおりキーは残ります）。
7. **表記**: `v6.7`（`APP_VERSION = "6.7"`）、Android は `versionCode 56` / `versionName 6.7`。

### 追記（2026-12-15）— 標準 API の上流を TokenHarbor へ切り替え（版番号は v6.7 のまま）

- 中継 Worker の上流を `https://integrate.api.nvidia.com/v1` → **`https://tokenharbor.ai/v1`** に変更。
  URL は `wrangler.jsonc` の `vars.UPSTREAM_BASE`（未設定なら定数 `DEFAULT_UPSTREAM_BASE`）で差し替え可能。
- API キーは Worker シークレット **`DEFAULT_API_KEY`**（旧 `NVIDIA_API_KEY` はフォールバック）。
- 上流が `402 balance_zero`（プラン・残高なし）を返したときは、日本語で
  「無料モデル（`:free`）に変えるか残高を追加してください」と返す。
- Web の既定モデルを **`deepseek-v4.1-flash:free`**、画像用を `mimo-v2.5:free`、予備を
  `deepseek-v4-flash:free` / `mimo-v2.5:free` に変更。`muse-ember-1.1:free` は本文を返さないため自動選択から除外。
- 設定のモデル一覧は無料ルート（`:free`）を先に並べ、「（無料）」を付ける。
- **標準（Default API）では、モデル一覧に無料ルート（`:free`）のモデルだけを表示する**（設定画面の
  「モデル」とコンポーザーのモデル一覧の両方。見出しに「無料のみ」を添える）。上流は有料ルートの
  モデルも返すが、この接続では残高不足（402）で使えないため選べないものは出さない。
  **カスタム URL 選択時は上流が返した全モデルをそのまま表示**する（絞り込みなし）。
  標準に固定中は「モデル名（手入力）」も `:free` 以外を受け付けず（入力欄から離れた時点で既定モデルへ戻す）、
  お気に入りは `:free` のものだけを見せる（保存は消さないので、カスタムに戻すと再び並ぶ）。
  接続テストの件数表示は実際に表示している件数（例: 「接続OK（モデル 5 件・標準は無料（:free）のみ表示）」）。
- Default API 使用中に旧 NVIDIA のモデル ID が残っている端末は、読み込み時に新しい既定モデルへ置き換える
  （カスタム URL の端末はそのまま）。`:free` 以外のモデルが残っている場合も、同じく既定の `:free` へ戻す。
- 注意: 2026-12-15 時点のこのキーのアカウントはプラン未加入・残高 0 のため、**無料ルートの 5 モデルだけが応答する**
  （`deepseek-v4-flash:free` / `deepseek-v4.1-flash:free` / `mimo-v2.5:free` / `mimo-v2.6-flash:free` / `muse-ember-1.1:free`）。
  チャージ後はコード変更なしで有料モデルも使える。無料アカウントの上流制限は 60 リクエスト/分・1,800/時（アカウント単位）。

### 追記（2026-12-15）— 「最適なパフォーマンス」にコアテンプレート（STATIC / DYNAMIC）を組み込み（版番号は v6.7 のまま）

`optPerf` が ON のとき、ユーザーが指定したコアテンプレートを 2 か所で使います。
OFF のときは従来どおり何も付きません。

1. **静的部分（`[CORE SYSTEM - STATIC]` 〜 `[END CORE]`）** — `systemPrompt()` の**最先頭**に固定配置
   （日時・アプリ固定設定・人格より前）。毎ターン同じ文面なので、上流のプロンプトキャッシュが効きやすくなります。
   末尾のモデル種別プロンプト（`【最適化指示】`、v6.6）と生成パラメータの最適化はそのまま共存します。
2. **動的部分（`[REQUEST - DYNAMIC]`）** — API に送る **最新のユーザー発話だけ**を
   `タスク：` / `追加条件：` / `希望する出力形式：` の形に整形します（`optPerfRequest()`）。
   - `タスク`: ユーザーが入力した本文（添付の注記を含む）。
   - `追加条件`: いまの動作モードから作る箇条書き（検索・天気・ニュースの参考データ、添付、思考レベル、
     究極精度、部屋モード、メモリ）＋検索結果などの参考ブロック。該当が無ければ「なし」。
   - `希望する出力形式`: 入力の内容から決めます（タイマー → ` ```timer `、画像 → ` ```image `、グラフ → ` ```chart `、
     SVG → ` ```artifact:svg `、アプリ・ページ・ゲーム → ` ```artifact:html `、検索 → 結論＋URL、既定は結論先行の Markdown）。
     Python などのコード依頼ではアーティファクト扱いにしません（`optPerfOutputFormat()`）。
3. **画面・履歴は変えない**: 吹き出し・`thread.messages`・`localStorage` に残るのはユーザーの元のテキストで、
   ラップは送信時の一時ペイロードだけです（`storedUserText` は従来どおり）。
   起動挨拶などの内部呼び出しは `systemPrompt()` を使わず、従来どおり対象外です。
4. **実機確認（2026-12-15）**: 本番（TokenHarbor 経由）で「1+1は？一言で」→「2」（2秒）、
   「かんたんなメモアプリを作って」→ ` ```artifact:html ` のメモ帳を出力（エラー・CSP 違反 0）。
   送信内容の実測で、system は `[CORE SYSTEM - STATIC]` で始まり `[END CORE]` の直後に従来の
   「QwenFree」人格・日時が続き、最新の user 発話だけが `[REQUEST - DYNAMIC]` で包まれていました。

### 追記（2026-12-15）— 標準 API に Groq を統合（TokenHarbor と併用、版番号は v6.7 のまま）

標準（Default API）のまま、TokenHarbor の無料モデル（`:free`）と Groq のモデル（`groq/...`）を
同じモデル一覧から選べるようにしました。接続先の切り替えは要りません。

1. **中継 Worker の上流に Groq を追加**
   - 上流は定数 `GROQ_UPSTREAM_BASE = "https://api.groq.com/openai/v1"` に固定（クライアントから URL を受け付けない＝SSRF 防止）。
   - API キーは Worker シークレット **`GROQ_API_KEY`**（`wrangler secret put GROQ_API_KEY`）。
     サーバーのキーを優先し、未設定のときだけクライアントの Bearer を使います（利用者の TokenHarbor 用キーを Groq に渡さないため）。
2. **`GET /v1/models` は 2 上流を統合**
   - TokenHarbor（`UPSTREAM_BASE`）と Groq の一覧を `Promise.allSettled` で並列取得し、片方が一時エラーでももう片方を返す。
   - Groq 由来のモデルは **`groq/<モデルID>`** の接頭辞付きで返す（TokenHarbor の ID と衝突させず、チャット時の振り分けに使う）。
     `owned_by` / `context_window` / `max_completion_tokens` などの元の項目はそのまま残し、`upstream_id` と `provider: "groq"` を添える。
   - チャット以外専用のモデル（`whisper-*`・`canopylabs/orpheus-*`・`*-prompt-guard-*`・`gpt-oss-safeguard-*` など
     `output_modalities` が text 以外のもの、およびガード／埋め込み系）は一覧から除外。
   - 2026-12-15 時点で一覧に出る Groq のモデルは 4 件：`groq/openai/gpt-oss-120b` / `groq/openai/gpt-oss-20b` /
     `groq/qwen/qwen3.8-27b` / `groq/allam-2-7b`。
3. **`POST /v1/chat/completions` の振り分け**
   - `model` が `groq/` で始まる場合だけ、接頭辞を外した ID で Groq の `/chat/completions` へ転送（`Authorization: Bearer <GROQ_API_KEY>`）。
     それ以外は従来どおり TokenHarbor へ。
   - **`max_tokens` の自動調整**: アプリは無制限時に 32768 を送るが、Groq のモデル上限はまちまち
     （実測: `qwen/qwen3.8-27b` は 16384、`allam-2-7b` は 4096）。上限超過の 400 ではエラー文の上限値を読み取って
     その値で 1 回やり直し、読み取れないときは 16384 → 8192 → 4096 → 2048 の順に下げる。
   - **未対応パラメータの除去**: `chat_template_kwargs`（TokenHarbor / NIM 向け）は Groq へ送らない。
     `reasoning_effort` 非対応モデルでは、エラー文から項目名を取り出して外してやり直す。
   - Groq の 429（1 分あたりのリクエスト数・トークン量の上限）は、待ち時間の目安を添えた日本語の案内にして返す。
4. **Web 側**
   - 標準（Default API）のモデル一覧に **`:free`（TokenHarbor）と `groq/`（Groq）の両方**を表示（カスタム URL は従来どおり全件）。
   - 表示名は `:free` が「（無料）」、`groq/` は接頭辞を省いて「（Groq）」を添える（一覧の列幅に収めるため）。
     選ぶ値・お気に入り・送信する `model` は接頭辞付きのまま。
   - コンポーザーのモデル一覧の見出しは「無料＋Groq」、接続テストは「接続OK（モデル 9 件・標準は無料（:free）と Groq のみ表示）」。
   - 標準で選べるのは `:free` か `groq/` だけ。それ以外が手入力されたら既定モデルへ戻す（`enforceDefaultModel()`）。
     お気に入り・手動入力・「最適なパフォーマンス」のモデル分類（`gpt-oss` は推論・`allam-2-7b` は小型）はそのまま動く。
   - 起動挨拶などの内部呼び出しが送っていた `chat_template_kwargs` は、`groq/` のモデルでは送らない。
5. **実機確認（2026-12-15、本番 `room-chat`）**
   - 設定のモデル一覧・コンポーザーのモデル一覧に `:free` 5 件と `groq/` 4 件が並ぶ。
   - `groq/openai/gpt-oss-120b` →「Groqに接続しています。」（思考 2 秒、ストリーミング）。
   - `groq/qwen/qwen3.8-27b` →「1 2 3 4 5 6 7 8 9 10」（`max_tokens` 32768 → 16384 の自動リトライ経路）。
   - 既存の `deepseek-v4.1-flash:free`（TokenHarbor）も従来どおり応答。
   - JS エラー・unhandledrejection・CSP 違反は 0 件。
   - スクリーンショット: `downloads/v6.7/9-groq-models.png`（モデル一覧）・`downloads/v6.7/10-groq-chat.png`（Groq で応答）。

> 上の TokenHarbor 追記にある「標準では `:free` だけを表示」は、この統合で「`:free` と `groq/`」に広がりました。

## v6.6 のポイント（2026-12-14）— 最適なパフォーマンス（モデル3分類の自動最適化）

モデルごとに専用プロンプトを書く代わりに、モデル ID から **推論 / 大型 / 小型** の3種類に自動分類し、
種類ごとの専用システムプロンプト（英語・短め）と生成パラメータを当てます。

1. **設定 →「生成」→「最適なパフォーマンス」**（`#s-opt-perf`、`S.optPerf`、初期値 ON）。
   OFF にすると従来どおり手動パラメータ＋標準プロンプトだけで動きます。
2. **分類**（`classifyModel`）: `deepseek.*r1|glm.*4.*plus|glm.*zero|minimax|step|kimi.*think|gpt-oss|qwq|o1|o3|reason`
   → 推論、`8b|7b|3b|2b|1b|1.5b|4b|mini|instant|small`（区切り付き）→ 小型、それ以外 → 大型。
   サイズ判定を区切り付きにしているのは、MoE の `-a3b` / `-a12b`（専門家数）を小型と誤判定しないため。
3. **プロンプト**: 基本ルール（日時・Markdown・アーティファクト・タイマー等）はそのままに、末尾へ
   `【最適化指示】` として付与。フォールバックで別の種類のモデルに切り替わったら、プロンプトも差し替えます。
4. **パラメータ**（送信時だけ調整し、スライダーの値は変えません）
   - 推論: `temperature` は設定値、`max_tokens` は下げない、`reasoning_effort` を思考レベルから送信
     （なし・低 → `low`、中 → `medium`、高 → `high`。NIM が受け付けることは実測確認済み）
   - 大型: `temperature` を 0.3 以下に
   - 小型: `temperature` を 0.2 以下、`max_tokens` を 800 以下に
   （起動挨拶など内部の短い呼び出しは、それぞれの意図で決めた temperature / max_tokens を保つため対象外）
5. **ペアリング**: 設定のエクスポート／インポートに `optPerf` を追加（v6.5 以前の端末は ON 扱い）。
6. **表記**: `v6.6`（`APP_VERSION = "6.6"`）、Android は `versionCode 55` / `versionName 6.6`。

## v6.5 のポイント（2026-12-14）— セキュリティ強化（Gemini・Claude 両監査の指摘をすべて解消）

1. **ペアリングのクライアント側 E2E 暗号化（完全ゼロ知識化）**: 8 文字コードも暗号鍵もブラウザが作り
   （`crypto.getRandomValues`、`idHash = SHA-256("qwenfree-pair-id:" + code)`、鍵は
   `SHA-256("qwenfree-pair-key:" + code)` から導出した AES-GCM 256bit）、設定＋メモリの JSON を
   AES-GCM（ランダム 12byte IV）で暗号化して、中継には `{ idHash, iv, ciphertext }` だけを送ります。
   中継 Worker の `PairBox` はコードも鍵も平文も見ない・保存しない（5 分・1 回限り・同一 IP 5 回失敗で 10 分ロック）。
   受け取り側は同じコードから鍵を作って復号し、項目ごとに検証してから反映します。
2. **レート制限を Durable Object に集約**: メモリ上の `Map` をやめ、新規 DO **`RateBox`**（SQLite、migration `v4`）で
   `(scope, IP ハッシュ)` の固定窓を数えます。複数拠点・複数インスタンスでも同じ値で厳格に効きます
   （`/v1/chat/completions` 20/分・`/search` 20/分・`/weather` 20/分・`/news` 15/分・`/feedback` 6/分・
   `/pair/*` など）。v6.2 の `max_tokens: 32768` 方針は維持。
3. **アーティファクト隔離の徹底**: 通常のアーティファクトへの `hello` 返答から部屋情報を外しました
   （`state:null, members:[], me:"", roomCode:""`）。部屋の状態が届くのはルームのゲーム iframe だけです。
4. **共有ゲームの安全化**: 他のメンバーが共有したゲームは自動展開せず、
   「〇〇さんがゲームを共有しました。[開く] [閉じる]」の確認を挟み、押してからサンドボックスを開きます。
5. **サンドボックス CSP**: `img-src` / `media-src` を `data: blob:` だけに制限（外部画像ビーコン対策）。
6. **Android 通信・ブリッジ強化**: `usesCleartextTraffic="false"`、`MIXED_CONTENT_NEVER_ALLOW`、
   `isInAppUrl()` は https のみ、`openExternal()` は `http`/`https`/`mailto` のみ。音声結果の JS 埋め込みは
   `JSONObject.quote()`。`AndroidBridge` は title 60 / body 160 / speak 300 文字に制限し、制御文字を除去、
   メソッドごとにクールダウン（1〜2 秒）を入れて連打・悪用を防ぎます。
7. **表記**: `v6.5`（`APP_VERSION = "6.5"`）、Android は `versionCode 50` / `versionName 6.5`。

## v6.4 のポイント（2026-12-14）

1. **マルチチャットの改修**:
   - **AI 生成中でも会話できます**。他のメンバーが生成中でも入力欄はロックされず、「USERのみ」で発言できます
     （AI への送信だけは、その生成が終わってから有効になります）。
   - **停止ボタンを送信ボタンの隣に分離**。これまでは生成中に送信ボタン自体が停止に変わり、
     生成中に押すと AI が止まってしまっていました。v6.4 では送信は常に送信のまま、
     生成中だけ隣の停止ボタン（モノクロ線画の四角）が使えます。
   - **AI 生成内容ボックス**（入力欄のすぐ上）: 入力欄から生えているように見える、丸みのある**藍色**の細いボックス。
     生成中メンバーの `status` / `thinking` / 生成中の本文をリアルタイム表示し、タップで展開・折りたたみ、
     展開中はスクロールできます。ステータスの文字は従来どおり**虹色グラデーション**で流れます。
   - **生成中のモヤモヤ**: 自分が生成しているときは入力欄付近の背景が**青く**、他のメンバーが生成しているときは
     **灰色**に、ゆっくり揺らめきます。
2. **時間を読める**: システムプロンプトに現在の日時・曜日・タイムゾーン（端末の TZ、既定 `Asia/Tokyo`）と
   UTC を毎回渡すので、「今何時？」に即答できます。
3. **天気を読める**: 中継 Worker に **`GET /weather?q=地名`** を追加（Open-Meteo の地名検索＋予報、API キー不要、
   上流固定・許可 Origin・IP レート制限・入力長制限）。天気を聞かれたら、アプリが先にデータを取得して
   文脈に添え、チャットに天気カード（現在＋週間）を出します。日本語の地名は主要都市・県名の対応表で解決します。
4. **ニュースを読める**: 中継 Worker に **`GET /news?q=検索語`** を追加（NHK の RSS を先に取得し、
   検索語で見出しを絞る。Google News / Bing ニュース RSS も短い待ち時間で試す）。見出し・配信元・URL・日時を返し、
   チャットにニュースカードを出します。XML は長さ制限つきの安全なパースで、HTML は画面に出しません。
5. **タイマー**: AI が ` ```timer {"minutes":3,"label":"3分"} ` のブロックを返すと、ヘッダー下にタイマーバーが出て
   リアルタイムでカウントダウン。終了時は Web Audio のビープ＋ブラウザ通知（許可時）＋`AndroidBridge.notifyDone`。
   各タイマーに「+1分」「リセット」「停止」があります。
6. **画像・動画生成の受け皿**: 設定に「メディア生成（画像・動画）」を追加（生成 API の種類・画像/動画の API URL・
   モデル名・APIキー）。AI が ` ```image {"prompt":"…"} ` / ` ```video {"prompt":"…"} ` を返すと、チャットに生成カード
   （生成中 → 画像／動画＋ダウンロード）を出します。**API が未設定のときは生成を呼ばず、設定への案内だけ**を表示します。
   設定値はペアリングコードの引き継ぎ対象にも含まれます。CSP は `img-src` / `media-src` に `https:` と `blob:` を追加。
7. **お気に入りモデル**: 入力欄のモデル一覧で各モデルに ★（モノクロ線画 SVG）を付け外しでき、
   お気に入りは「お気に入り」グループとして一覧の先頭に固定されます。`localStorage` に保存し、
   ペアリングコードの引き継ぎ対象にも含めました。設定画面にもお気に入りのチップを表示します。
8. **バージョン表記 `v6.4`**（設定画面の「このアプリ」）、Android は `versionCode 49` / `versionName 6.4`。

## v6.3 のポイント（2026-12-14）

1. **端末ペアリング（設定引き継ぎ）**: 設定画面の「端末ペアリング」で、この端末の設定
   （接続先URL・API形式・APIキー・モデル・口調・生成の調整）とメモリを、**8 文字のペアリングコード**で
   別の端末（Android APK）へそのまま引き継げます。
   - 発行側は「ペアリングコードを発行」でコードを大きく表示（残り時間のカウントダウン付き）。
     「メモリも一緒に渡す」のオン／オフあり。コードは **有効期限 5 分・1 回だけ**。
   - 受け取り側は「ペアリングコードで引き継ぐ」にコードを入れて「読み込む」。設定とメモリが保存され、
     思考レベル・口調・モデルなどの画面表示にも即反映されます（受け取った値は項目ごとに型・範囲を検証）。
   - APK 版で設定がまだ空のときは、画面上部の案内バーと設定内の案内からコード入力へ進めます。
2. **中継 Worker に `POST /pair/create` / `POST /pair/claim` を追加**: 設定 JSON（24KB まで）を
   Durable Object `PairBox`（SQLite）に 5 分だけ預け、コードを 1 回だけ引き換えます。
   許可 Origin 必須・IP レート制限（発行 10/分、読み取り 15/分）・**同じ IP の 5 回失敗で 10 分ロック**。
   コード自体は保存せず SHA-256 のハッシュだけを持ち、IP もハッシュのみ。使った／期限切れのコードは即削除。
3. **バージョン表記 `v6.3`**（設定画面の「このアプリ」）、Android は `versionCode 48` /
   `versionName 6.3`。

## v6.2 のポイント（2026-12-14）

1. **生成トークンの「無制限」が本当に効くようになりました**: これまでは設定が「無制限」（0）のとき
   `max_tokens` を送っていなかったため、NVIDIA NIM 側のモデル既定上限（小さい値）に当たり、
   推論を多く使うモデルでは思考だけで枠を使い切って本文が 0 字・アーティファクトが途中で切れていました。
   v6.2 では無制限のとき **`max_tokens: 32768`** を送り、上流がその値を受け付けない（400/422）場合は
   中継 Worker が **16384 → 8192 に自動で下げて再試行**します。設定のスライダーも 0〜32768 に広げました。
2. **GLM / MiniMax / Mistral のアーティファクト対策**:
   - システムプロンプトに「設計やコードの下書きを思考に長く書かず、すぐコードブロックを出力する」指示を追加
     （GLM はこれで思考が約 6千字で収まり、本文が最後まで出るようになりました）。
   - `minimaxai/minimax-m3.1-flash` は推論だけで枠を使い切ることがあるため、「思考: 高」以外では
     `chat_template_kwargs.enable_thinking=false` を送ってモデル側の思考を切ります（実測で 30 秒台に短縮）。
   - 3 モデルとも本番で、タイピング速度ツールのアーティファクトが最後まで生成・描画されることを確認しました。
3. **招待コード ＋ 招待URL**: 入室中パネルに `https://room-chat.natlium0000.workers.dev/?room=XXXXXXXX`
   の表示と「URLをコピー」を追加。URL を開くと部屋モーダルがコード入りで開き、名前が保存済みなら
   そのまま自動入室、未入力なら名前入力を促します。入室後は URL の `?room=` を消します。
4. **フィードバック機能**: 設定パネルと AI 回答の下の「フィードバック」から、
   種類（バグ／要望／UI／モデル・生成）と本文を送れます。「直前のモデル・エラー・画面状態を添付」も選べます。
   中継 Worker の **`POST /feedback`**（許可 Origin・IP 6回/分・本文 4000 字・16KB まで）が
   Durable Object `FeedbackBox` に保存し、受付番号を返します（IP は保存せず国だけ）。
5. **バージョン表記 `v6.2`**（設定画面の「このアプリ」）、Android は `versionCode 47` /
   `versionName 6.2`。

## v6.1 のポイント（2026-12-14）

1. **ルームのマルチゲーム**: AI に「ルームで遊べるゲームを作って」と頼むと、
   `window.QwenRoom`（`members()` / `getState()` / `setState()` / `send()` /
   `onUpdate()` / `onMessage()` / `onMembers()`）で全員の盤面が同期する 1 枚の HTML を生成します。
   アーティファクトのヘッダーに **「ルームで遊ぶ」**（モノクロ線画 SVG）が出て、
   押すとルームの全員の画面にそのゲームが自動で開きます（`/room/:code/game`）。
   全員の操作が反映され、**閉じる**（自分の画面だけ）／**終了**（全員の画面から）が選べます。
2. **中継 Worker に `/room/:code/game` を追加**: `share_game`（HTML 200KB まで） /
   `set_state`（64KB・版番号つき） / `send_event`（8KB・直近 60 件・`?since=` で差分取得） /
   `clear_game`。ゲーム状態やイベントも無操作 30 分の自動削除に含まれます。
3. **サンドボックスの安全性はそのまま**: ゲームは `sandbox="allow-scripts"`（`connect-src 'none'`）
   の iframe で動き、外部ネットワークへは出られません。親は `event.source` が既知の
   ゲーム iframe と一致する要求だけを受け付け、サイズ・型を検証してから中継します。
4. **バージョン表記 `v6.1`**（設定画面の「このアプリ」）、Android は `versionCode 46` /
   `versionName 6.1`。

## v6.0 のポイント（2026-12-13）

1. **究極精度モード**: コンポーザーの「検索」の隣の「究極精度」トグルをオンにすると、
   AI が短い質問＋選択タイル（4〜6択）で好みを絞り込み、「選んだ条件で次へ進む」／
   「今すぐこの条件で結論を見る」で 2〜4 ターンのうちに、いちばん好みのもの（作風・ジャンル名、
   検索キーワード、画像生成プロンプト例、参考作品の方向性）を提示します。
   タイルは ```precision ブロックの JSON をアプリ側が安全にパースして描画します。
2. **自動モデル選択の修正**: 上流で 404 になる `moonshotai/kimi-k3.1-pro` を自動選択から除外し、
   通常は `nvidia/nemotron-3-ultra-550b-a55b`、画像は
   `nvidia/nemotron-3.5-super-vl-120b-a12b`、予備は `minimaxai/minimax-m3.1-flash`。
   長文・コードのたびに出ていた「モデル切替」の通知は出なくなります。
3. **バージョン表記 `v6.0`**（設定画面の「このアプリ」。v6.1 で `v6.1` に更新）。
4. 開発中の内部版 7.0〜8.1 の改善も v6.0 に含みます：送信直後に自分のメッセージを最上段へ固定、
   ヘッダーの記号アイコン化、検索トグル、円形マイクボタン、時間帯で変わる挨拶、など。
5. **Android 版 v6.0**（`versionCode 45` / `versionName 6.0`。v6.1 で 46 / 6.1）: `room-chat` を WebView で開く構成に
   変わり、Web 版と同じ v6.0 の画面に。`file://` 特権を外し、GitHub Actions で APK を自動ビルド。

## 使い方

### ブラウザ

<https://room-chat.natlium0000.workers.dev> を開くだけ。接続先は既定で中継 Worker（`/v1`）。

### Android

Android 版 v6.7（`versionCode 56` / `versionName 6.7`）は、Web 版 v6.7 を WebView で開く
アプリです。APK は **ローカルビルド**（下の「ビルド（Android）」）で作り、
[Releases](https://github.com/Natlium/qwenfree/releases) の `v6.7` に置いています。

- `.github/workflows/android-apk.yml`（`main` への push と手動実行で APK を作るワークフロー）は
  リポジトリに**同梱**していますが、**まだ push できていません**。GitHub 連携アプリに
  **Workflows 権限**が無いため、`.github/workflows/` 配下は push が拒否されます。
  権限を追加すれば、そのまま Actions の **Android APK** → **Artifacts**（`QwenFree-v6.7.apk`）から
  取得できるようになります（署名はシークレット `ANDROID_KEYSTORE_BASE64` / `ANDROID_KEYSTORE_PASS` があれば
  それを使い、無ければ CI 用の使い捨て鍵になります）。
- 現在の配布 APK は、これまでと同じ鍵（`CN=QwenFree Local`）で署名しているので、v6.4 の上に
  そのまま上書きインストールできます。

### 接続先の設定例

設定画面で接続先URL・APIキー・モデル名を入力します。

| 接続先 | URL | API形式 | モデル例 |
| --- | --- | --- | --- |
| QwenFree 中継（既定・上流 TokenHarbor） | `https://qwenfree-relay.natlium0000.workers.dev/v1` | OpenAI互換 | `deepseek-v4.1-flash:free` |
| 自宅PCのOllama（プロキシ経由） | `https://your-host.example.com` | Ollama | `qwen3.5:9b` |
| TokenHarbor（直接） | `https://tokenharbor.ai/v1` | OpenAI互換 | `deepseek-v4.1-flash:free` |
| NVIDIA NIM（直接・旧） | `https://integrate.api.nvidia.com/v1` | OpenAI互換 | `minimaxai/minimax-m3.1-flash` |

API キーは端末内（`localStorage`）にのみ保存されます。

既定の QwenFree 中継では、TokenHarbor の無料モデル（`deepseek-v4.1-flash:free` など）に加えて、
Groq のモデル（`groq/openai/gpt-oss-120b` などの `groq/` 付きの ID）も同じ一覧から選べます（接続先は「Default API」のまま、設定不要）。

## デプロイ

```sh
# Web 版（Worker room-chat）
export PATH="/path/to/node/bin:$PATH"
cd web
CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" ./node_modules/.bin/wrangler deploy

# 中継 Worker（qwenfree-relay）— シークレット DEFAULT_API_KEY が必要
#   printf '%s' "$DEFAULT_API_KEY" | ./node_modules/.bin/wrangler secret put DEFAULT_API_KEY
cd ../relay
CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" ./node_modules/.bin/wrangler deploy
```

`wrangler.jsonc` の `account_id` はデプロイ先の識別子（秘密情報ではありません）。
API トークンや上流 API キー（`DEFAULT_API_KEY`）は環境変数／Worker シークレットで渡し、リポジトリには置きません。

## セキュリティ（v6.5 Web 版）

- アプリ本体の CSP は `default-src 'self'; script-src 'self'; style-src 'self'` で、
  インライン `<style>` / `<script>` / `style=` / `on*=` は 0 件。
- `X-Frame-Options: DENY`、`nosniff`、`Referrer-Policy: no-referrer`、HSTS、`no-store`。
- 中継 Worker は許可 Origin のみ（`room-chat` / `qwenfree-spin`）、IP レート制限、
  上流 URL 固定（SSRF 対策）、キーはクライアントへ渡さない。
- ルームゲーム（v6.1）は `sandbox="allow-scripts"` の iframe から `postMessage` で親に要求し、
  親が `event.source` の一致・型・サイズ（state 64KB / event 8KB）を検証してから
  `/room/:code/game` へ中継します。iframe は `connect-src 'none'` で外部と通信できません。
- サンドボックスの CSP は `img-src data: blob:` / `media-src data: blob:` のみ（v6.5）。外部 URL の
  画像・動画は読み込めないので、画像ビーコンで外へ情報を出せません。
- 通常のアーティファクトには部屋の情報を渡しません（v6.5）。共有されたゲームは、本人の確認後にだけ開きます。
- ペアリングはゼロ知識（v6.5）。中継が持つのはコードのハッシュと暗号文だけで、コード・鍵・平文は端末から出ません。
- レート制限は Durable Object `RateBox` に集約（v6.5）し、複数拠点でも厳格に数えます。

## ビルド（Android）

Gradle を使わず、aapt2 + javac + d8 + apksigner でビルドします（CI と同じ手順）。

```bash
export ANDROID_SDK_ROOT=/path/to/android-sdk
export KEYSTORE=/path/to/your.keystore
export KEYSTORE_PASS=your-password
cd android
bash build.sh          # → android/QwenFree.apk
```

必要な SDK パッケージは `platforms;android-35` と `build-tools;35.0.0`、JDK は 17 です。
CI はこの 3 つを用意し、キーストアを生成してから `build.sh` を実行し、
`android/QwenFree.apk` を `QwenFree-v6.5.apk` という Artifact 名でアップロードします。

## ライセンス

未定（個人プロジェクト）。
