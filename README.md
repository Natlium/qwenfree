# QwenFree

ローカルLLMやOpenAI互換APIとチャットできる、黒基調のシンプルなチャットアプリ。
単一HTML（`index.html`）が本体で、Android版はそれをそのままWebViewで表示します。

## 特徴

- Ollama形式（自宅PCのQwen等）とOpenAI互換形式（NVIDIA NIM等）の両対応
- 思考ステータスの要約表示（「〇〇を検索しています。。」等）と折りたたみ詳細
- 検索モード（送信前にWeb検索し、結果を要約して回答。出典アイコンログ付き）
- 思考レベル（なし／低／中／高）、モデル選択、温度・top_p等の細かい調整
- 起動時にAIが問いかける一文を生成
- 設定内の「更新を確認」でGitHub Releasesの最新版をチェック

## 使い方

### Android

[Releases](https://github.com/Natlium/qwenfree/releases) から `QwenFree.apk` をダウンロードしてインストールしてください。

### ブラウザ

`index.html` をブラウザで開くだけで使えます。

### 接続先の設定例

設定画面で接続先URL・APIキー・モデル名を入力します。

| 接続先 | URL | API形式 | モデル例 |
| --- | --- | --- | --- |
| 自宅PCのOllama（プロキシ経由） | `https://your-host.example.com` | Ollama | `qwen3.5:9b` |
| NVIDIA NIM | `https://integrate.api.nvidia.com/v1` | OpenAI互換 | `minimaxai/minimax-m3.1-flash` |

APIキーは端末内（localStorage）にのみ保存されます。

## ビルド（Android）

Gradleを使わず、aapt2 + javac + d8 + apksigner でビルドします。

```bash
export ANDROID_SDK_ROOT=/path/to/android-sdk
export KEYSTORE=/path/to/your.keystore
export KEYSTORE_PASS=your-password
cd android
bash build.sh
```

ビルド時にリポジトリ直下の `index.html` が `android/assets/index.html` へ同期されます。

## ライセンス

未定（個人プロジェクト）。
