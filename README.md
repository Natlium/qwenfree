# QwenFree（v6.4）

ローカルLLM / OpenAI互換APIで動く、黒基調のチャットアプリ。
**v6.0 から、Web 版は Cloudflare Workers（静的アセット＋セキュリティヘッダー）＋中継 Worker の
2 本立て**になり、ソースは `web/` と `relay/` に分かれています。
Android 版は **v6.0 から Web 版（`https://room-chat.natlium0000.workers.dev/`）を WebView で開く構成**
になりました（同じ画面・同じ機能）。APK は GitHub Actions が自動でビルドします。

- Web 版（v6.4）: <https://room-chat.natlium0000.workers.dev>
- 中継 Worker: <https://qwenfree-relay.natlium0000.workers.dev>

## ディレクトリ構成

| パス | 中身 | デプロイ |
| --- | --- | --- |
| `web/` | **最新 v6.4 の Web アプリ本体**（`public/` の HTML/CSS/JS ＋ `src/index.ts` ＋ `wrangler.jsonc`） | Worker `room-chat` |
| `relay/` | **最新の中継 Worker**（NVIDIA NIM へのプロキシ＋`/search`＋部屋API＋`/feedback`＋`/pair/*`。`src/index.ts` / `room.ts` / `search.ts` / `feedback.ts` / `pair.ts`） | Worker `qwenfree-relay` |
| `android/` | Android WebView アプリ（v6.4 / aapt2 + javac + d8 + apksigner でビルド） | GitHub Actions（APK） |
| `index.html` | v6.4 の単一HTML（`web/public` を 1 枚にまとめたもの。Android の予備アセット） | — |
| `relay-worker.js` | v5.5 の単一ファイル中継 Worker（旧版。現在は `relay/` を使用） | — |

各ディレクトリの詳細は [`web/README.md`](web/README.md) と [`relay/README.md`](relay/README.md)。

### `index.html` / `relay-worker.js` の扱い（重要）

- **Android 版 v6.4 は `https://room-chat.natlium0000.workers.dev/` を直接開きます**
  （`MainActivity` の `HOME_URL`）。Web 版と同じ v6.4 の画面（端末ペアリング・招待URL・フィードバックなど）が
  そのまま入り、更新は Worker のデプロイだけで反映されます。
- `android/build.sh` はリポジトリ直下の `index.html` があれば `assets/index.html` に同梱しますが、
  **任意**です（無くてもビルドは通り、`assets/` が空でもエラーになりません）。
  直下の `index.html` は **v6.4 の単一HTML**（`web/public` の HTML/CSS/JS と
  `artifact-sandbox.html` を 1 枚にまとめたもの）で、オフライン時の予備として同梱されます。
- WebView 側は `file://` を使わないので、`setAllowFileAccess(false)` /
  `setAllowUniversalAccessFromFileURLs(false)` にしてあります。`room-chat` の URL と
  `about:` / `data:` / `blob:` はアプリ内、それ以外の外部 URL は外部ブラウザで開きます。
- 読み上げ・生成中の継続・完了通知は WebView の `AndroidBridge`
  （`setGenerating` / `notifyDone` / `getVoices` / `setVoice` / `speak` / `stopSpeak` /
  `startVoiceInput`）経由で行います（`web/public/app.js` 側で連携）。
- `relay-worker.js` は v5.5 の旧中継（CORS `*`・部屋データは Worker メモリ）です。現在の
  中継は `relay/`（Origin 制限・レート制限・Durable Object）を使います。参照用に残しています。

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

Android 版 v6.4（`versionCode 49` / `versionName 6.4`）は、Web 版 v6.4 を WebView で開く
アプリです。**GitHub Actions（`.github/workflows/android-apk.yml`）が `main` への push ごとに
APK を自動ビルド**し、Artifact `QwenFree-v6.4.apk` として残します。

1. GitHub の **Actions** タブ → **Android APK** → 最新の実行を開く
   （直接の URL は `https://github.com/Natlium/qwenfree/actions/workflows/android-apk.yml`）
2. **Artifacts** から **QwenFree-v6.4.apk** をダウンロード（中身は `QwenFree.apk`）
3. 端末で「提供元不明のアプリ」を許可してインストール

署名は、リポジトリのシークレット `ANDROID_KEYSTORE_BASE64`（キーストアの base64）と
`ANDROID_KEYSTORE_PASS` があればそれを使い、無ければ CI 内で作り直したビルド用キーストアで
署名します（その場合、APK の署名は実行ごとに変わります）。手動実行は Actions の
**Run workflow**（`workflow_dispatch`）から。

### 接続先の設定例

設定画面で接続先URL・APIキー・モデル名を入力します。

| 接続先 | URL | API形式 | モデル例 |
| --- | --- | --- | --- |
| QwenFree 中継（既定） | `https://qwenfree-relay.natlium0000.workers.dev/v1` | OpenAI互換 | `nvidia/nemotron-3-ultra-550b-a55b` |
| 自宅PCのOllama（プロキシ経由） | `https://your-host.example.com` | Ollama | `qwen3.5:9b` |
| NVIDIA NIM（直接） | `https://integrate.api.nvidia.com/v1` | OpenAI互換 | `minimaxai/minimax-m3.1-flash` |

API キーは端末内（`localStorage`）にのみ保存されます。

## デプロイ

```sh
# Web 版（Worker room-chat）
export PATH="/path/to/node/bin:$PATH"
cd web
CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" ./node_modules/.bin/wrangler deploy

# 中継 Worker（qwenfree-relay）— シークレット NVIDIA_API_KEY が必要
cd ../relay
CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" ./node_modules/.bin/wrangler deploy
```

`wrangler.jsonc` の `account_id` はデプロイ先の識別子（秘密情報ではありません）。
API トークンや NVIDIA のキーは環境変数／Worker シークレットで渡し、リポジトリには置きません。

## セキュリティ（v6.4 Web 版）

- アプリ本体の CSP は `default-src 'self'; script-src 'self'; style-src 'self'` で、
  インライン `<style>` / `<script>` / `style=` / `on*=` は 0 件。
- `X-Frame-Options: DENY`、`nosniff`、`Referrer-Policy: no-referrer`、HSTS、`no-store`。
- 中継 Worker は許可 Origin のみ（`room-chat` / `qwenfree-spin`）、IP レート制限、
  上流 URL 固定（SSRF 対策）、キーはクライアントへ渡さない。
- ルームゲーム（v6.1）は `sandbox="allow-scripts"` の iframe から `postMessage` で親に要求し、
  親が `event.source` の一致・型・サイズ（state 64KB / event 8KB）を検証してから
  `/room/:code/game` へ中継します。iframe は `connect-src 'none'` で外部と通信できません。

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
`android/QwenFree.apk` を `QwenFree-v6.4.apk` という Artifact 名でアップロードします。

## ライセンス

未定（個人プロジェクト）。
