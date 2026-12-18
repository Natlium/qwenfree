# qwenfree-relay

QwenFree 用の中継 Worker。OpenAI 互換の上流（2026-12-15 から TokenHarbor＋Groq、2026-12-17 に Gemini を追加）へのプロキシと、
QwenFree のマルチユーザー部屋 API（Durable Object）を提供する。

- 公開URL: <https://qwenfree-relay.natlium0000.workers.dev>
- アカウント: `natlium0000@gmail.com` / `81388252d39702d48c6d814521694544`

## エンドポイント

| メソッド | パス | 内容 |
| --- | --- | --- |
| GET | `/v1/models` | TokenHarbor `<UPSTREAM_BASE>/models`（既定 `https://tokenharbor.ai/v1/models`）と Groq `https://api.groq.com/openai/v1/models` の一覧を統合して返す（`Promise.allSettled`。Groq はチャット可能なモデルだけを `groq/<ID>` で付加）。`GEMINI_API_KEY` があれば Gemini の無料 4 モデルを `gemini/<ID>` で付加 |
| POST | `/v1/chat/completions` | `model` が `lv50-alpha`（表示名 `Lv50+α`）なら図書館 v2＋チャンク思考＋思考内コードの複写・連結（`[[S1]]…[[/S1]]` → `[[1]]` 即時展開）、`Lv50` なら図書館 v2＋チャンク思考、`Lv30` なら図書館 v2 処理（後述）、`qwenfree-turbo` なら turbo 処理、`groq/` で始まる場合は Groq へ、`gemini/` で始まる場合は Google AI Studio へ、それ以外は `<UPSTREAM_BASE>/chat/completions` へ中継（SSE `stream:true` 透過） |
| GET | `/search?q=...`（POST `{ q }` も可） | Web 検索。`{ query, source, count, results: [{ title, url, snippet, source }] }` |
| GET | `/weather?q=地名` | 天気（Open-Meteo 固定上流）。`{ query, place, current, hourly, daily }`。見つからないときは 404 |
| GET | `/news?q=検索語` | ニュース見出し。`{ query, source, count, matched, items: [{ title, url, source, published }] }` |
| GET | `/read-url?url=...` | **v6.8**。ページを取得して読みやすい本文テキストを返す。`{ url, final_url, title, text, chars, truncated, content_type, redirects }`。SSRF 対策（http/https・80/443・`user:pass@` 不可・localhost/内部名/プライベート IP/DNS(DoH) 解決後の検査・リダイレクト各ホップ検証・2MB・20 秒・10 回/分）。実装は `src/readurl.ts` |
| GET/POST | `/room/:code/messages` | `{ messages: [{ name, text, at }] }` / `{ ok: true }` |
| GET/POST | `/room/:code/memory` | `{ memory: string[] }` / `{ ok: true }`（`{add}` / `{remove:index}`） |
| GET/POST | `/room/:code/presence` | `{ members: {...} }` / `{ ok: true }` |
| GET | `/room/:code/game[?since=N&sv=V]` | `{ game, stateVersion, state?, events, lastSeq, members }`（`sv` が現行版と同じなら `state` は省く。`?code=1` でゲームの HTML も返す） |
| POST | `/room/:code/game` | `{ action }`: `share_game` `{id,title,code,host}` / `set_state` `{state}` / `send_event` `{payload,from}` / `clear_game` |
| POST | `/feedback` | フィードバックの保存。`{ kind: bug\|request\|ui\|model, body, context? }` → `{ ok, id, count }`（Durable Object `FeedbackBox`。保存は最大 1000 件） |
| GET | `/feedback/list?limit=N` | **管理者専用**。`Authorization: Bearer <FEEDBACK_ADMIN_TOKEN>` の一致だけで許可（Origin 不要・CORS なし）。新しい順に `{ ok, count, limit, items: [{ id, at, kind, body, country, context }] }`。未設定・不一致は 401 |
| POST | `/pair/create` | 設定ペアリングの預かり。`{ idHash, iv, ciphertext }` → `{ ok, expiresAt, expiresIn }`（Durable Object `PairBox`。暗号文 40KB まで）。平文の `settings` / `memories` / `code` は **400 で拒否** |
| POST | `/pair/claim` | 暗号文の引き換え。`{ idHash }` → `{ ok, iv, ciphertext, expiresAt }`。**1 回だけ**・期限 5 分。`404`（見つからない/使用済み）/ `410`（期限切れ）/ `429`（ロック） |

## v6.10 の変更（2026-12-17）— Gemini（Google AI Studio）の無料モデルを標準に統合

- 上流に Google AI Studio（`https://generativelanguage.googleapis.com/v1beta/openai`）を追加。URL は定数
  `GEMINI_UPSTREAM_BASE` に固定（SSRF 防止）。キーは `wrangler secret put GEMINI_API_KEY`。
- 一覧に出すのは **2026-12-17 に実際に 200 と日本語応答を確認した無料 4 モデルだけ**（`gemini/<ID>` で返し、
  `provider: "gemini"` / `upstream_id` / `description` を添える）。
  - `gemini/gemini-4-hydrogen` … 思考つきの主力（3〜23 秒）
  - `gemini/gemini-3-flash-preview` … 思考つきのバランス型（4〜5 秒）
  - `gemini/gemini-3.5-flash-lite` … 最新の軽量（1 秒台）
  - `gemini/gemini-3.1-flash-lite` … 安定版の軽量（1 秒台）
  - 一覧から外したもの: `gemini-4-neon` / `gemini-4-carbon`（無料枠の上限が 0 で 429）、
    `gemma-4-31b-it` / `gemma-4-26b-a4b-it` / `gemini-3.5-flash` / `gemini-3.6-flash`（503 が続く）、
    `gemini-3.8-flash`（503 が多く 1 回 69 秒）、`gemini-flash-latest`（50〜78 秒・1 回 120 秒で無応答）、
    `gemini-4-argon`（404・新規利用終了）。
- チャット時は `gemini/`（と念のため `models/`）を外した ID で Google へ転送。**使えるのは一覧の 4 件だけ**に
  制限する（サーバーのキーで有料の大型モデルを呼ばせないため）。キーはサーバーの `GEMINI_API_KEY` だけで、
  クライアントの Bearer（TokenHarbor 用）は渡さない。
- パラメータの調整（実測した 400 の回避）: `chat_template_kwargs` は `Unknown name` で 400 になるので削除、
  `reasoning_effort` は `low` / `medium` / `high` のみ受け付け `none` は 400 なので `low` に寄せる、
  `max_tokens` が 2048 未満だと思考だけで枠を使い切り本文が空（実測: 200 で content 空・`finish_reason=length`）
  になるため下限 2048 を設ける。ストリーミング（SSE）はそのまま透過する。
- 429 は「無料枠の上限に達しました（1 分あたりの回数・トークン量）」と日本語で返し、`Retry-After: 30` を添える。

## v6.10 の変更（2026-12-17）— 429 / 402 の自動一時停止（クールダウン）と自動逃がし

- **クールダウン**: 上流が 429 / 402 を返したら、`Retry-After`（秒数 or HTTP 日付）→ エラー文の
  `try again in 5.5s` / `1h2m30s` / `30秒後` → 既定値（429 は 60 秒・402 は 30 分）の順で回復までの秒数を決め、
  **プロバイダ＋上流モデル単位**（`tokenharbor:<ID>` / `groq:<ID>` / `gemini:<ID>` / `orcarouter:<ID>`）で
  メモリに覚える。下限 5 秒・上限 24 時間。期限は延びる方向にだけ更新する（短い再試行で長い停止を消さない）。
  メモリは isolate ごとなので、端末側（`localStorage`）にも同じ期限を持たせて表示と自動選択を支える。
- **自動逃がし**: `qwenfree-turbo` / `auto` / `Lv50+α` / `Lv50` / `Lv30` / 通常モデルのどれでも、主モデルが停止中なら上流を叩かず、
  生きている実用モデルへ順に逃がして回答する。優先順は
  **Groq `openai/gpt-oss-120b` → `gemini/gemini-3.5-flash-lite` → `gemini/gemini-4-hydrogen` →
  `gemini/gemini-3-flash-preview` → `gemini/gemini-3.1-flash-lite` → TokenHarbor `deepseek-v4.1-flash:free` →
  OrcaRouter**（主モデルと同じルート・停止中・キー未設定のものは除く。1 リクエストで最大 3 候補）。
  Lv30 は図書館 v2 の層、turbo は骨格ルールを付けたまま逃がす。画像つきの入力は gpt-oss が受け付けないので
  Groq を候補から外す。逃がし先の 4xx は「そのモデルが受け付けない」だけなので次の候補へ進む。
- **レスポンス**: 逃がしたときは `X-QwenFree-Fallback-Model`（答えたモデル）と `X-QwenFree-Fallback-From`
  （要求されたモデル）、停止したモデルは `X-QwenFree-Paused: <ID>|<429\|402>|<残り秒>,…` を返す。
  `GET /v1/models` は停止中のモデルに `cooldown_until`（ISO）/ `cooldown_reason` / `cooldown_seconds_left` /
  `cooldown_status` を付ける。`qwenfree-turbo` は gpt-oss-120b と 20b の両方が止まっているときだけ停止扱い。
- **CORS**: ブラウザから読めるよう `Access-Control-Expose-Headers` に上記のヘッダーと `Retry-After` を追加。
  中継自身の回数制限（IP 単位）の 429 には `X-QwenFree-Limit: relay` を付け、モデルの停止と区別する。

## v6.10 の変更（2026-12-18）— 仮想モデル `Lv50+α`（思考内コードの複写・連結）

`Lv50` を残したまま追加した上位モデル。ID は `lv50-alpha`、表示名は `Lv50+α`。

- `GET /v1/models` の**先頭**に `lv50-alpha`（`name` / `display_name`: `Lv50+α`、`provider: "orcarouter"`、`upstream_id` 付き）を足す。
  次に `Lv50`、`Lv30`、`qwenfree-turbo` の順。
- `POST /v1/chat/completions` で `model === "lv50-alpha"`（表示名 `Lv50+α` も受理）のとき（`src/lv50alpha.ts`）:
  1. 層は `Lv50` の図書館 v2 の棚＋チャンク思考に、**思考内コードの複写・連結ルール**を足したもの。
     思考で `[[S1]]...[[/S1]]`、`[[S2]]...[[/S2]]` のように保存し、本文では `[[1]]`、`[[2]]` の参照タグで展開される。
  2. 上流・パラメータ・タイムアウト・429 自動逃がしは `Lv30` / `Lv50` と同じ（OrcaRouter、クールダウン共有）。
  3. **ストリーム展開**（`relayLv50Alpha`）: `reasoning_content` / `reasoning` のチャンクから
     `[[S(\d+)]]...[[/S\1]]` を抽出して `Map` に保持し、`content` の `[[(\d+)]]` を対応スニペットへ置換して流す。
     チャンク境界・SSE 行境界・タグ途中の分割をバッファリングで処理し、未知番号はそのまま出力、未閉じタグでも止まらない。
     非ストリーム JSON（`message.content`）も同じ規則で展開する。
     スニペット状態は choice ごとに分離する。キーは明示 `index` が非負整数（`Number.isInteger(raw) && raw >= 0`）なら `i:<index>`、
     無ければ（負数・小数・非数値も含む）配列添字で `pos:<添字>`（衝突しない）。`choiceIndexFromKey` も `i:` キーの非負整数だけを index として扱う。
     保持する choice 状態は `MAX_CHOICE_STATES`（8 個）までで、超えた新規 choice は状態を作らずスニペット保存・展開もせず素通しする。
     `finish()` / 残りバッファの flush も choice ごと（`i:` キーは数値 `index` を付け、`pos:` キーは `index` を付けない）。
     展開は 1 choice 状態あたり `MAX_EXPANSIONS`（256 回）・`MAX_EXPANDED_CHARS`（500,000 文字）まで、
     さらに応答全体（全 choice 合計）でも共有予算 `MAX_TOTAL_EXPANSIONS`（512 回）・`MAX_TOTAL_EXPANDED_CHARS`（1,000,000 文字）まで。
     上限を超えた参照タグは展開せずタグのまま流し（ストリームは止めない）、`stats.suppressedRefs` に数える。
  4. ヘッダーは `X-QwenFree-Lv50Alpha` / `X-QwenFree-Lv50Alpha-Shelf`（CORS の Expose-Headers にも追加）。
- **通常チャットの DeepSeek 系モデルにも自動適用**: 仮想モデル以外で `model` に `deepseek` を含む ID
  （例: `deepseek-v4-flash:free`・`deepseek-v4.1-flash:free`・`deepseek-r1-0528`・`deepseek-v3.2`・`deepseek-v4-pro`）のときも、
  上と同じ Lv50+α 強化（図書館 v2 の棚 ＋ チャンク思考 ＋ `[[S1]]` 複写・連結の System 注入、SSE / JSON の `[[1]]` 展開、
  429 / 402 時の 5 API 自動逃がし）を自動で行う。
  - 二重注入防止: System に `[Skills (proto-type)]` / `[Skill body]` がある（proto-type スキル）ときは強化しない。
    すでに図書館 v2 / チャンク思考の層があるときは注入せず展開だけ行う。
  - 判別用ヘッダー: `X-QwenFree-Enhanced: lv50-alpha`（CORS の Expose-Headers にも追加）と `X-QwenFree-Lv50Alpha-Shelf`（注入時）。
- テスト: `test/lv50alpha.test.mjs`（42 件）・`test/relay-integration.test.mjs`（5 件）・`test/deepseek-enhance.test.mjs`（6 件）。`node --test test/` で実行（計 53 件）。

## v6.10 の変更（2026-12-18）— 仮想モデル `Lv50`（図書館 v2 ＋ チャンク思考）

2026-12-17 のチャンク思考（あ行方式・思考の中でだけ短縮ラベルを使う）の計測結果を、`Lv30` の図書館 v2 基盤に重ねた上位モデル。

- `GET /v1/models` の**先頭**に `Lv50` を足す（`owned_by: "qwenfree"`・`provider: "orcarouter"`・`upstream_id` 付き）。
- `POST /v1/chat/completions` で `model === "Lv50"` のとき（`src/lv50.ts`）:
  1. 棚の判定と共通規約・棚（`ui` / `dev` / `game` / `daily`）は `Lv30` と同じ（`buildLibraryLayer` を共用）。
  2. 棚の後ろに**チャンク思考**の節を足す。思考の中だけ短縮ラベル（`[API-SIG]` など）を並べて確認し、
     短縮記号・メタラベル・チェックリストは最終出力（本文・HTML・コード・コメント）に一切書かない。
  3. 上流・パラメータ・タイムアウトは `Lv30` と同じ（OrcaRouter `deepseek/deepseek-v4.1-flash-1214-free`、
     コード生成は `medium`・32,768、日常会話は `low`・4,096）。
  4. 429 / 402 / 5xx の自動逃がしも同じ。クールダウンは `provider+model` 単位なので `Lv30` と共有。
  5. ヘッダーは `X-QwenFree-Lv50` / `X-QwenFree-Lv50-Shelf`、逃がしは `X-QwenFree-Fallback-*` / `X-QwenFree-Paused`。

## v6.9 の変更（2026-12-17）— 仮想モデル `Lv30`

2026-12-17 の AI図書館 v2（`library/`・`work/library-bench/report.md`）を中継に凝縮して持つ仮想モデル。
上流は OrcaRouter。フロントからは普通のモデル ID として見え、中継が棚を選んで System に足す。

- `GET /v1/models` の**先頭**に `Lv30` を足す（`owned_by: "qwenfree"`・`provider: "orcarouter"`・`upstream_id` 付き）。
- `POST /v1/chat/completions` で `model === "Lv30"` のとき（`src/lv30.ts`）:
  1. **棚の判定**: 最後のユーザー発言から `daily`（既定）/ `ui` / `dev` / `game` を選ぶ。
     ゲームは題材＋作らせる意図、UI は画面・デザイン語＋作らせる意図か 1枚HTML の指定、開発はバグ・監査・コードの文脈。
  2. **層の注入**: 共通規約（仕様優先・葛藤は3行で打ち切り）＋選んだ棚を、アプリの System（先頭の system メッセージ）の
     末尾に足す。ゲームの骨格は `TURBO_GAME_RULES` を共用。`daily` は見出し語・箇条書きを禁止し、口調を優先する。
  3. **上流**: `https://api.orcarouter.ai/v1` の `deepseek/deepseek-v4.1-flash-1214-free`。
     キーは Worker シークレット **`ORCAROUTER_API_KEY`**（`wrangler secret put ORCAROUTER_API_KEY`）。
     `chat_template_kwargs` は削って送る。
  4. **パラメータ**: コード生成は `reasoning_effort: "medium"`・`max_tokens` 32,768、日常会話は `"low"`・4,096。
     エラーは 429（OrcaRouter の上限）・401/402/403（キー拒否）・5xx を日本語で返す。
  5. **ヘッダー**: `X-QwenFree-Lv30`（`orcarouter:<model>` / `timeout` / `unavailable`）と
     `X-QwenFree-Lv30-Shelf`（`daily` / `ui` / `dev` / `game`）。秘密情報は含めない。
- `TURBO_GAME_RULES` は `Lv30` のゲーム棚でも使うため、両方の処理から参照する。

## v6.9 の変更（2026-12-16）— 仮想モデル `qwenfree-turbo`

Groq の爆速モデルと、DeepSeek 長期対戦 Gen 1 で蒸留した「鉄板骨格」を中継側で合体させた仮想モデル。
フロントからは普通のモデル ID として見え、中継が裏で振り分ける。

- `GET /v1/models` の**先頭**に `qwenfree-turbo` を足す（`owned_by: "qwenfree"`、`upstream_id` と `fallback_id` 付き）。
  標準（Default API）のフロントは `:free`・`groq/`・この 1 件だけを一覧に出す。
- `POST /v1/chat/completions` で `model === "qwenfree-turbo"`（`proto-type::` が付いたまま届いても可）のとき:
  1. **意図の判定**: 最後のユーザー発言に「ゲーム/パズル/1枚HTML」の題材＋作らせる意図があれば生成モード。
  2. **生成モード**: `downloads/deepseek-evolution/gen1/skill-distilled.md`・`memory-distilled.md` を
     重複なく削った最小限の英語骨格（`TURBO_GAME_RULES`。統一キー表・rAF の停止条件・再開ボタン・モノクロ 1 枚 HTML・
     思考 5 行まで・予算 8〜12KB）を System の末尾に足す。`game-forge` スキル本文が既に入っていれば足さない。
  3. **モデル**: 生成は `openai/gpt-oss-120b`、短く軽い入力は `openai/gpt-oss-20b`。`reasoning_effort: "low"`（爆速の要）。
     `max_tokens` は 4096（生成は 8192）に抑え、Groq 無料枠の 8K TPM を守る。
  4. **言語**: 生成以外でも System に 1 行だけ「ユーザーの言語（日本語）で答える」を足す（gpt-oss は英語に流れやすい）。
  5. **フォールバック**: Groq が 429 / 413 / 400 / 5xx・応答ヘッダー 12 秒タイムアウト・画像つき入力・キー未設定のいずれかなら、
     TokenHarbor の `deepseek-v4.1-flash:free` へ同じ内容（骨格込み）で自動フォールバックする。
     ストリーミングは 1 バイトも流していない間の失敗ならフォールバックに差し替え、流した後の切断は終了の合図だけ送る。
- どちらで返したかは応答ヘッダー `X-QwenFree-Turbo`（`groq:<model>` / `fallback:<model>`）に残す。秘密情報は含めない。
- パラメータの自動再試行は `postChatWithRetry` に切り出して通常モデルと共有（挙動は従来どおり）。

## v6.8 の変更（2026-12-16）— `/read-url` を追加

- `GET /read-url?url=...`（SSRF 対策済み）を追加。詳細は上の表と `src/readurl.ts` の冒頭コメント。
- レート制限の枠を追加（`RATE_READ_URL` = 10 回/分、`RateBox` の `scope: "readurl"`）。

## v6.7 の変更（2026-12-15）— 標準 API に Groq を統合（TokenHarbor と併用）

- 上流に Groq（`https://api.groq.com/openai/v1`）を追加。URL は定数 `GROQ_UPSTREAM_BASE` に固定（SSRF 防止）。
  API キーは Worker シークレット **`GROQ_API_KEY`**（`wrangler secret put GROQ_API_KEY`）。
  サーバーのキーを優先し、未設定のときだけクライアントの Bearer を使う。
- `GET /v1/models` は TokenHarbor と Groq を `Promise.allSettled` で並列取得して統合（片方が落ちてももう片方を返す。
  両方とも取れないときだけエラーで、TokenHarbor 側のメッセージを優先）。
- Groq のモデルは `id: "groq/" + <ID>` で返し、`upstream_id` と `provider: "groq"` を添える（`owned_by` などの元の項目は維持）。
  `output_modalities` が text 以外のもの、および `whisper` / `orpheus` / `prompt-guard` / `safeguard` などの非チャット系は除外。
  2026-12-15 時点で 4 件（`openai/gpt-oss-120b` / `openai/gpt-oss-20b` / `qwen/qwen3.8-27b` / `allam-2-7b`）。
- チャット時は `groq/` 接頭辞を外した ID で Groq へ転送。`chat_template_kwargs` は Groq が 400 を返すので送らない。
- **パラメータ自動リトライ**: `max_tokens` 上限超過（400/422）はエラー文の上限値で 1 回やり直し、
  読めないときは `MAX_TOKEN_FALLBACKS`（32768 → 16384 → 8192 → 4096 → 2048）で下げる。
  未対応パラメータ（`reasoning_effort` など）は項目名を取り出して外してやり直す（最大 5 回）。
  Groq の 429 は待ち時間の目安を添えた日本語の案内（`Retry-After` 付き）。

## v6.7 の変更（2026-12-15）— フィードバック上限と閲覧API・GETレート制限

- **`FeedbackBox` に件数上限**（`MAX_FEEDBACK = 1000`）。超過分は古い行から削除し、スパムでストレージが肥大化しません。
- **管理者用 `GET /feedback/list` を追加**。`wrangler secret put FEEDBACK_ADMIN_TOKEN` で設定した値と
  `Authorization: Bearer ...` を、両方を SHA-256 にしてから XOR で比べる定数時間比較で検証します
  （先頭一致位置の時間差が出ない）。未設定・不一致はどちらも同じ 401。
  管理スクリプト（curl 等）から叩けるよう、この経路だけ Origin 完全一致を要求しません。CORS ヘッダーは付けません。
  `?limit=` は既定 200・上限 1000、IP 30/分。
- **`GET /room/:code/{messages,memory,presence,game}` にレート制限**（`RateBox`、1IP 240回/分）。
  アプリは 2 秒ごとに 3 本読むので 1 クライアント 90 回/分。背面タブはブラウザがタイマーを絞るため通常利用では当たりません。

## v6.5 の変更（2026-12-14）— ゼロ知識ペアリング・レート制限の DO 集約

- **ペアリングを完全ゼロ知識化**: 8 文字コードも暗号鍵もクライアント（ブラウザ）が作ります。
  `idHash = SHA-256("qwenfree-pair-id:" + code)`、暗号鍵 = `SHA-256("qwenfree-pair-key:" + code)` から導出した
  AES-GCM 256bit 鍵。設定＋メモリの JSON を AES-GCM（ランダム 12byte IV）で暗号化し、
  `/pair/create` には `{ idHash, iv, ciphertext }` だけが届きます。サーバーはコード文字列・暗号鍵・平文を
  **受け取らず、保存もしません**。`PairBox` は `idHash` をキーに暗号文だけを 5 分・1 回限りで預かり、
  `/pair/claim` は同じ暗号文を返して即削除します（復号は受け取った端末の鍵）。
  平文らしき項目（`settings` / `memories` / `code`）を含むリクエストは 400、ボディ 64KB・暗号文 44K 文字まで。
  同じ IP の 5 回失敗で 10 分ロック（IP はハッシュのみ）は従来どおりです。
- **レート制限を Durable Object に集約**: メモリ上の `Map`（Worker インスタンス単位で、拠点をまたぐと
  実効値が何倍にもなる）をやめ、新規 DO **`RateBox`**（SQLite、migration `v4`）に
  `(scope, ip ハッシュ)` の固定窓カウンタを持たせました。Cloudflare の複数エッジ拠点・複数インスタンスを
  またいでも同じ 1 つのカウンタで数えるので、`/v1/chat/completions` 20/分・`/v1/models` 60/分・
  `/search` 20/分・`/weather` 20/分・`/news` 15/分・`/feedback` 6/分・`/pair/create` 10/分・
  `/pair/claim` 15/分・ルーム書き込み 120/分・ゲーム書き込み 240/分 が拠点によらず厳格に効きます。
  DO が一時的に使えないときだけ、控えめなローカル制限にフォールバックします。
- `max_tokens: 32768` の方針（v6.2）はそのまま維持しています。

## v6.4 の変更（2026-12-14）— 天気・ニュース・生成中の本文共有

- **`GET /weather?q=地名`** を追加。上流は **Open-Meteo**（`geocoding-api.open-meteo.com` で地名検索 →
  `api.open-meteo.com/v1/forecast` で現在・12 時間・7 日分）に固定し、API キーは不要です。
  地名は 1〜80 文字、IP 20/分。日本語の県名・主要都市・主要な海外都市は固定の対応表で英語名に寄せてから検索します。
  返すのは地点・現在の天気（気温・体感・湿度・降水・風・天気コードの日本語説明）・時間別・日別だけで、
  上流の生データはそのまま返しません。
- **`GET /news?q=検索語`** を追加。NHK の RSS（トップ＋分野 8 本）を先に取得して見出しを検索語で絞り、
  合う見出しが無いときだけ Google News RSS / Bing ニュース RSS を 2.5 秒の待ち時間で試します。
  返すのは見出し・`https` の URL・配信元・日時だけ（`matched` は検索語に合ったか）。
  XML は DOMParser を使わず、長さ制限つきの安全な抽出で `<item>` だけを読み、タグとエンティティを落とします。
  IP 15/分。
- **`/room/:code/presence` に `text` を追加**（生成中の本文の抜粋、最大 1200 字）。既存の部屋のテーブルにも
  `ALTER TABLE` で後から列を足すので、古い部屋がそのまま使えます。アプリはこれで、生成中のメンバーの
  入力欄上に「思考」と「生成中の本文」をリアルタイム表示します。

## v6.3 の変更（2026-12-14）— 設定ペアリング

- **`POST /pair/create`**: アプリの設定 JSON（24KB まで）を Durable Object `PairBox`（SQLite、
  migration `v3`）に **5 分だけ**預け、8 文字のコードを返します。返すのはコードと期限だけで、設定は返しません。
- **`POST /pair/claim`**: コードを 1 回だけ引き換えて `{ settings, memories, version }` を返し、同時に削除。
  コードは `I`/`O`/`0`/`1` を除く 32 文字 × 8 桁（約 40 bit、`crypto.getRandomValues` を `& 31` で使うので偏りなし）。
- **安全性**: コードは **SHA-256 のハッシュだけ**を保存。IP もハッシュ（先頭 32 文字）のみ。許可 Origin 必須、
  レート制限は発行 10/分・読み取り 15/分。同じ IP が **5 回失敗すると 10 分ロック**（`429` + `Retry-After`）。
  期限切れは発行・読み取りのたびに掃除し、全体 500 件を超えたら古いものから削除します。
- レスポンスは `Cache-Control: no-store`。設定に API キーが含まれるため、値は一切ログに出しません。

## v6.2 の変更（2026-12-14）

- **`max_tokens` の自動フォールバック**: `/v1/chat/completions` で上流が `400`/`422` を返し、
  その本文が `max_tokens` 超過を示す場合は **16384 → 8192** に下げて自動で再試行します
  （アプリは無制限時に 32768 を送るため、モデル側の上限が変わっても本文が切れない）。
- **`POST /feedback` を追加**: 種類（`bug` / `request` / `ui` / `model`）と本文 1〜4000 字、
  ボディ 16KB まで。IP 6 回/分のレート制限。Durable Object `FeedbackBox`（SQLite）に保存し、
  受付番号（UUID）と累計件数を返します。IP アドレスは保存せず、国だけを残します。
- `wrangler.jsonc` に `FEEDBACK_GLOBAL`（`FeedbackBox`）と migration `v2` を追加。

## セキュリティ

- 許可 Origin は `https://room-chat.natlium0000.workers.dev` と
  `https://qwenfree-spin.natlium0000.workers.dev` の 2 つ。いずれかと完全一致した場合のみ
  その Origin を `Access-Control-Allow-Origin` に返し、Origin 不一致・Origin 無しは 403。
- 上流 URL はコード上で固定（リクエスト入力から URL を受け付けない = SSRF 防止）。
  差し替えは `wrangler.jsonc` の `vars.UPSTREAM_BASE`（または定数 `DEFAULT_UPSTREAM_BASE`）だけで、
  Groq は定数 `GROQ_UPSTREAM_BASE` のみ（環境変数でも差し替えない）。
- 認証: クライアントの `Authorization: Bearer ...` があればそれを、無ければ Worker シークレット
  `DEFAULT_API_KEY`（旧 `NVIDIA_API_KEY` もフォールバック）を上流へ送る。
  `groq/` のモデルは `GROQ_API_KEY` を優先し、未設定のときだけクライアントの Bearer を使う。
- 上流が `402 balance_zero`（プラン・残高なし）を返したときは、英語の生メッセージではなく
  「無料モデル（:free）に変えるか残高を追加してください」と日本語で返す。
- IP（`CF-Connecting-IP`）単位のレート制限は **Durable Object `RateBox`** に集約（v6.5）:
  `/v1/chat/completions` 20/分、`/v1/models` 60/分、`/search` 20/分、`/weather` 20/分、`/news` 15/分、
  `/feedback` 6/分、`/pair/create` 10/分、`/pair/claim` 15/分、ルーム書き込み 120/分、
  ルームゲームの書き込み 240/分（さらに DO 側でメッセージ 30/分/部屋/IP）。ゲームの GET 同期は数えない。
  IP は SHA-256 の先頭 32 文字で数え、アドレスそのものは保存しない。
- `/search`: クエリは制御文字を除いて整形し 1〜200 文字（超過 400）。上流は固定で
  DuckDuckGo HTML（`https://html.duckduckgo.com/html/`）→ Wikipedia 検索 API（ja/en）→
  DuckDuckGo Instant Answer の順（DuckDuckGo と Wikipedia は並行取得し、結果のあった方を採用）。
  リクエストから URL を受け付けない（SSRF 防止）。返すのはタイトル・`http(s)` の URL・
  スニペット（最大 8 件）だけで、HTML はそのまま返さない。
- ボディサイズ: API 2MB（超過 413）、ルーム 32KB、ルームゲーム 240KB。JSON バリデーション。
- ルームコード `/^[A-HJ-NP-Z2-9]{8,12}$/`。名前 24 文字、メッセージ 4000 文字・履歴 200 件、
  メモリ 200 文字・50 件。無操作 30 分で Alarm が部屋データを削除（ゲーム・状態・イベントも削除）。
- ゲーム（v6.1）: HTML 200KB まで、共有状態 64KB（版番号 `stateVersion` は `set_state` ごとに +1）、
  イベントは直近 60 件（`seq` 連番、`?since=` で差分）。`{action}` 以外は 400、
  ゲームが無いときの `set_state` / `send_event` は 409。
- 全レスポンスに `X-Content-Type-Options: nosniff` / `Cache-Control: no-store` /
  `Referrer-Policy: no-referrer` / `X-Frame-Options: DENY`。
- エラー時は内部情報・スタックトレース・キーを返さない。

## デプロイ

```sh
export PATH="/workspace/.devtools/node-v26.15.0-linux-x64/bin:$PATH"
cd /workspace/qwenfree-relay
CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" ./node_modules/.bin/wrangler deploy
printf '%s' "$DEFAULT_API_KEY" | CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" ./node_modules/.bin/wrangler secret put DEFAULT_API_KEY
printf '%s' "$GROQ_API_KEY" | CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" ./node_modules/.bin/wrangler secret put GROQ_API_KEY
```

`node_modules` は `/workspace/cloudflare-room-chat/node_modules` へのシンボリックリンク（wrangler 共用）。
