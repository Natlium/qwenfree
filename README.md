# QwenFree（v6.0）

ローカルLLM / OpenAI互換APIで動く、黒基調のチャットアプリ。
**v6.0 から、Web 版は Cloudflare Workers（静的アセット＋セキュリティヘッダー）＋中継 Worker の
2 本立て**になり、ソースは `web/` と `relay/` に分かれています。
Android 版は **v6.0 から Web 版（`https://room-chat.natlium0000.workers.dev/`）を WebView で開く構成**
になりました（同じ画面・同じ機能）。APK は GitHub Actions が自動でビルドします。

- Web 版（v6.0）: <https://room-chat.natlium0000.workers.dev>
- 中継 Worker: <https://qwenfree-relay.natlium0000.workers.dev>

## ディレクトリ構成

| パス | 中身 | デプロイ |
| --- | --- | --- |
| `web/` | **最新 v6.0 の Web アプリ本体**（`public/` の HTML/CSS/JS ＋ `src/index.ts` ＋ `wrangler.jsonc`） | Worker `room-chat` |
| `relay/` | **最新の中継 Worker**（NVIDIA NIM へのプロキシ＋`/search`＋部屋API。`src/index.ts` / `room.ts` / `search.ts`） | Worker `qwenfree-relay` |
| `android/` | Android WebView アプリ（v6.0 / aapt2 + javac + d8 + apksigner でビルド） | GitHub Actions（APK） |
| `index.html` | v5.5 の単一HTML（旧版。Android 版はもう読みません。下記参照） | — |
| `relay-worker.js` | v5.5 の単一ファイル中継 Worker（旧版。現在は `relay/` を使用） | — |

各ディレクトリの詳細は [`web/README.md`](web/README.md) と [`relay/README.md`](relay/README.md)。

### `index.html` / `relay-worker.js` の扱い（重要）

- **Android 版 v6.0 は `https://room-chat.natlium0000.workers.dev/` を直接開きます**
  （`MainActivity` の `HOME_URL`）。Web 版と同じ v6.0 の画面（究極精度・自動モデル選択など）が
  そのまま入り、更新は Worker のデプロイだけで反映されます。
- `android/build.sh` はリポジトリ直下の `index.html` があれば `assets/index.html` に同梱しますが、
  **任意**です（無くてもビルドは通り、`assets/` が空でもエラーになりません）。
  `index.html` は v5.5 の旧単一HTML として参照用に残しています。
- WebView 側は `file://` を使わないので、`setAllowFileAccess(false)` /
  `setAllowUniversalAccessFromFileURLs(false)` にしてあります。`room-chat` の URL と
  `about:` / `data:` / `blob:` はアプリ内、それ以外の外部 URL は外部ブラウザで開きます。
- 読み上げ・生成中の継続・完了通知は WebView の `AndroidBridge`
  （`setGenerating` / `notifyDone` / `getVoices` / `setVoice` / `speak` / `stopSpeak` /
  `startVoiceInput`）経由で行います（`web/public/app.js` 側で連携）。
- `relay-worker.js` は v5.5 の旧中継（CORS `*`・部屋データは Worker メモリ）です。現在の
  中継は `relay/`（Origin 制限・レート制限・Durable Object）を使います。参照用に残しています。

## v6.0 のポイント

1. **究極精度モード**: コンポーザーの「検索」の隣の「究極精度」トグルをオンにすると、
   AI が短い質問＋選択タイル（4〜6択）で好みを絞り込み、「選んだ条件で次へ進む」／
   「今すぐこの条件で結論を見る」で 2〜4 ターンのうちに、いちばん好みのもの（作風・ジャンル名、
   検索キーワード、画像生成プロンプト例、参考作品の方向性）を提示します。
   タイルは ```precision ブロックの JSON をアプリ側が安全にパースして描画します。
2. **自動モデル選択の修正**: 上流で 404 になる `moonshotai/kimi-k3.1-pro` を自動選択から除外し、
   通常は `nvidia/nemotron-3-ultra-550b-a55b`、画像は
   `nvidia/nemotron-3.5-super-vl-120b-a12b`、予備は `minimaxai/minimax-m3.1-flash`。
   長文・コードのたびに出ていた「モデル切替」の通知は出なくなります。
3. **バージョン表記 `v6.0`**（設定画面の「このアプリ」）。
4. 開発中の内部版 7.0〜8.1 の改善も v6.0 に含みます：送信直後に自分のメッセージを最上段へ固定、
   ヘッダーの記号アイコン化、検索トグル、円形マイクボタン、時間帯で変わる挨拶、など。
5. **Android 版 v6.0**（`versionCode 45` / `versionName 6.0`）: `room-chat` を WebView で開く構成に
   変わり、Web 版と同じ v6.0 の画面に。`file://` 特権を外し、GitHub Actions で APK を自動ビルド。

## 使い方

### ブラウザ

<https://room-chat.natlium0000.workers.dev> を開くだけ。接続先は既定で中継 Worker（`/v1`）。

### Android

Android 版 v6.0（`versionCode 45` / `versionName 6.0`）は、Web 版 v6.0 を WebView で開く
アプリです。**GitHub Actions（`.github/workflows/android-apk.yml`）が `main` への push ごとに
APK を自動ビルド**し、Artifact `QwenFree-v6.0.apk` として残します。

1. GitHub の **Actions** タブ → **Android APK** → 最新の実行を開く
   （直接の URL は `https://github.com/Natlium/qwenfree/actions/workflows/android-apk.yml`）
2. **Artifacts** から **QwenFree-v6.0.apk** をダウンロード（中身は `QwenFree.apk`）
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

## セキュリティ（v6.0 Web 版）

- アプリ本体の CSP は `default-src 'self'; script-src 'self'; style-src 'self'` で、
  インライン `<style>` / `<script>` / `style=` / `on*=` は 0 件。
- `X-Frame-Options: DENY`、`nosniff`、`Referrer-Policy: no-referrer`、HSTS、`no-store`。
- 中継 Worker は許可 Origin のみ（`room-chat` / `qwenfree-spin`）、IP レート制限、
  上流 URL 固定（SSRF 対策）、キーはクライアントへ渡さない。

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
`android/QwenFree.apk` を `QwenFree-v6.0.apk` という Artifact 名でアップロードします。

## ライセンス

未定（個人プロジェクト）。
