# QwenFree Web（v6.8）

黒基調の AI チャットアプリ。Cloudflare Worker `room-chat` として配信する静的サイト＋
軽量の Worker スクリプトで、中継 API は別 Worker `qwenfree-relay`（`../qwenfree-relay`）。

- 公開URL: <https://room-chat.natlium0000.workers.dev>
- 中継 API: <https://qwenfree-relay.natlium0000.workers.dev>（`/v1`、既定）
- 既定モデル: `deepseek-v4.1-flash:free`（2026-12-15 に上流を TokenHarbor へ切り替え。無料ルートのみ応答）
- モデル一覧: 標準（Default API）では TokenHarbor の `:free` と Groq の `groq/...` を表示（カスタム URL では上流の全モデル）
- 表記バージョン: **v6.8**（設定画面の「このアプリ」に表示）
- **proto-type モデル（v6.8）**: モデル一覧の各モデルの下に `{modelId} proto-type` を並べ、それを選ぶと
  スキル（`public/skills.js` の 6 本）のカタログを常時、該当するスキルの本文だけを動的に System へ注入する。
  内部 ID は `proto-type::<実モデルID>` で、API へは実モデル ID を送る。無印モデルではスキルを注入しない。

## 構成

| ファイル | 役割 |
| --- | --- |
| `public/index.html` | マークアップのみ。インライン `<style>` / `<script>` / `style=` / `on*=` はゼロ |
| `public/style.css` | 全スタイル（モノクロ＋2px 角丸。アクセントは `#93a5e8` / `#2ee6a8`） |
| `public/app.js` | 全ロジック。イベントはすべて `addEventListener`、描画は `esc()` / `textContent` |
| `public/skills.js` | 厳選6本のスキル（`window.QF_BUILTIN_SKILLS`。SKILL.md 形式。出典は `../THIRD_PARTY_NOTICES.md`） |
| `public/artifact-sandbox.html` | アーティファクト実行用のサンドボックス文書（iframe 内だけ） |
| `src/index.ts` | 静的アセット配信＋セキュリティヘッダー（アプリ用 / サンドボックス用の 2 種 CSP） |
| `wrangler.jsonc` | `name: room-chat`, `assets.html_handling: "none"`, `run_worker_first: true` |
| `backup/` | 各版の控え（配信対象外） |

`node_modules` は `/workspace/cloudflare-room-chat/node_modules` へのシンボリックリンク
（wrangler 4.173.1 を共用）。リポジトリには含めない。

## v6.5 の変更（2026-12-14）— セキュリティ強化

1. **ペアリングのクライアント側 E2E 暗号化（完全ゼロ知識化）**: 8 文字コードは
   `crypto.getRandomValues` でブラウザが生成し（`A-HJ-NP-Z2-9` の 32 文字 × 8 桁、`& 31` で偏りなし）、
   `idHash = SHA-256("qwenfree-pair-id:" + code)` と AES-GCM 256bit 鍵（`SHA-256("qwenfree-pair-key:" + code)`）を
   端末内で導出。設定＋メモリの JSON を AES-GCM（ランダム 12byte IV）で暗号化し、中継へは
   `{ idHash, iv, ciphertext }` だけを送ります。受け取り側は同じコードから同じ鍵を作って復号し、
   復号した設定は従来どおり項目ごとに検証してから `S` へ入れます（復号できなければエラー）。
2. **アーティファクト隔離の徹底**: `hello` への返事で、ルームのゲームではない通常のアーティファクトには
   `inRoom:false, me:"", roomCode:"", state:null, members:[], hasState:false` を返し、部屋情報を渡しません。
   部屋の `state` / `members` / `me` が届くのはルームのゲーム iframe だけです。
3. **共有ゲームの安全化**: ルームで `share_game` を受けたとき、**共有した本人以外**の画面では
   自動展開せず、確認バナー「〇〇さんがゲームを共有しました。[開く] [閉じる]」を出します。
   「開く」を押してからサンドボックスを読み込みます（「閉じる」を選んでもバーから後で開けます）。
4. **サンドボックスの CSP を強化**: `img-src` / `media-src` を `data: blob:` だけに絞り、
   外部 URL の画像を使った情報漏えい（画像ビーコン）経路を断ちました。SVG（data:）・canvas・Blob は従来どおり動きます。
5. `APP_VERSION = "6.5"`。

## v6.4 の変更（2026-12-14）— マルチチャット改修・時間/天気/ニュース/タイマー・生成カード・お気に入り

1. **マルチチャット**: 生成中でも「USERのみ」で発言できる（入力欄をロックしない）。送信ボタンは常に送信で、
   生成中だけ隣の**停止ボタン**（`#stop`、モノクロ線画の四角）が使える。入力欄の上に、入力欄から生えて見える
   **藍色の生成内容ボックス**（`#gen-dock`）を置き、`status` / `thinking` / 生成中の本文を表示。
   タップで展開・折りたたみ、展開中は `overflow-y:auto` でスクロール。ステータスは虹色グラデーション。
   生成元は**青**、他のメンバーが生成中は**灰色**のモヤモヤ（`#composer-mist`）が入力欄付近に出る。
2. **時間**: システムプロンプトに現在の日時・曜日・タイムゾーン・UTC を毎回入れる（`nowParts()`）。
3. **天気・ニュース**: 「天気」「気温」などを含む発言では中継の `/weather` を、「ニュース」「最新」などでは
   `/news` を先に取得して文脈に添え、チャットにカードを出す（`fetchWeatherData` / `fetchNewsData`）。
4. **タイマー**: ` ```timer ` ブロックを `#timer-bar` のカウントダウンにして、終了時にビープ・通知・
   `AndroidBridge.notifyDone`。「+1分」「リセット」「停止」つき。
5. **画像・動画生成**: ` ```image ` / ` ```video ` ブロックで生成カード（読み込み中 → 画像／動画＋ダウンロード）。
   設定「メディア生成（画像・動画）」に API URL・モデル・キーを保存。**未設定なら生成を呼ばず案内だけ**を出す。
6. **お気に入りモデル**: モデル一覧の ★ で登録・解除し、一覧の先頭に「お気に入り」グループとして固定。
   `localStorage` に保存し、ペアリングコードでも引き継ぐ。
7. **CSP**: `img-src 'self' data: blob: https:` / `media-src 'self' data: blob: https:`（生成物の表示用）。
   `APP_VERSION = "6.4"`。

## v6.3 の変更（2026-12-14）— 端末ペアリング

- 設定画面の「端末ペアリング」セクション（接続の下）を追加。
  - **発行**: 「ペアリングコードを発行」→ `POST {relay}/pair/create` に `{ settings: S, memories, version }` を送り、
    8 文字のコードを大きな等幅で表示。残り時間（5 分）のカウントダウン、「コードをコピー」、「メモリも一緒に渡す」。
  - **受け取り**: 「ペアリングコードで引き継ぐ」にコードを入れて「読み込む」→ `POST {relay}/pair/claim`。
    返ってきた設定は項目ごとに型・範囲・候補値を検証してから `S` に入れ、`saveSettings()` → `syncSettings()` /
    `syncOps()` / `renderMemoryList()` で即反映。メモリは重複を除いて追加（上限 100 件）。
  - **APK 向け案内**: `window.AndroidBridge` があり、設定が空（APIキーなし・既定URL・口調標準・メモリなし）のとき、
    上部に案内バー、設定内に案内文を表示。
- 入力は `I` `/` `O` `/` `0` `/` `1` を除いた 32 文字（`A-HJ-NP-Z2-9`）× 8 桁。ハイフン・空白・小文字は吸収。
- 失敗時は「期限切れ／すでに使われています」「試行回数が多すぎます（残り分数）」などを日本語で表示。
- バージョン表記 `v6.3`（`APP_VERSION`）。

## v6.2 の変更（2026-12-14）

- **生成トークンの「無制限」**: `S.predict === 0`（無制限）のとき `max_tokens: 32768` を送る
  （`UNLIMITED_MAX_TOKENS`）。これまでは送っておらず、モデル既定上限で思考だけで使い切っていた。
  設定のスライダーは 0〜32768（0 = 無制限）。中継 Worker 側に 16384 → 8192 のフォールバックあり。
- **GLM / MiniMax / Mistral 対策**: システムプロンプトに「思考にコードを書かず、すぐ出力する」指示を追加。
  `minimaxai/*` は「思考: 高」以外で `chat_template_kwargs.enable_thinking=false`、
  `mistralai/*` は `reasoning_effort`（low/medium/high）を設定の思考レベルに合わせて送る。
- **招待URL**: 入室中パネルに `?room=CODE` の表示と「URLをコピー」。起動時に `?room=` を読み、
  名前が保存済み（`qwenfree-v6-room-name-v1`）なら自動入室。入室後は `history.replaceState` でクエリを消す。
- **フィードバック**: 設定と AI 回答の下の「フィードバック」から、種類・本文・（任意で）直前の状態を送信。
  `POST {relay}/feedback` → Durable Object に保存。送信後は受付番号を表示。
- 入室中はヘッダーの部屋ボタンにコード先頭 4 文字のバッジを添える（アイコンは残す）。

## v6.1 の変更（2026-12-14）— ルームのマルチゲーム

ルームにいる全員が、同じアーティファクト（HTML）をその場で一緒に遊べる。

### 1. 「ルームで遊ぶ」ボタン（アーティファクトのヘッダー）

- `artifactButtons(isHtml)` が HTML アーティファクトにだけ
  `data-art="play"` のボタン（モノクロ線画 SVG のゲームパッド＋`ルームで遊ぶ`）を足す。
- 押すと `shareGameToRoom(id, title, code)` が `/room/:code/game` に
  `{ action: "share_game", id, title, code, host }` を送り、その HTML を
  **部屋の現在のゲーム**にする。未入室なら部屋モーダルを開いて案内し、
  入室した時点で自動的に共有する（`pendingArtifactShare`）。

### 2. ルームゲームのパネル（`#room-game-panel`）

- チャットの下・ルームバーの上に、ヘッダー（タイトル／ホスト／メンバー／
  `全画面`・`終了`・`閉じる`）と `sandbox="allow-scripts allow-forms allow-modals"` の
  iframe（`#room-game-frame` → `/artifact-sandbox.html`）。
- 誰かが共有したゲームは**全員の画面に自動で開く**（`applyGameSync`）。
  ゲーム中は 800ms、通常は 2 秒間隔で `/room/:code/game` を同期。
- `閉じる` は自分の画面だけ閉じ、`#room-game-bar` の「ゲームを開く」で戻せる。
  `終了` は確認のうえ `clear_game` を送り、全員の画面から消す。

### 3. `window.QwenRoom` ブリッジ（`public/artifact-sandbox.html`）

- アーティファクトの HTML が動き出す前に `window.QwenRoom` を用意する
  （`inRoom` / `me` / `roomCode` / `members()` / `getState()` / `setState()` /
  `send()` / `onUpdate()` / `onMessage()` / `onMembers()`）。
- すべて親への `postMessage`（`type: "qwenroom"`）で、親が `event.source` の一致・
  型・サイズ（state 64KB、payload 8KB）を検証してから中継する。
  ルームのゲーム iframe 以外からの `setState` / `send` は拒否する。
- HTML は **新しい文書からの `hello` を受けてから**渡す（読み込み前に送ると遷移で消える）。
  `document.open()` はブラウザによって window のリスナーも外すため、
  書き込み後に `bind()` で付け直す。
- `inRoom=false`（チャット内のふつうのアーティファクト）では、ゲーム側が
  「部屋に入って『ルームで遊ぶ』を押すと、みんなで遊べます」と案内できる。

### 4. システムプロンプト

- `roomGamePrompt()`: ルーム内では `window.QwenRoom` の API と同期の作法
  （盤面は `getState`/`setState`、着手は `send`/`onMessage`、外部ネットワーク禁止）まで、
  ルーム外では短い案内を出す。

### 5. そのほか

- `APP_VERSION = "6.1"`。`artifact-sandbox.html` に、描き込み前の状態を示す
  「準備しています」の一行を追加（真っ白な iframe を避ける）。

## v6.0 の変更（2026-12-13）

### 1. 究極精度モード（新機能）

「好みのイラストを探したい」のような漠然とした要望から、**いちばん好みのもの**を
1つ見つけ出すための対話モード。

- **トグル**: コンポーザーの「検索」の隣に `#op-precision`（照準のモノクロ線画 SVG ＋
  `究極精度`）。オンで青 `#93a5e8`。状態は `localStorage`（`precisionOn`）に保存。
- **AI への指示**: `systemPrompt()` に `precisionPrompt()` を追加。短い質問＋
  ` ```precision ` ブロック（JSON 1ブロックだけ）で 4〜6 択のタイルを出し、
  2〜4 ターンで絞り込んだら、または「結論を見る」で、具体的な提案（作風・ジャンル名、
  検索キーワード、画像生成プロンプト例、参考作品の方向性）を提示して完了する。
- **ブロック形式**:

  ````
  ```precision
  {"question":"どんなテイストが好みですか？","multi":true,"options":["リアル風","アニメ風","水彩・厚塗り風","ドット・レトロ風"],"allowDone":true}
  ```
  ````

- **タイル UI**: `renderPrecision()` が JSON をパースし、チャット内に角丸 2px・
  モノクロの選択タイル群を描画。タップで選択/解除（`multi` なら複数、`false` なら 1つ）。
  下部に「選んだ条件で次へ進む」と「今すぐこの条件で結論を見る」。押すと選択内容が
  `選択: …（この条件で次の絞り込みへ / この条件で結論を見る）` というユーザーメッセージ
  として自動送信され、次のステップへ進む。
- **安全側の扱い**: JSON が壊れている・`options` が空などのときはクラッシュせず、
  普通のコードブロックとして表示する。タイルは `esc()` で描画し、`on*=` は使わず
  イベント委譲（`data-pc-opt` / `data-pc-next` / `data-pc-done`）で動かす。

### 2. 自動モデル選択の修正

- 長文・コードで `moonshotai/kimi-k3.1-pro` を選んで上流 404 → 毎回「切替の通知」が
  出ていた問題を修正。`kimi-k3.1-pro` は一覧には出るが上流で 404 になるため
  `AUTO_BLOCKED` に入れ、自動選択では絶対に選ばない。
- 画像は `nvidia/nemotron-3.5-super-vl-120b-a12b`（VLM）、それ以外は
  `nvidia/nemotron-3-ultra-550b-a55b`。開始できないときの予備は
  `minimaxai/minimax-m3.1-flash`。

### 3. バージョン表記

- `APP_VERSION = "6.0"`。設定画面に `v6.0` と表示。

### 4. v6.0 に含めた以前の改善（開発中の内部版 7.0〜8.1）

- 送信直後は自分のメッセージを `#chat` の最上段に固定（`pinToTop()` ＋末尾スペーサー、
  返答がはみ出した分だけ追従、手動スクロールで解除）。
- ヘッダー右上をモノクロ線画 SVG 記号に統一（履歴・新規・消去・部屋・設定）。
- モデルの「自動選択（auto）」、検索トグル（虫眼鏡＋`検索`、ON で緑）、
  思考レベルの `思考: 中` 表記、マイクを送信ボタン左の円形ボタンに。
- 起動時の挨拶を時間帯（朝/昼/夕方/夜）で切り替える多言語表示。
- 送信メッセージのレイアウトを揺らさないよう、スターターチップは廃止。

## 機能

- Default API（中継 Worker）既定・API キー空なら中継のキー
- モデル一覧取得・選択、思考レベル（なし/低/中/高）＋重要度判別、temperature / top_p / ctx /
  max tokens / repeat_penalty、口調プリセット
- SSE ストリーミング＋思考過程（`reasoning_content` / Ollama `thinking`）の折りたたみ
- Markdown（見出し・表・コード・引用・タスクリスト）、コードコピー、
  `chart`、`artifact:html` / `artifact:svg`、`precision`（選択タイル）
- 複数スレッド（`localStorage` 自動保存・切替・削除・新規）
- 画像/動画/テキスト添付、ローカルメモリ、マルチユーザー部屋、読み上げ

## セキュリティ

アプリ本体（`index.html` ほか）:

```
default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:;
font-src 'self';
connect-src 'self' https://qwenfree-relay.natlium0000.workers.dev https://www.bing.com https://html.duckduckgo.com https://api.github.com https:;
object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```

- インライン `<style>` / `<script>` / `style=` / `on*=` は 0 件。JS が付ける `style` 属性は
  挨拶のフォントと入力欄の高さだけ。
- `X-Content-Type-Options: nosniff` / `X-Frame-Options: DENY` / `Referrer-Policy: no-referrer` /
  `Permissions-Policy: camera=(), microphone=(), geolocation=()` /
  `Strict-Transport-Security` / `Cache-Control: no-store`。
- `/artifact-sandbox.html` だけは専用 CSP（`script-src 'unsafe-inline'; style-src 'unsafe-inline';
  connect-src 'none'`、`frame-ancestors https://room-chat.natlium0000.workers.dev`）。
  iframe は `sandbox="allow-scripts allow-forms allow-modals"`（`allow-same-origin` なし）。

## デプロイ

```sh
export PATH="/workspace/.devtools/node-v26.15.0-linux-x64/bin:$PATH"
cd web            # このリポジトリでは web/（作業環境では qwenfree-site/）
CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" ./node_modules/.bin/wrangler deploy
curl -sI https://room-chat.natlium0000.workers.dev | grep -Ei "content-security|cache-control"
```

`wrangler.jsonc` の `account_id` はデプロイ先の識別子（秘密情報ではない）。
API トークンは環境変数 `CLOUDFLARE_API_TOKEN` から渡し、リポジトリには置かない。
