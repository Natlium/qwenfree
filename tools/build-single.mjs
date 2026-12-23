// QwenFree ~Local 単一HTMLビルダー。web/public の4ファイルを1枚にまとめて index.html（リポジトリ直下）を出す。
// 使い方: node tools/build-single.mjs
import { readFileSync, writeFileSync } from "node:fs";

const read = (p) => readFileSync(p, "utf8");

const css = read("web/public/style.css");
const page = read("web/public/index.html");
const skills = read("web/public/skills.js").trimEnd();
const app = read("web/public/app.js").trimEnd();
const sandbox = read("web/public/artifact-sandbox.html");

/* page の head と body を分解 */
const headM = page.match(/<head>([\s\S]*?)<\/head>/);
const bodyM = page.match(/<body>([\s\S]*?)<\/body>/);
if (!headM || !bodyM) throw new Error("web/public/index.html の構造が読めません");

/* head: <link rel="stylesheet"> を外して、代わりに style.css をインラインで入れる */
const head = headM[1].replace(/^\n/, "").replace(/^[ \t]*<link rel="stylesheet"[^\n]*>\n/m, "");

/* body: 末尾の <script src> 2行を外す（あとで中身をインラインで入れる） */
const body = bodyM[1].replace(/^\n/, "").replace(/^[ \t]*<script src="\/skills.js"><\/script>\n?[ \t]*<script src="\/app.js"><\/script>\n?/m, "");

/* blob URL 用のサンドボックス文書。script 要素の中に埋め込むので "</" を "<\/" に退避する */
const sandboxLiteral = JSON.stringify(sandbox).replace(/<\//g, "<\\/");
const sandboxScript = [
  "<script>",
  "/* 単一HTML版: アーティファクト用サンドボックス文書を blob URL で用意する。",
  "   文書の本文は web/public/artifact-sandbox.html と同じ（tools/build-single.mjs で埋め込む）。 */",
  "(function () {",
  "  try {",
  '    window.QF_SANDBOX_URL = URL.createObjectURL(new Blob([' + sandboxLiteral + "], { type: 'text/html' }));",
  "  } catch (e) { /* blob が使えない環境ではサンドボックス表示だけ諦める */ }",
  "})();",
  "</script>",
].join("\n");

const out = [
  "<!doctype html>",
  '<html lang="ja">',
  "<head>",
  head.trimEnd(),
  "<style>",
  css.trimEnd(),
  "</style>",
  "<!-- 単一HTML版 QwenFree ~Local (v6.10.3-local): style.css / skills.js / app.js / artifact-sandbox.html を1枚に同梱 -->",
  "",
  "<body>",
  body.trimEnd(),
  "",
  sandboxScript,
  "<script>",
  skills,
  "</script>",
  "<script>",
  app,
  "</script>",
  "</body>",
  "</html>",
  "",
].join("\n");

writeFileSync("index.html", out);
console.log("index.html:", out.length, "bytes,", out.split("\n").length, "lines");
