# THIRD PARTY NOTICES — QwenFree v6.8 のカスタムスキル（proto-type）

QwenFree v6.8 には、`web/public/skills.js` に同梱した 6 本のカスタムスキル
（`debug-lite` / `game-forge` / `mono-ui` / `read-url` / `room-game` / `security-check`）が入っています。
これらは下記の公開リポジトリのスキル（Agent Skills / `SKILL.md` 形式）を**参考に、QwenFree の
アーティファクト実行環境（`sandbox="allow-scripts"`・外部ネットワーク禁止・1枚の HTML）向けに
日本語で書き直した**ものです。原文のコピーではありません。

- 変更点（Apache-2.0 第 4 条 (b)）: 日本語化、対象環境（QwenFree のアーティファクト／中継 Worker）に合わせた
  制約・手順・出力形式の追記、ゲーム／UI のトーン（黒背景・細線・角丸 2px・絵文字なし）への統一、
  1 本あたり 0.6〜1.4KB への圧縮。ファイル名は `web/public/skills.js` 内の `id` に対応します。
- 各上流スキルの著作権は上流の作者に帰属します。ライセンス本文は `licenses/Apache-2.0.txt` と
  `licenses/MIT.txt` に同梱しています。

## スキルごとの出典

| QwenFree のスキル | 参考にした上流 | 上流のパス | ライセンス |
| --- | --- | --- | --- |
| `game-forge` | [gamedev-skills/awesome-gamedev-agent-skills](https://github.com/gamedev-skills/awesome-gamedev-agent-skills) / [anthropics/skills](https://github.com/anthropics/skills) | `skills/workflows/game-loop`, `skills/workflows/prototype-fast` / `skills/web-artifacts-builder` | Apache-2.0 |
| `room-game` | [anthropics/skills](https://github.com/anthropics/skills) | `skills/web-artifacts-builder`（＋QwenFree 自身の `window.QwenRoom` API 仕様） | Apache-2.0 |
| `debug-lite` | [obra/superpowers](https://github.com/obra/superpowers) | `skills/systematic-debugging` | MIT |
| `mono-ui` | [anthropics/skills](https://github.com/anthropics/skills) | `skills/frontend-design`, `skills/canvas-design` | Apache-2.0 |
| `read-url` | [replynodes/replynodes-agent-skills](https://github.com/replynodes/replynodes-agent-skills) | `skills/url-to-markdown`（取得処理そのものは QwenFree の中継 Worker `relay/src/readurl.ts` で独自実装。外部サービスの API は使いません） | MIT |
| `security-check` | [openai/skills](https://github.com/openai/skills) | `skills/.curated/security-best-practices` | Apache-2.0 |

補足:

- `anthropics/skills` はリポジトリ全体の LICENSE を持たず、スキルごとの `LICENSE.txt`（Apache License 2.0）で
  配布されています（`skills/frontend-design/LICENSE.txt` などで確認）。
- `openai/skills` もスキルごとの `LICENSE.txt`（Apache License 2.0）です
  （`skills/.curated/security-best-practices/LICENSE.txt`）。
- `obra/superpowers` はリポジトリ全体が MIT ライセンスです。
- `gamedev-skills/awesome-gamedev-agent-skills` はリポジトリ全体が Apache-2.0 で、`NOTICE` に次の記載があります
  （Apache-2.0 第 4 条 (d) により転載します）:

```
awesome-gamedev-agent-skills
Copyright 2026 Abhishek Barali and the awesome-gamedev-agent-skills contributors

This product is licensed under the Apache License, Version 2.0 (see LICENSE).

All skills in this repository are original works. They were authored from primary
documentation (engine and framework docs, language references, and platform
specifications). Third-party sources and other skill collections were studied for
general patterns only; no text or code was copied from them.

Game engine, framework, and platform names referenced in this repository
(including but not limited to Godot, Unity, Unreal Engine, Phaser, PixiJS,
three.js, Babylon.js, Bevy, GameMaker, LÖVE, and MonoGame) are trademarks of
their respective owners and are used for identification and descriptive purposes
only. Their use does not imply any affiliation with or endorsement by those owners.
```

## 同梱していないもの

- 上流リポジトリのコード・スクリプト・テンプレート・画像は同梱していません（スキル本文の趣旨だけを
  日本語で書き直しています）。
- `read-url` に対応する中継 Worker の `GET /read-url` は QwenFree の独自実装です
  （SSRF 対策・本文抽出を自前で行い、上流のホステッド API には送信しません）。
