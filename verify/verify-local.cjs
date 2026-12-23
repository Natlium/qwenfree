/* QwenFree ~Local 検証スクリプト（ヘッドレス Chromium / 無料API消費ゼロ）
   - /workspace/qwenfree-local/index.html（単一HTML）をローカルHTTP配信して検証
   - http://127.0.0.1:8080/v1/* はページ内 fetch モックで応答（実サーバー不要・外部API呼び出しなし）
   - PC 1440x900 / スマホ 390x844 で、プリセット・導入ガイド・モデルラインナップ・AI図書館・デュアル思考を確認
   - JS例外・CSP違反・横はみ出し 0 を確認し、スクショを /workspace/downloads/qwenfree-local/ へ保存
*/
const fs = require("fs");
const path = require("path");
const http = require("http");
const { chromium } = require("/workspace/work/ui-mock/pw/node_modules/playwright-core");

const EXE = "/workspace/work/ui-mock/pw/chs/chrome-headless-shell-linux64/chrome-headless-shell";
const LIBS = "/workspace/work/ui-mock/pw/sysroot/usr/lib/x86_64-linux-gnu:/workspace/work/ui-mock/pw/sysroot/lib/x86_64-linux-gnu";
const ROOT = "/workspace/qwenfree-local";
const OUT = "/workspace/downloads/qwenfree-local";
const jsonOut = path.join(OUT, "local-verify.json");

const results = [];
const ok = (name, cond, extra) => {
  results.push({ name, pass: !!cond, extra: extra === undefined ? "" : String(extra).slice(0, 900) });
  console.log((cond ? "PASS " : "FAIL ") + name + (extra !== undefined ? " :: " + String(extra).slice(0, 300) : ""));
};

const INIT = `(() => {
  window.__errs = []; window.__csp = []; window.__blocked = []; window.__reqs = []; window.__nextChunks = [];
  window.__githubCalls = []; window.__githubReleases = []; window.__githubFail = false;
  window.addEventListener("error", (e) => { window.__errs.push(String((e && e.message) || e)); });
  window.addEventListener("unhandledrejection", (e) => { window.__errs.push("rejection: " + String(e && e.reason)); });
  try { document.addEventListener("securitypolicyviolation", (e) => { window.__csp.push((e.violatedDirective || "") + " " + (e.blockedURI || "")); }); } catch (err) {}
  const realFetch = window.fetch.bind(window);
  const enc = new TextEncoder();
  const sse = (chunks) => {
    const stream = new ReadableStream({
      async start(controller) {
        for (const c of chunks) {
          if (c.delay) await new Promise((r) => setTimeout(r, c.delay));
          controller.enqueue(enc.encode(typeof c === "string" ? c : c.data));
        }
        controller.close();
      }
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
  };
  window.fetch = async function (input, init) {
    const u = String(input && input.url ? input.url : input);
    if (u.indexOf("http://127.0.0.1:8080/v1/models") === 0) {
      return new Response(JSON.stringify({ object: "list", data: [{ id: "local-model", object: "model" }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.indexOf("http://127.0.0.1:8080/v1/chat/completions") === 0) {
      let body = null;
      try { body = JSON.parse((init && init.body) || "{}"); } catch (e) {}
      const sys = body && Array.isArray(body.messages) ? String((body.messages[0] || {}).content || "") : "";
      if (sys.indexOf("QwenFreeというAIです") >= 0) {
        /* 起動挨拶は API 消費なしの固定レスポンス */
        const NL = String.fromCharCode(10);
        const g1 = "data: " + JSON.stringify({ id: "greet", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "ja: 今日は何を考えますか？" + NL }, finish_reason: null }] }) + NL + NL;
        const g2 = "data: " + JSON.stringify({ id: "greet", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + NL + NL;
        return sse([g1, g2, "data: [DONE]" + NL + NL]);
      }
      window.__reqs.push(body);
      return sse(window.__nextChunks || []);
    }
    if (u.indexOf("https://api.github.com/repos/Natlium/qwenfree/releases") === 0) {
      /* アプリ更新（GitHub Releases）のモック。実通信しない */
      window.__githubCalls.push(u);
      if (window.__githubFail) {
        return new Response(JSON.stringify({ message: "rate limit" }), { status: 403, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify(window.__githubReleases || []), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    window.__blocked.push(u);
    return new Response("blocked", { status: 503 });
  };
})();`;

const T2 = "JavaScriptで2つの矩形 a, b (x, y, w, h) が重なっているか判定する関数 isHit(a, b) を簡潔に書いて。";const PIN_MEMO = "- 固定する制約: 変数名は短く一貫させる\n- 事実: 矩形の当たり判定は AABB の式で書く";
const EXPECT_TERMUX_CMD = "mkdir -p ~/.termux && grep -qxF 'allow-external-apps = true' ~/.termux/termux.properties 2>/dev/null || echo 'allow-external-apps = true' >> ~/.termux/termux.properties; termux-reload-settings";

/* v6.10.3: window.QwenFreeTermux のモック（Android APK の JS ブリッジ相当）。実通信なし */
const TERMUX_MOCK_INIT = `(() => {
  window.__termuxMock = { installed: true, permission: true, online: true, calls: [], permCalls: 0, termuxOpens: 0 };
  window.QwenFreeTermux = {
    isAvailable() { return window.__termuxMock.installed; },
    hasPermission() { return window.__termuxMock.permission; },
    isOnline() { return window.__termuxMock.online; },
    getStatus() {
      const m = window.__termuxMock;
      return JSON.stringify({ termuxInstalled: m.installed, permissionGranted: m.permission, online: m.online, bridge: true });
    },
    openAppPermissions() { window.__termuxMock.permCalls += 1; },
    openTermux() { window.__termuxMock.termuxOpens += 1; },
    installModel(repo, quant, filename, url, startServer) {
      const m = window.__termuxMock;
      m.calls.push({ repo, quant, filename, url, startServer });
      return JSON.stringify({ ok: true, event: "started", filename, message: "Termux でバックグラウンド導入を開始しました。完了するとここに結果が表示されます。" });
    }
  };
})();`;

const chunk = (delta, finish) =>
  "data: " + JSON.stringify({ id: "mock", object: "chat.completion.chunk", choices: [{ index: 0, delta: delta || {}, finish_reason: finish || null }] }) + "\n\n";
const usageChunk = (usage) => "data: " + JSON.stringify({ id: "mock", object: "chat.completion.chunk", choices: [], usage }) + "\n\n";

/* 1回目: <memo> をチャンク境界跨ぎで返し、本文は isHit のコード */
const STREAM1 = [
  { delay: 60, data: chunk({ role: "assistant", content: "<me" }) },
  { delay: 50, data: chunk({ content: "mo>\n- 制約: 変数名は短く\n- 事実: AABB は矩形の重なり判定。\n</mem" }) },
  { delay: 50, data: chunk({ content: "o>\n```js\nfunction isHit(a, b) { return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y; }\n```" }) },
  { delay: 20, data: chunk({}, "stop") },
  { delay: 10, data: usageChunk({ prompt_tokens: 120, completion_tokens: 44, total_tokens: 164 }) },
  { delay: 10, data: "data: [DONE]\n\n" },
];
/* 2回目（固定中）: 自動抽出 <memo> が来ても固定メモで上書きしない */
const STREAM2 = [
  { delay: 50, data: chunk({ role: "assistant", content: "<memo>\n- 自動抽出: 上書きされてはいけない\n</memo>\n\n二回目の回答です。" }) },
  { delay: 20, data: chunk({}, "stop") },
  { delay: 10, data: "data: [DONE]\n\n" },
];
/* 3回目（固定解除・図書館 ON）: 自動抽出メモが再注入される */
const STREAM3 = [
  { delay: 50, data: chunk({ role: "assistant", content: "<memo>\n- 最新メモ3\n</memo>\n\n三回目の回答です。" }) },
  { delay: 20, data: chunk({}, "stop") },
  { delay: 10, data: "data: [DONE]\n\n" },
];
/* 4回目（図書館 OFF） */
const STREAM4 = [
  { delay: 40, data: chunk({ role: "assistant", content: "<memo>\n- 四回目のメモ\n</memo>\n\n四回目の回答です。" }) },
  { delay: 20, data: chunk({}, "stop") },
  { delay: 10, data: "data: [DONE]\n\n" },
];
/* v6.10.2: delta.content に <think> と <memo> が混在（チャンク境界跨ぎ）。ライブ表示確認用に末尾の停止を遅らせる */
const STREAM_THINK = [
  { delay: 40, data: chunk({ role: "assistant", content: "<thi" }) },
  { delay: 450, data: chunk({ content: "nk>思考中: まずは条件を整理する。<me" }) },
  { delay: 450, data: chunk({ content: "mo>重要メモ: 変数名は短く</me" }) },
  { delay: 450, data: chunk({ content: "mo>思考の続き。この方針で進める。</th" }) },
  { delay: 450, data: chunk({ content: "ink>本文です。" }) },
  { delay: 2200, data: chunk({}, "stop") },
  { delay: 10, data: usageChunk({ prompt_tokens: 80, completion_tokens: 30, total_tokens: 110 }) },
  { delay: 10, data: "data: [DONE]\n\n" },
];
/* v6.10.2: delta.reasoning_content に <memo> を混ぜた場合（本文は delta.content） */
const STREAM_REASONING = [
  { delay: 40, data: chunk({ role: "assistant", reasoning_content: "推論で考える。" }) },
  { delay: 450, data: chunk({ reasoning_content: "次の手順。<me" }) },
  { delay: 450, data: chunk({ reasoning_content: "mo>理由メモ: ここを強調</me" }) },
  { delay: 450, data: chunk({ reasoning_content: "mo>推論のまとめ。" }) },
  { delay: 450, data: chunk({ content: "推論の本文です。" }) },
  { delay: 520, data: chunk({ reasoning_content: "（補足の思考）" }) },
  { delay: 2400, data: chunk({}, "stop") },
  { delay: 10, data: "data: [DONE]\n\n" },
];
/* v6.10.2: 非推論モデル相当（思考トークンも <memo> も無い普通の本文だけ） */
const STREAM_PLAIN = [
  { delay: 40, data: chunk({ role: "assistant", content: "こんにちは、" }) },
  { delay: 60, data: chunk({ content: "本文だけの応答です。" }) },
  { delay: 20, data: chunk({}, "stop") },
  { delay: 10, data: "data: [DONE]\n\n" },
];

/* ---------- GitHub Releases モック（アプリ更新の検証用） ---------- */
const GH_API = "https://api.github.com/repos/Natlium/qwenfree/releases?per_page=20";
const REL_LOCAL_6103_CUR = {
  tag_name: "local-v6.10.3",
  name: "QwenFree ~Local v6.10.3（Termux裏ワンタップ導入・AI図書館・GitHub更新対応）",
  body: "QwenFree ~Local v6.10.3。AI図書館・ローカルデュアル思考・無検閱モデル7本・GitHub更新対応。",
  draft: false, prerelease: false,
  html_url: "https://github.com/Natlium/qwenfree/releases/tag/local-v6.10.3",
  assets: [
    { name: "QwenFree-Local.apk", browser_download_url: "https://github.com/Natlium/qwenfree/releases/download/local-v6.10.3/QwenFree-Local.apk" },
    { name: "QwenFree-Local.html", browser_download_url: "https://github.com/Natlium/qwenfree/releases/download/local-v6.10.3/QwenFree-Local.html" },
  ],
};
const REL_BODY_V611 = {
  tag_name: "v6.11",
  name: "QwenFree 本体 v6.11",
  body: "本体 QwenFree の更新（local-v* ではないので無視される）",
  draft: false, prerelease: false,
  html_url: "https://github.com/Natlium/qwenfree/releases/tag/v6.11",
  assets: [
    { name: "QwenFree-Local.apk", browser_download_url: "https://github.com/Natlium/qwenfree/releases/download/v6.11/QwenFree-Local.apk" },
  ],
};
const GH_APK_6104 = "https://github.com/Natlium/qwenfree/releases/download/local-v6.10.4/QwenFree-Local.apk";
const GH_HTML_6104 = "https://github.com/Natlium/qwenfree/releases/download/local-v6.10.4/QwenFree-Local.html";
const REL_LOCAL_6104 = {
  tag_name: "local-v6.10.4",
  name: "QwenFree ~Local v6.10.4（更新テスト）",
  body: "・GitHub 更新の修正\n<img src=x onerror=\"window.__xss=1\">\n・セキュリティ改善\n" + "あ".repeat(600),
  draft: false, prerelease: false,
  html_url: "https://github.com/Natlium/qwenfree/releases/tag/local-v6.10.4",
  assets: [
    { name: "QwenFree-Local.apk", browser_download_url: GH_APK_6104 },
    { name: "QwenFree-Local.html", browser_download_url: GH_HTML_6104 },
  ],
};
const REL_LOCAL_6105_DRAFT = {
  tag_name: "local-v6.10.5", name: "下書き（無視される）", body: "draft は無視", draft: true, prerelease: false,
  html_url: "https://github.com/Natlium/qwenfree/releases/tag/local-v6.10.5",
  assets: [{ name: "QwenFree-Local.apk", browser_download_url: "https://github.com/Natlium/qwenfree/releases/download/local-v6.10.5/QwenFree-Local.apk" }],
};

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const p = decodeURIComponent((req.url || "/").split("?")[0]);
      if (p === "/" || p === "/index.html" || p === "/QwenFree-Local.html") {
        const body = fs.readFileSync(path.join(ROOT, "index.html"));
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(body);
        return;
      }
      res.writeHead(404); res.end("not found");
      if (process.env.QF_DEBUG_REQ) console.log("SERVER_404", req.url);
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

async function setChunks(page, chunks) {
  await page.evaluate((c) => { window.__nextChunks = c; }, chunks);
}
async function readLastReq(page) {
  return await page.evaluate(() => { const a = window.__reqs || []; return a[a.length - 1] || null; });
}
async function waitWelcome(page) {
  await page.waitForFunction(() => {
    const t = document.querySelector("#status-text");
    return t && t.textContent.includes("接続OK");
  }, null, { timeout: 30000 });
  await page.waitForTimeout(450);
}
async function waitTilesDone(page, n) {
  await page.waitForFunction((count) => {
    const tiles = [...document.querySelectorAll("#chat .think")];
    return tiles.length >= count && tiles[count - 1].classList.contains("done");
  }, n, { timeout: 20000 });
  await page.waitForTimeout(300);
}
async function readLastTile(page) {
  return await page.evaluate(() => {
    const tiles = [...document.querySelectorAll("#chat .think")];
    const t = tiles[tiles.length - 1];
    if (!t) return null;
    const memoText = t.querySelector(".think-memo-text");
    const lock = t.querySelector(".memo-lock");
    const edit = t.querySelector(".memo-edit");
    const state = t.querySelector(".memo-state");
    const perf = t.querySelector(".think-perf");
    return {
      cls: t.className,
      memoText: memoText ? memoText.textContent : "",
      lockPressed: lock ? lock.getAttribute("aria-pressed") : null,
      lockLockedClass: lock ? lock.classList.contains("locked") : false,
      lockHasSvg: !!(lock && lock.querySelector("svg")),
      editHasSvg: !!(edit && edit.querySelector("svg")),
      stateHidden: state ? state.hidden : true,
      stateText: state ? state.textContent : "",
      perfText: perf ? perf.textContent : "",
      perfExact: perf ? perf.classList.contains("exact") : false,
    };
  });
}
async function readTileDetail(page) {
  return await page.evaluate(() => {
    const ts = [...document.querySelectorAll("#chat .think")];
    const t = ts[ts.length - 1];
    if (!t) return null;
    const q = (s) => t.querySelector(s);
    const mainMd = q(".think-main-md");
    const single = q(".think-single > div");
    const memo = q(".think-memo-text");
    const body = q(".think-body");
    const slotMain = q(".think-slot-main");
    const slotMemo = q(".think-slot-memo");
    const chev = q(".chev");
    const rectH = (el) => (el ? Math.round(el.getBoundingClientRect().height) : 0);
    return {
      cls: t.className, open: t.classList.contains("open"), done: t.classList.contains("done"), live: t.classList.contains("live"), dual: t.classList.contains("dual"),
      label: (q(".think-label") || {}).textContent || "",
      mainMdText: mainMd ? mainMd.textContent : "",
      singleText: single ? single.textContent : "",
      memoText: memo ? memo.textContent : "",
      chevHidden: chev ? chev.hidden : true,
      bodyH: rectH(body), slotMainH: rectH(slotMain), slotMemoH: rectH(slotMemo), mainH: rectH(mainMd), memoH: rectH(memo),
      tileText: t.textContent || "",
      hasTags: /<\s*\/?\s*(?:think|thought|memo)\b/i.test(t.textContent || ""),
      docSW: document.documentElement.scrollWidth, winW: window.innerWidth,
    };
  });
}
async function readLastBubble(page) {
  return await page.evaluate(() => {
    const b = [...document.querySelectorAll("#chat .row.ai .bubble")];
    return b.length ? b[b.length - 1].textContent : "";
  });
}
async function sendAndWait(page, text, stream, tileIndex) {
  await setChunks(page, stream);
  await page.fill("#input", text);
  await page.click("#send");
  await waitTilesDone(page, tileIndex);
  return await readLastReq(page);
}

/* ---------- アプリ更新（GitHub Releases 経由）の検証 ---------- */
async function verifyUpdater(page, ghRequests, label, report) {
  const setGh = async (releases, fail) => {
    await page.evaluate(({ releases, fail }) => { window.__githubReleases = releases; window.__githubFail = !!fail; }, { releases, fail: !!fail });
  };
  const clickCheck = async () => {
    await page.evaluate(() => document.getElementById("updater-check").click());
  };
  await page.evaluate(() => document.getElementById("updater-sec").scrollIntoView({ block: "start" }));
  await page.waitForTimeout(200);

  /* 現在バージョン表示・ボタン（SVG のみ・絵文字なし） */
  const initial = await page.evaluate(() => {
    const btn = document.getElementById("updater-check");
    const box = document.querySelector(".updater-box");
    return {
      current: document.getElementById("updater-current").textContent,
      btnLabel: document.getElementById("updater-check-label").textContent,
      btnSvg: !!btn.querySelector("svg"),
      status: document.getElementById("updater-status").textContent,
      detailHidden: document.getElementById("updater-detail").hidden,
      emoji: /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(box.textContent || ""),
      boxRight: Math.round(box.getBoundingClientRect().right),
      winW: window.innerWidth,
      boxSW: box.scrollWidth, boxCW: box.clientWidth,
    };
  });
  ok(label + ": アプリ更新セクションに現在バージョン v6.10.3-local と「更新を確認」ボタン（SVGのみ・絵文字なし・横はみ出しなし）",
    initial.current === "v6.10.3-local" && initial.btnLabel === "更新を確認" && initial.btnSvg && initial.status === "" && initial.detailHidden && !initial.emoji && initial.boxRight <= initial.winW + 1 && initial.boxSW <= initial.boxCW + 1,
    JSON.stringify(initial));

  /* ① 最新状態（local-v6.10.3 のみ） */
  await setGh([REL_LOCAL_6103_CUR], false);
  const beforeCalls = await page.evaluate(() => window.__githubCalls.length);
  await clickCheck();
  await page.waitForFunction(() => document.getElementById("updater-status").textContent.includes("最新バージョンです"), null, { timeout: 10000 });
  await page.waitForTimeout(200);
  const upToDate = await page.evaluate(() => ({
    status: document.getElementById("updater-status").textContent,
    statusOk: document.getElementById("updater-status").classList.contains("ok"),
    detailHidden: document.getElementById("updater-detail").hidden,
    calls: window.__githubCalls.length,
    lastUrl: window.__githubCalls[window.__githubCalls.length - 1],
    btnDisabled: document.getElementById("updater-check").disabled,
    btnLabel: document.getElementById("updater-check-label").textContent,
  }));
  ok(label + ": ① 最新状態（local-v6.10.3 のみ）→「最新バージョンです（local-v6.10.3）」・詳細は非表示・API URL 正・ボタン復帰",
    upToDate.status === "最新バージョンです（local-v6.10.3）" && upToDate.statusOk && upToDate.detailHidden && upToDate.calls === beforeCalls + 1 && upToDate.lastUrl === GH_API && !upToDate.btnDisabled && upToDate.btnLabel === "更新を確認",
    JSON.stringify(upToDate));

  /* ② 更新あり（local-v6.10.4 + 本体タグ v6.11 混在 + draft 6.10.4 混在） */
  await setGh([REL_BODY_V611, REL_LOCAL_6104, REL_LOCAL_6105_DRAFT, REL_LOCAL_6103_CUR], false);
  await clickCheck();
  await page.waitForFunction(() => document.getElementById("updater-status").textContent.includes("新しいバージョンがあります"), null, { timeout: 10000 });
  await page.waitForTimeout(250);
  const avail = await page.evaluate(() => {
    const detail = document.getElementById("updater-detail");
    const q = (s) => detail.querySelector(s);
    const link = (cls) => { const a = q("a." + cls); return a ? { href: a.getAttribute("href"), target: a.getAttribute("target"), rel: a.getAttribute("rel"), text: a.textContent.trim(), svg: !!a.querySelector("svg") } : null; };
    const box = document.querySelector(".updater-box");
    const actions = [...detail.querySelectorAll("a")];
    return {
      status: document.getElementById("updater-status").textContent,
      detailHidden: detail.hidden,
      newName: q(".updater-new") ? q(".updater-new").textContent : "",
      tag: q(".updater-tag") ? q(".updater-tag").textContent : "",
      notes: q(".updater-notes") ? q(".updater-notes").textContent : "",
      notesLen: q(".updater-notes") ? q(".updater-notes").textContent.length : 0,
      notesEnds: q(".updater-notes") ? q(".updater-notes").textContent.slice(-1) : "",
      imgCount: detail.querySelectorAll("img").length,
      xss: window.__xss === undefined ? null : window.__xss,
      apk: link("updater-apk"), html: link("updater-html"), page: link("updater-release-page"),
      emoji: /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(box.textContent || ""),
      boxRight: Math.round(box.getBoundingClientRect().right), winW: window.innerWidth, boxSW: box.scrollWidth, boxCW: box.clientWidth,
      detailRight: Math.round(detail.getBoundingClientRect().right),
      actionsRight: actions.length ? Math.max(...actions.map((a) => Math.round(a.getBoundingClientRect().right))) : 0,
    };
  });
  ok(label + ": ② 更新あり（local-v6.10.4・本体 v6.11 と draft を無視）→ 新バージョン名・更新メモ400字上限・XSSなし",
    avail.status === "新しいバージョンがあります（local-v6.10.4）" && !avail.detailHidden && avail.newName === "QwenFree ~Local v6.10.4（更新テスト）" && avail.tag === "local-v6.10.4" &&
    avail.notesLen === 401 && avail.notesEnds === "…" && avail.notes.includes("GitHub 更新の修正") && avail.notes.includes("<img src=x") && avail.imgCount === 0 && avail.xss === null && !avail.emoji,
    JSON.stringify({ status: avail.status, newName: avail.newName, notesLen: avail.notesLen, ends: avail.notesEnds, imgCount: avail.imgCount, xss: avail.xss, emoji: avail.emoji }));
  ok(label + ": ② APK・単一HTML・Release ページの3リンク（_blank・noopener noreferrer・SVGのみ・正しい URL）",
    avail.apk && avail.apk.href === GH_APK_6104 && avail.apk.target === "_blank" && avail.apk.rel === "noopener noreferrer" && avail.apk.text.includes("APK を更新ダウンロード") && avail.apk.svg &&
    avail.html && avail.html.href === GH_HTML_6104 && avail.html.target === "_blank" && avail.html.rel === "noopener noreferrer" && avail.html.text === "単一HTMLを開く" && avail.html.svg &&
    avail.page && avail.page.href === "https://github.com/Natlium/qwenfree/releases/tag/local-v6.10.4" && avail.page.target === "_blank" && avail.page.rel === "noopener noreferrer" && avail.page.text === "Release ページ" && avail.page.svg,
    JSON.stringify({ apk: avail.apk, html: avail.html, page: avail.page }));
  ok(label + ": ② 更新あり詳細でも横はみ出しなし（box/detail/リンクの右端が画面内）",
    avail.boxSW <= avail.boxCW + 1 && avail.boxRight <= avail.winW + 1 && avail.detailRight <= avail.winW + 1 && avail.actionsRight <= avail.winW + 1,
    JSON.stringify({ box: [avail.boxSW, avail.boxCW], boxRight: avail.boxRight, detailRight: avail.detailRight, actionsRight: avail.actionsRight, winW: avail.winW }));

  /* 遷移確認: APK リンクをクリック → 新しいタブで APK URL を開こうとする（github.com への通信は傍受・中断） */
  const beforeNav = ghRequests.length;
  const popupP = page.waitForEvent("popup", { timeout: 4000 }).catch(() => null);
  try { await page.click("#updater-detail a.updater-apk"); } catch (e) { console.log("UPDATER_CLICK_ERR", String(e).slice(0, 200)); }
  const popup = await popupP;
  if (popup) { try { await popup.waitForTimeout(400); } catch (e) {} }
  ok(label + ": ② 「APK を更新ダウンロード」クリックで QwenFree-Local.apk の URL が新しいタブで開かれる（傍受・中断）",
    !!popup && ghRequests.length >= beforeNav + 1 && ghRequests[beforeNav] === GH_APK_6104,
    JSON.stringify({ popup: !!popup, nav: ghRequests.slice(beforeNav) }));
  if (popup) { try { await popup.close(); } catch (e) {} }

  /* ③ 本体タグ v6.11 のみ混在 → 無視して local-v6.10.3 が最新扱い */
  await setGh([REL_BODY_V611, REL_LOCAL_6103_CUR], false);
  await clickCheck();
  await page.waitForFunction(() => document.getElementById("updater-status").textContent.includes("最新バージョンです"), null, { timeout: 10000 });
  await page.waitForTimeout(200);
  const ignoreBody = await page.evaluate(() => ({
    status: document.getElementById("updater-status").textContent,
    detailHidden: document.getElementById("updater-detail").hidden,
  }));
  ok(label + ": ③ 本体タグ v6.11 が混在しても無視され、local-v6.10.3 が最新（詳細非表示）",
    ignoreBody.status === "最新バージョンです（local-v6.10.3）" && ignoreBody.detailHidden,
    JSON.stringify(ignoreBody));

  /* ④ 通信失敗（HTTP 403）→ 分かりやすいエラー表示・再試行可能 → 再試行で更新ありへ回復 */
  await setGh([REL_LOCAL_6103_CUR], true);
  await clickCheck();
  await page.waitForFunction(() => document.getElementById("updater-status").textContent.includes("更新情報を取得できませんでした"), null, { timeout: 10000 });
  await page.waitForTimeout(150);
  const failState = await page.evaluate(() => ({
    status: document.getElementById("updater-status").textContent,
    isErr: document.getElementById("updater-status").classList.contains("err"),
    btnDisabled: document.getElementById("updater-check").disabled,
    btnLabel: document.getElementById("updater-check-label").textContent,
  }));
  await setGh([REL_BODY_V611, REL_LOCAL_6104, REL_LOCAL_6103_CUR], false);
  await clickCheck();
  await page.waitForFunction(() => document.getElementById("updater-status").textContent.includes("新しいバージョンがあります"), null, { timeout: 10000 });
  await page.waitForTimeout(250);
  const retry = await page.evaluate(() => ({
    status: document.getElementById("updater-status").textContent,
    detailHidden: document.getElementById("updater-detail").hidden,
  }));
  ok(label + ": ④ 通信失敗時は分かりやすいエラー表示・ボタン復帰（再試行可能）→ 再試行で更新あり表示へ回復",
    failState.status.includes("更新情報を取得できませんでした") && failState.isErr && !failState.btnDisabled && failState.btnLabel === "更新を確認" &&
    retry.status === "新しいバージョンがあります（local-v6.10.4）" && !retry.detailHidden,
    JSON.stringify({ failState, retry }));

  report.updater = Object.assign(report.updater || {}, {
    [label]: { initial, upToDate, avail: { status: avail.status, newName: avail.newName, notesLen: avail.notesLen, apk: avail.apk, html: avail.html, page: avail.page }, ignoreBody, failState, retry },
  });

  /* 更新あり状態のままスクリーンショット用にスクロール */
  await page.evaluate(() => document.getElementById("updater-sec").scrollIntoView({ block: "start" }));
  await page.waitForTimeout(300);
}

async function verifyPc(browser, url, report) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(url).origin });
  await ctx.addInitScript(INIT);
  /* GGUF 直 DL リンクの検証用: Hugging Face への遷移は傍受して中断（外部通信しない） */
  const dlRequests = [];
  await ctx.route("https://huggingface.co/**", (route) => { dlRequests.push(route.request().url()); route.abort(); });
  const ghRequests = [];
  await ctx.route("https://github.com/**", (route) => { ghRequests.push(route.request().url()); route.abort(); });
  const consoleErrors = [];
  const page = await ctx.newPage();
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => consoleErrors.push("pageerror: " + String(e)));
  await page.goto(url, { waitUntil: "load", timeout: 45000 });
  await waitWelcome(page);

  const head = await page.evaluate(() => ({
    title: document.title,
    brand: document.querySelector(".brand .logo") ? document.querySelector(".brand .logo").textContent.replace(/\s+/g, " ").trim() : "",
    status: (document.getElementById("status-text") || {}).textContent || "",
  }));
  ok("PC: 起動・タイトル/ブランドが QwenFree ~Local、接続OK（local-model）",
    head.title === "QwenFree ~Local" && head.brand.includes("QwenFree") && head.brand.includes("~Local") && head.status.includes("接続OK") && head.status.includes("local-model"),
    JSON.stringify(head));

  const toggles = await page.evaluate(() => {
    const g = (id) => document.getElementById(id);
    const lib = g("op-library"), dual = g("op-dual");
    const emoji = (s) => /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(s || "");
    return {
      libHidden: lib.hidden, libPressed: lib.getAttribute("aria-pressed"), libText: lib.textContent.replace(/\s+/g, " ").trim(), libSvg: !!lib.querySelector("svg"), libEmoji: emoji(lib.textContent),
      dualHidden: dual.hidden, dualPressed: dual.getAttribute("aria-pressed"), dualSvg: !!dual.querySelector("svg"),
    };
  });
  ok("PC: コンポーザーに「図書館」「デュアル」トグルが表示（ON・SVGのみ・絵文字なし）",
    !toggles.libHidden && !toggles.dualHidden && toggles.libPressed === "true" && toggles.dualPressed === "true" && toggles.libSvg && toggles.dualSvg && !toggles.libEmoji && toggles.libText.includes("図書館") && toggles.libText.includes("ON"),
    JSON.stringify(toggles));

  /* 設定シート: プリセット・導入ガイド・ラインナップ */
  await page.click("#settings-btn");
  await page.waitForSelector("#settings-panel:not([hidden])", { timeout: 8000 });
  await page.waitForTimeout(300);
  const pre = await page.evaluate(() => ({
    url: document.getElementById("s-url").value,
    model: document.getElementById("s-model-text").value,
    apikey: document.getElementById("s-apikey").value,
    guideOpen: document.getElementById("llama-guide").open,
    termux: document.getElementById("guide-cmd-termux").textContent,
    setup: document.getElementById("guide-cmd-termux-setup").textContent,
    setupNote: document.getElementById("guide-termux-setup-note").textContent,
    pc: document.getElementById("guide-cmd-pc").textContent,
    note: document.getElementById("guide-note").textContent,
  }));
  ok("PC: 設定にローカル llama-server の既定値（URL 127.0.0.1:8080/v1・モデル local-model・APIキー空）",
    pre.url === "http://127.0.0.1:8080/v1" && pre.model === "local-model" && pre.apikey === "",
    JSON.stringify({ url: pre.url, model: pre.model, apikey: pre.apikey }));
  ok("PC: 導入ガイドに Termux / PC の起動コマンド例が表示される",
    pre.guideOpen && pre.termux.includes("pkg install llama-cpp") && pre.termux.includes("llama-server -hf mradermacher/Qwen2.5-1.5B-Instruct-abliterated-i1-GGUF:IQ2_XXS --host 127.0.0.1 --port 8080 -t 4 -fa 1") && pre.pc.includes("-m Qwen2.5-1.5B-Instruct-abliterated.i1-IQ2_XXS.gguf") && pre.pc.includes("--host 127.0.0.1 --port 8080 -t 4 -fa 1") && pre.note.includes("127.0.0.1:8080"),
    JSON.stringify({ termux: pre.termux, pc: pre.pc }));
  ok("PC: 1回貼るだけ Termux セットアップ＆1タップ起動スクリプト枠（~/.shortcuts・Termux:Widget・pkg 未検証の注意）",
    pre.setup.includes("command -v llama-server") && pre.setup.includes("mkdir -p ~/.shortcuts") && pre.setup.includes("> ~/.shortcuts/Start-QwenFree-Local.sh <<'EOF'") && pre.setup.includes("llama-server -hf mradermacher/Qwen2.5-1.5B-Instruct-abliterated-i1-GGUF:IQ2_XXS --host 127.0.0.1 --port 8080 -t 4 -fa 1") && pre.setup.includes("chmod +x ~/.shortcuts/Start-QwenFree-Local.sh") && pre.setupNote.includes("Termux:Widget") && pre.setupNote.includes("1タップ") && pre.setupNote.includes("pkg install llama-cpp") && pre.setupNote.includes("環境により") && pre.setupNote.includes("未検証") && !/確実/.test(pre.setup + pre.setupNote),
    JSON.stringify({ setup: pre.setup.slice(0, 400), note: pre.setupNote }));

  /* URL を書き換えてからプリセットボタンで戻るか */
  await page.fill("#s-url", "http://127.0.0.1:9999/v1");
  await page.evaluate(() => document.getElementById("s-url").dispatchEvent(new Event("input", { bubbles: true })));
  await page.click("#preset-llama");
  await page.waitForTimeout(350);
  const afterPreset = await page.evaluate(() => ({
    url: document.getElementById("s-url").value,
    model: document.getElementById("s-model-text").value,
    status: document.getElementById("preset-llama-status").textContent,
    apikey: document.getElementById("s-apikey").value,
    saved: JSON.parse(localStorage.getItem("qwenfree-v6-settings-v1") || "{}"),
  }));
  ok("PC: プリセットボタン押下で URL が http://127.0.0.1:8080/v1・モデル local-model・APIキー不要へ戻る",
    afterPreset.url === "http://127.0.0.1:8080/v1" && afterPreset.model === "local-model" && afterPreset.apikey === "" && afterPreset.status.includes("ローカル llama-server を設定しました") && afterPreset.saved.url === "http://127.0.0.1:8080/v1" && afterPreset.saved.model === "local-model",
    JSON.stringify({ url: afterPreset.url, model: afterPreset.model, status: afterPreset.status }));

  /* モデルラインナップ */
  const lineup = await page.evaluate(() => {
    const items = [...document.querySelectorAll("#llama-models .lm-item")];
    return {
      count: items.length,
      repos: [...document.querySelectorAll("#llama-models .lm-repo")].map((e) => e.textContent),
      text: items.map((i) => i.textContent).join("\n"),
      variants: document.querySelectorAll("#llama-models .lm-variant").length,
      buttons: document.querySelectorAll("#llama-models .lm-actions button").length,
      dls: [...document.querySelectorAll("#llama-models .lm-dl")].map((a) => ({ href: a.getAttribute("href"), target: a.getAttribute("target"), rel: a.getAttribute("rel"), text: a.textContent.trim(), svg: !!a.querySelector("svg") })),
      note15: (document.querySelector('[id="lm-1.5b"] .lm-note') || {}).textContent || "",
      emoji: /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(document.getElementById("llama-models").textContent || ""),
      svgs: document.querySelectorAll("#llama-models svg").length,
    };
  });
  const dlOk = lineup.dls.length === 12 && lineup.dls.every((d) => /^https:\/\/huggingface\.co\/[^\s]+\/resolve\/main\/[^\s]+$/.test(d.href || "") && d.target === "_blank" && d.rel === "noopener noreferrer" && d.text.includes("GGUF を直接ダウンロード") && d.svg);
  ok("PC: ラインナップ全12バリアントに「GGUF を直接ダウンロード」リンク（resolve/main・_blank・noopener noreferrer・SVG・絵文字なし）",
    dlOk && lineup.dls[0].href === "https://huggingface.co/mradermacher/Qwen2.5-1.5B-Instruct-abliterated-i1-GGUF/resolve/main/Qwen2.5-1.5B-Instruct-abliterated.i1-IQ2_XXS.gguf" && !lineup.emoji,
    JSON.stringify({ count: lineup.dls.length, first: lineup.dls[0], last: lineup.dls[lineup.dls.length - 1] }));
  ok("PC: 1.5B カードの事実表記は EPYC 4コア環境で CPU 23〜30 tok/s 実測（S23 未実測）",
    lineup.note15 === "日本語対応・EPYC 4コア環境で CPU 23〜30 tok/s 実測（S23 未実測）" && !lineup.note15.includes("Galaxy S23 で CPU"),
    lineup.note15);
  const needRepos = [
    "mradermacher/Qwen2.5-1.5B-Instruct-abliterated-i1-GGUF",
    "Vortecks/LFM3-1.7B-Heretic-Abliterated-GGUF",
    "huihui-ai/Huihui-gemma-4-E2B-it-qat-q4_0-unquantized-abliterated-GGUF",
    "mradermacher/Qwen2.5-3B-Instruct-abliterated-GGUF",
    "bartowski/Qwen2.5-Coder-3B-Instruct-abliterated-GGUF",
    "mradermacher/Huihui-Qwen3.5-4B-abliterated-GGUF",
    "DavidAU/Qwen3-6B-Hivemind-Instruct-Heretic-Abliterated-Uncensored-NEO-Imatrix-GGUF",
  ];
  const needTex = ["487 MiB", "1.0 GiB", "715 MiB", "3.2 GiB", "2.0 GiB", "1.3 GiB", "1.8 GiB", "1.2 GiB", "2.5 GiB", "1.7 GiB", "3.4 GiB", "-c 2048", "511,018,304 bytes", "1,099,627,040 bytes", "3,416,118,240 bytes", "Q4_K", "IQ2_XXS", "Q4_K_M", "Q2_K", "LFM3-1.7B-Heretic-Abliterated", "Huihui-gemma-4-E2B"];
  ok("PC: モデルラインナップは無検閲（abliterated / Heretic）精鋭7本のみ・正確サイズ・コマンド/curl/セットのボタン・絵文字なし",
    lineup.count === 7 && needRepos.every((r) => lineup.repos.includes(r)) && !lineup.repos.includes("Qwen/Qwen2.5-1.5B-Instruct-GGUF") && needTex.every((t) => lineup.text.includes(t)) && lineup.variants === 12 && lineup.buttons === 48 && !lineup.emoji,
    JSON.stringify({ count: lineup.count, variants: lineup.variants, buttons: lineup.buttons, repos: lineup.repos }));

  /* コピーボタン（クリップボード） */
  await page.click("#guide-copy-pc");
  await page.waitForTimeout(200);
  const copyPc = await page.evaluate(async () => {
    const btn = document.getElementById("guide-copy-pc");
    let clip = ""; try { clip = await navigator.clipboard.readText(); } catch (e) {}
    return { text: btn.textContent, clip };
  });
  ok("PC: 導入ガイドのコピーボタンで PC 起動コマンドがクリップボードへ入る",
    copyPc.text === "コピーしました" && copyPc.clip.includes("llama-server -m Qwen2.5-1.5B-Instruct-abliterated.i1-IQ2_XXS.gguf --host 127.0.0.1 --port 8080 -t 4 -fa 1"),
    JSON.stringify(copyPc));

  await page.click("#guide-copy-termux-setup");
  await page.waitForTimeout(200);
  const copySetup = await page.evaluate(async () => {
    const btn = document.getElementById("guide-copy-termux-setup");
    let clip = ""; try { clip = await navigator.clipboard.readText(); } catch (e) {}
    return { text: btn.textContent, clip };
  });
  ok("PC: Termux 1回セットアップのコピーボタンでスクリプト全文がクリップボードへ入る",
    copySetup.text === "コピーしました" && copySetup.clip.includes("~/.shortcuts/Start-QwenFree-Local.sh") && copySetup.clip.includes("llama-server -hf") && copySetup.clip === pre.setup,
    JSON.stringify({ text: copySetup.text, head: copySetup.clip.slice(0, 120) }));

  /* v6.10.3: 初回2ステップ設定カード（ブラウザ＝ブリッジ無しでの表示・コピー・フォールバック） */
  const stepCard = await page.evaluate(() => {
    const blk = document.getElementById("termux-connect-block");
    const allowed = blk ? blk.closest("details") : null;
    const r = blk.getBoundingClientRect();
    return {
      cmd: document.getElementById("guide-cmd-termux-external").textContent,
      steps: blk.querySelectorAll(".termux-step").length,
      permText: document.getElementById("termux-open-permissions").textContent.trim(),
      note: document.getElementById("termux-connect-note").textContent,
      beforeSetup: !!(blk && document.getElementById("termux-setup-block") && (blk.compareDocumentPosition(document.getElementById("termux-setup-block")) & Node.DOCUMENT_POSITION_FOLLOWING)),
      emoji: /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(blk.textContent || ""),
      right: Math.round(r.right), winW: window.innerWidth, allowed: !!allowed,
    };
  });
  ok("PC: 初回2ステップ設定カード（Step1 allow-external-apps コマンド・Step2「アプリ権限を開く」・既存スクリプトの上・絵文字なし）",
    stepCard.cmd === EXPECT_TERMUX_CMD && stepCard.steps === 2 && stepCard.permText === "アプリ権限を開く" && stepCard.note.includes("Termux環境でコマンドを実行") && stepCard.beforeSetup && !stepCard.emoji && stepCard.right <= stepCard.winW + 1,
    JSON.stringify(stepCard));
  await page.click("#guide-copy-termux-external");
  await page.waitForTimeout(200);
  const copyExt = await page.evaluate(async () => {
    const btn = document.getElementById("guide-copy-termux-external");
    let clip = ""; try { clip = await navigator.clipboard.readText(); } catch (e) {}
    return { text: btn.textContent, clip };
  });
  ok("PC: Step1 コピーボタンで allow-external-apps コマンドがクリップボードへ入る",
    copyExt.text === "コピーしました" && copyExt.clip === EXPECT_TERMUX_CMD, JSON.stringify({ text: copyExt.text, clip: copyExt.clip }));
  await page.click("#termux-open-permissions");
  await page.waitForTimeout(200);
  const noBridgePerm = await page.evaluate(() => ({
    status: document.getElementById("termux-connect-status").textContent,
    settingsOpen: !document.getElementById("settings-panel").hidden,
  }));
  ok("PC(ブラウザ): 「アプリ権限を開く」は APK版でのみ対応の案内を表示（落ちない）",
    noBridgePerm.status.includes("APK版でのみアプリ設定を開けます") && noBridgePerm.settingsOpen, JSON.stringify(noBridgePerm));

  await page.evaluate(() => document.querySelector("#llama-models .lm-copy-cmd").click());
  await page.waitForTimeout(200);
  const copyCmd = await page.evaluate(async () => {
    const btn = document.querySelector("#llama-models .lm-copy-cmd");
    let clip = ""; try { clip = await navigator.clipboard.readText(); } catch (e) {}
    return { text: btn.textContent, clip };
  });
  ok("PC: ラインナップのコピーボタンで llama-server -hf コマンドがコピーされる",
    copyCmd.text === "コピーしました" && copyCmd.clip === "llama-server -hf mradermacher/Qwen2.5-1.5B-Instruct-abliterated-i1-GGUF:IQ2_XXS --host 127.0.0.1 --port 8080 -t 4 -fa 1",
    JSON.stringify(copyCmd));

  /* モデル名セット */
  await page.evaluate(() => document.querySelector("#llama-models .lm-set").click());
  await page.waitForTimeout(200);
  const afterSet = await page.evaluate(() => ({
    model: document.getElementById("s-model-text").value,
    status: document.getElementById("llama-models-status").textContent,
  }));
  ok("PC: 「モデル名をセット」で選んだ GGUF ファイル名がモデル欄へ入る",
    afterSet.model === "Qwen2.5-1.5B-Instruct-abliterated.i1-IQ2_XXS.gguf" && afterSet.status.includes("セットしました"),
    JSON.stringify(afterSet));

  /* v6.10.3: ブラウザ（ブリッジ無し）で「裏で導入（Termux）」を押すと APK版限定の案内＋従来機能は維持 */
  const noBridgeBtn = await page.evaluate(() => {
    const btns = [...document.querySelectorAll("#llama-models .lm-termux")];
    return { count: btns.length, disabled: btns.filter((b) => b.disabled).length, labels: btns.map((b) => b.textContent.trim()), svgs: btns.filter((b) => b.querySelector("svg")).length,
      emoji: /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(document.getElementById("llama-models").textContent || ""),
      boxRight: Math.max(...btns.map((b) => Math.round(b.getBoundingClientRect().right))), winW: window.innerWidth,
      dls: document.querySelectorAll("#llama-models .lm-dl").length };
  });
  ok("PC(ブラウザ): 全12バリアントに「裏で導入（Termux）」ボタン（オンラインで有効・SVGのみ・絵文字なし・はみ出しなし）と GGUF 直DL 12本を維持",
    noBridgeBtn.count === 12 && noBridgeBtn.disabled === 0 && noBridgeBtn.labels.every((t) => t === "裏で導入（Termux）") && noBridgeBtn.svgs === 12 && !noBridgeBtn.emoji && noBridgeBtn.boxRight <= noBridgeBtn.winW + 1 && noBridgeBtn.dls === 12,
    JSON.stringify({ count: noBridgeBtn.count, disabled: noBridgeBtn.disabled, labels: noBridgeBtn.labels[0], svgs: noBridgeBtn.svgs, boxRight: noBridgeBtn.boxRight, winW: noBridgeBtn.winW, dls: noBridgeBtn.dls }));
  await page.evaluate(() => { document.querySelector("[id='lm-1.5b'] .lm-termux").scrollIntoView({ block: "center" }); });
  await page.waitForTimeout(120);
  await page.click("[id='lm-1.5b'] .lm-termux");
  await page.waitForTimeout(200);
  const noBridgeClick = await page.evaluate(() => ({
    status: document.getElementById("llama-models-status").textContent,
    isErr: document.getElementById("llama-models-status").classList.contains("err"),
  }));
  ok("PC(ブラウザ): 「裏で導入（Termux）」タップで「APK版でのみ Termux 裏起動に対応」と案内し、エラーにしない",
    noBridgeClick.status.includes("APK版でのみ Termux 裏起動に対応") && !noBridgeClick.isErr, JSON.stringify(noBridgeClick));
  /* プリセットへ戻す */
  await page.click("#preset-llama");
  await page.waitForTimeout(1550);

  await page.screenshot({ path: path.join(OUT, "local-pc-settings.png") });
  await page.evaluate(() => document.getElementById("lineup-sec").scrollIntoView({ block: "start" }));
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(OUT, "local-pc-lineup.png") });
  /* アプリ更新（GitHub Releases）: 最新状態・更新あり（APK/HTML/Release リンク＋遷移）・本体タグ無視・失敗→再試行 */
  await verifyUpdater(page, ghRequests, "PC", report);
  await page.screenshot({ path: path.join(OUT, "local-pc-updater.png") });
  await page.click("#settings-close");
  await page.waitForTimeout(250);

  /* 送信1: AI図書館 100 の <memo> 注入＋デュアル思考の <memo> フロント分離 */
  const req1 = await sendAndWait(page, T2, STREAM1, 1);
  const msg1 = req1 && req1.messages ? req1.messages[req1.messages.length - 1] : null;
  const u1 = msg1 ? String(msg1.content || "") : "";
  const sys1 = req1 && req1.messages ? String(req1.messages[0].content || "") : "";
  ok("PC: 送信リクエスト: model=local-model、最後の user メッセージ直前へ AI図書館 100 の <memo> が注入される",
    req1 && req1.model === "local-model" && u1.startsWith("<memo>\n[AI図書館 100 ゲーム実装]\n確定事実:\n- ") && u1.includes("AABB") && u1.includes("\nテンプレート:\n") && u1.endsWith("</memo>\n\n" + T2),
    JSON.stringify({ model: req1 && req1.model, head: u1.slice(0, 260), tail: u1.slice(-80) }));
  ok("PC: system プロンプトにローカル確定メモとデュアル思考（<memo> 出力）の指示が入る",
    sys1.includes("【ローカル接続の確定メモ】") && sys1.includes("【デュアル思考】") && sys1.includes("QwenFree ~Local"),
    sys1.slice(0, 120));
  ok("PC: リクエストに中継専用フィールド（chat_template_kwargs / dual_thinking / dual_memo）を送らない",
    req1 && !("dual_thinking" in req1) && !("dual_memo" in req1) && !("chat_template_kwargs" in req1),
    JSON.stringify(Object.keys(req1 || {})));

  const tile1 = await readLastTile(page);
  const bubble1 = await page.evaluate(() => { const b = [...document.querySelectorAll("#chat .row.ai .bubble")]; return b.length ? b[b.length - 1].textContent : ""; });
  ok("PC: 応答の <memo> がフロントで分離され、2枠 UI（think.dual）の重要メモ枠に表示・本文にタグが残らない",
    tile1 && /think/.test(tile1.cls) && /dual/.test(tile1.cls) && tile1.memoText.includes("- 制約: 変数名は短く") && !tile1.memoText.includes("<memo>") && bubble1.includes("function isHit") && !bubble1.includes("<memo>") && !bubble1.includes("</memo>"),
    JSON.stringify({ cls: tile1 && tile1.cls, memo: tile1 && tile1.memoText, bubble: bubble1.slice(0, 120) }));
  ok("PC: 応答ヘッダに TTFT / tok/s（usage 確定値・~ なし）が表示される",
    tile1 && /^TTFT \d+\.\ds · \d+ tok\/s$/.test(tile1.perfText) && tile1.perfExact,
    JSON.stringify({ perf: tile1 && tile1.perfText, exact: tile1 && tile1.perfExact }));

  /* 重要メモの手動編集・600字カウンター・固定・localStorage 保存 */
  await page.evaluate(() => { const ts = [...document.querySelectorAll("#chat .think")]; ts[ts.length - 1].querySelector(".memo-edit").click(); });
  await page.waitForTimeout(150);
  const editInit = await page.evaluate(() => {
    const ts = [...document.querySelectorAll("#chat .think")]; const t = ts[ts.length - 1];
    const ta = t.querySelector(".think-memo-input");
    return { value: ta.value, count: t.querySelector(".think-memo-count").textContent, maxLength: ta.maxLength, editorHidden: t.querySelector(".think-memo-editor").hidden };
  });
  ok("PC: 鉛筆ボタンで重要メモ編集が開き、現在メモが入り 600字カウンターが出る",
    !editInit.editorHidden && editInit.value.includes("- 制約: 変数名は短く") && editInit.maxLength === 600 && editInit.count === editInit.value.length + " / 600",
    JSON.stringify(editInit));
  await page.evaluate((v) => {
    const ts = [...document.querySelectorAll("#chat .think")]; const t = ts[ts.length - 1];
    const ta = t.querySelector(".think-memo-input"); ta.value = v; ta.dispatchEvent(new Event("input", { bubbles: true }));
  }, PIN_MEMO);
  const countPin = await page.evaluate(() => { const ts = [...document.querySelectorAll("#chat .think")]; return ts[ts.length - 1].querySelector(".think-memo-count").textContent; });
  await page.evaluate(() => { const ts = [...document.querySelectorAll("#chat .think")]; ts[ts.length - 1].querySelector(".memo-save").click(); });
  await page.waitForTimeout(150);
  await page.evaluate(() => { const ts = [...document.querySelectorAll("#chat .think")]; ts[ts.length - 1].querySelector(".memo-lock").click(); });
  await page.waitForTimeout(200);
  const locked = await readLastTile(page);
  const pinLS = await page.evaluate(() => { try { return JSON.parse(localStorage.getItem("qwenfree-v6-dualmemo-pin-v1")); } catch (e) { return null; } });
  ok("PC: 重要メモを編集（最大600字）→保存→南京錠で固定、localStorage に {locked:true,text} が保存される",
    countPin === PIN_MEMO.length + " / 600" && locked.memoText === PIN_MEMO && locked.lockPressed === "true" && locked.lockLockedClass && !locked.stateHidden && locked.stateText === "固定中" &&
    pinLS && pinLS.locked === true && pinLS.text === PIN_MEMO && locked.lockHasSvg && locked.editHasSvg,
    JSON.stringify({ count: countPin, memo: locked.memoText, pressed: locked.lockPressed, state: locked.stateText, pin: pinLS }));

  await page.evaluate(() => { const ts = [...document.querySelectorAll("#chat .think")]; const t = ts[ts.length - 1]; if (t && !t.classList.contains("open")) t.querySelector(".think-head").click(); t.scrollIntoView({ block: "center" }); });
  await page.waitForTimeout(450);
  await page.screenshot({ path: path.join(OUT, "local-pc.png") });

  /* リロード復元 → 履歴から会話を開き、固定メモのまま次ターンへ再注入されることを確認 */
  await page.reload({ waitUntil: "load", timeout: 45000 });
  await waitWelcome(page);
  await page.click("#history-btn");
  await page.waitForSelector("#history-drawer:not([hidden]) .thread-open", { timeout: 8000 });
  await page.click("#history-drawer .thread-open");
  await page.waitForTimeout(450);
  await page.evaluate(() => { const ts = [...document.querySelectorAll("#chat .think")]; const t = ts[ts.length - 1]; if (t && !t.classList.contains("open")) t.querySelector(".think-head").click(); });
  await page.waitForTimeout(350);
  const restored = await readLastTile(page);
  ok("PC: リロード後も2枠タイル・固定メモ・「固定中」が localStorage から復元される",
    restored && restored.memoText === PIN_MEMO && restored.lockPressed === "true" && restored.stateText === "固定中",
    JSON.stringify(restored));

  /* 送信2（固定中）: 固定メモが <memo> で再注入され、自動抽出 <memo> に上書きされない */
  const req2 = await sendAndWait(page, "続けて教えて", STREAM2, 2);
  const u2 = String(req2.messages[req2.messages.length - 1].content || "");
  const tile2 = await readLastTile(page);
  const rec2 = await page.evaluate(() => {
    const t = JSON.parse(localStorage.getItem("qwenfree-v6-threads-v1") || "[]")[0];
    const a = t.messages[t.messages.length - 1];
    return { reasoning_memo: a.reasoning_memo, reasoning_memo_auto: a.reasoning_memo_auto, content: a.content };
  });
  ok("PC: 固定中は次ターンの送信メッセージに固定メモが <memo> で再注入される（自動抽出より優先）",
    u2.startsWith("<memo>\n[重要メモ（前ターン確定）]\n" + PIN_MEMO + "\n</memo>\n\n続けて教えて"),
    u2.slice(0, 260));
  ok("PC: 固定中は応答の自動抽出 <memo> で表示・保存が上書きされない（自動抽出は reasoning_memo_auto に退避）",
    tile2 && tile2.memoText === PIN_MEMO && tile2.lockPressed === "true" && rec2.reasoning_memo === PIN_MEMO && String(rec2.reasoning_memo_auto || "").includes("自動抽出: 上書きされてはいけない") && rec2.content.includes("二回目の回答です"),
    JSON.stringify({ memo: tile2 && tile2.memoText, recMemo: rec2.reasoning_memo, auto: rec2.reasoning_memo_auto }));

  /* 固定解除 → 自動抽出メモへ戻る */
  await page.evaluate(() => { const ts = [...document.querySelectorAll("#chat .think")]; ts[ts.length - 1].querySelector(".memo-lock").click(); });
  await page.waitForTimeout(250);
  const unlocked = await readLastTile(page);
  const pinAfterUnlock = await page.evaluate(() => localStorage.getItem("qwenfree-v6-dualmemo-pin-v1"));
  ok("PC: 南京錠を解除すると pin が消え、自動抽出メモ表示へ戻る",
    unlocked && unlocked.memoText.includes("自動抽出: 上書きされてはいけない") && unlocked.lockPressed === "false" && pinAfterUnlock === null,
    JSON.stringify({ memo: unlocked && unlocked.memoText, pin: pinAfterUnlock }));

  /* 送信3（固定解除・図書館 ON）: 自動抽出メモ再注入 ＋ 図書館 300 の棚 */
  const req3 = await sendAndWait(page, "JavaScriptでCSVをカンマ分割する関数を書いて", STREAM3, 3);
  const u3 = String(req3.messages[req3.messages.length - 1].content || "");
  ok("PC: 解除後＋図書館ON: 図書館 300 の確定メモと直近の自動抽出メモが両方 <memo> に入る",
    u3.startsWith("<memo>\n[AI図書館 300 開発・アルゴリズム]") && u3.includes("[重要メモ（前ターン確定）]\n- 自動抽出: 上書きされてはいけない") && u3.endsWith("</memo>\n\nJavaScriptでCSVをカンマ分割する関数を書いて"),
    u3.slice(0, 360));

  /* 図書館 OFF: 棚の注入が止まる */
  await page.click("#op-library");
  await page.waitForTimeout(150);
  const libOff = await page.evaluate(() => ({ pressed: document.getElementById("op-library").getAttribute("aria-pressed"), state: document.getElementById("op-library-state").textContent }));
  const req4 = await sendAndWait(page, "JavaScriptで関数を書いて", STREAM4, 4);
  const u4 = String(req4.messages[req4.messages.length - 1].content || "");
  ok("PC: 図書館トグル OFF で棚メモが注入されなくなる（デュアル思考メモだけが残る）",
    libOff.pressed === "false" && libOff.state === "OFF" && !u4.includes("AI図書館") && u4.includes("[重要メモ（前ターン確定）]\n- 最新メモ3"),
    JSON.stringify({ libOff, head: u4.slice(0, 200) }));
  await page.click("#op-library");
  await page.waitForTimeout(120);

  /* v6.10.2 送信5: delta.content 内の <think>...</think> と <memo>...</memo> が混在 → ライブ表示＋本文から完全除去 */
  await setChunks(page, STREAM_THINK);
  await page.fill("#input", "思考タグ付きの応答をテストして");
  await page.click("#send");
  await page.waitForFunction(() => {
    const ts = [...document.querySelectorAll("#chat .think")];
    const t = ts[ts.length - 1];
    if (!t || !t.classList.contains("open")) return false;
    const m = t.querySelector(".think-main-md");
    const mm = t.querySelector(".think-memo-text");
    const bs = [...document.querySelectorAll("#chat .row.ai .bubble")];
    const bl = bs.length ? bs[bs.length - 1].textContent : "";
    return !!(m && m.textContent.includes("思考中: まずは条件を整理する。") && mm && mm.textContent.includes("変数名は短く") && bl === "本文です。");
  }, null, { timeout: 15000 });
  const liveThink = await readTileDetail(page);
  const liveBubbleThink = await readLastBubble(page);
  ok("PC: delta.content の <think>＋<memo>: ストリーミング中に思考欄が自動で開き、思考メイン/重要メモの両方がライブ表示",
    liveThink && liveThink.open && liveThink.live && liveThink.dual && liveThink.bodyH > 40 && liveThink.mainH > 0 && liveThink.memoH > 0 &&
    liveThink.mainMdText.includes("思考中: まずは条件を整理する。") && liveThink.memoText.includes("重要メモ: 変数名は短く") && !liveThink.hasTags && !liveThink.chevHidden,
    JSON.stringify({ cls: liveThink && liveThink.cls, bodyH: liveThink && liveThink.bodyH, main: liveThink && liveThink.mainMdText, memo: liveThink && liveThink.memoText, hasTags: liveThink && liveThink.hasTags }));
  ok("PC: delta.content の <think>＋<memo>: ストリーミング中の本文バブルにもタグ・思考文が漏れない（本文は「本文です。」のみ）",
    liveBubbleThink === "本文です。", JSON.stringify(liveBubbleThink));
  await page.evaluate(() => { const ts = [...document.querySelectorAll("#chat .think")]; const t = ts[ts.length - 1]; t.scrollIntoView({ block: "center" }); });
  await page.waitForTimeout(220);
  await page.screenshot({ path: path.join(OUT, "local-think-visible-pc.png") });
  await waitTilesDone(page, 5);
  await page.waitForTimeout(450);
  const doneThink = await readTileDetail(page);
  const doneBubbleThink = await readLastBubble(page);
  ok("PC: delta.content の <think>＋<memo>: 完了後、本文バブルは「本文です。」のみで思考/メモは2枠に分離・タグ残存なし",
    doneThink && doneThink.done && !doneThink.hasTags && doneBubbleThink === "本文です。" &&
    doneThink.mainMdText.includes("思考中: まずは条件を整理する。") && doneThink.mainMdText.includes("思考の続き。この方針で進める。") &&
    doneThink.memoText === "重要メモ: 変数名は短く" && doneThink.dual && doneThink.label.includes("思考の過程（2枠・"),
    JSON.stringify({ cls: doneThink && doneThink.cls, main: doneThink && doneThink.mainMdText, memo: doneThink && doneThink.memoText, bubble: doneBubbleThink, label: doneThink && doneThink.label }));
  ok("PC: 思考タイルは完了後に自動で折りたたまれ、ヘッダに「思考の過程（2枠・Xs）」＋矢印 chev が表示される",
    doneThink && !doneThink.open && !doneThink.chevHidden && /思考の過程（2枠・\d+秒）/.test(doneThink.label) && doneThink.bodyH <= 1,
    JSON.stringify({ open: doneThink && doneThink.open, chevHidden: doneThink && doneThink.chevHidden, label: doneThink && doneThink.label, bodyH: doneThink && doneThink.bodyH }));
  await page.evaluate(() => { const ts = [...document.querySelectorAll("#chat .think")]; ts[ts.length - 1].querySelector(".think-head").click(); });
  await page.waitForTimeout(420);
  const reopened = await readTileDetail(page);
  await page.evaluate(() => { const ts = [...document.querySelectorAll("#chat .think")]; ts[ts.length - 1].querySelector(".think-head").click(); });
  await page.waitForTimeout(120);
  ok("PC: 完了後の思考タイルはヘッダタップで開いて2枠が再表示でき、もう一度タップで閉じる",
    reopened && reopened.open && reopened.bodyH > 40 && reopened.mainH > 0 && reopened.memoH > 0 && !reopened.hasTags,
    JSON.stringify({ open: reopened.open, bodyH: reopened.bodyH, mainH: reopened.mainH, memoH: reopened.memoH }));

  /* v6.10.2 送信6: delta.reasoning_content に <memo> を混ぜた場合＋手動で閉じたときは勝手に開き直さない */
  await setChunks(page, STREAM_REASONING);
  await page.fill("#input", "推論フィールドの思考テストをして");
  await page.click("#send");
  await page.waitForFunction(() => {
    const ts = [...document.querySelectorAll("#chat .think")];
    const t = ts[ts.length - 1];
    if (!t || !t.classList.contains("open")) return false;
    const m = t.querySelector(".think-main-md");
    const mm = t.querySelector(".think-memo-text");
    const bs = [...document.querySelectorAll("#chat .row.ai .bubble")];
    const bl = bs.length ? bs[bs.length - 1].textContent : "";
    return !!(m && m.textContent.includes("推論のまとめ。") && mm && mm.textContent.includes("理由メモ: ここを強調") && bl === "推論の本文です。");
  }, null, { timeout: 15000 });
  const liveReason = await readTileDetail(page);
  const liveBubbleReason = await readLastBubble(page);
  ok("PC: delta.reasoning_content の <memo>: 思考欄が自動で開き、思考メインと重要メモに分離してライブ表示（本文バブルは「推論の本文です。」のみ）",
    liveReason && liveReason.open && liveReason.live && liveReason.dual && liveReason.bodyH > 40 && liveReason.mainH > 0 && liveReason.memoH > 0 &&
    liveReason.mainMdText.includes("推論で考える。") && liveReason.memoText.includes("理由メモ: ここを強調") && !liveReason.hasTags && liveBubbleReason === "推論の本文です。",
    JSON.stringify({ cls: liveReason && liveReason.cls, main: liveReason && liveReason.mainMdText, memo: liveReason && liveReason.memoText, bubble: liveBubbleReason, hasTags: liveReason && liveReason.hasTags }));
  await page.evaluate(() => { const ts = [...document.querySelectorAll("#chat .think")]; ts[ts.length - 1].querySelector(".think-head").click(); });
  await page.waitForTimeout(80);
  const closedManually = await readTileDetail(page);
  await page.waitForFunction(() => {
    const ts = [...document.querySelectorAll("#chat .think")];
    const t = ts[ts.length - 1];
    const m = t && t.querySelector(".think-main-md");
    return !!(m && m.textContent.includes("（補足の思考）"));
  }, null, { timeout: 10000 });
  const stayedClosed = await readTileDetail(page);
  ok("PC: 手動で閉じた思考欄は後続チャンクが来ても勝手に開き直さない（ユーザー操作を尊重）",
    closedManually && !closedManually.open && stayedClosed && !stayedClosed.open && stayedClosed.mainMdText.includes("（補足の思考）"),
    JSON.stringify({ closedOpen: closedManually && closedManually.open, stayedOpen: stayedClosed && stayedClosed.open, main: stayedClosed && stayedClosed.mainMdText }));
  await page.evaluate(() => { const ts = [...document.querySelectorAll("#chat .think")]; ts[ts.length - 1].querySelector(".think-head").click(); });
  await waitTilesDone(page, 6);
  const doneReason = await readTileDetail(page);
  const doneBubbleReason = await readLastBubble(page);
  ok("PC: delta.reasoning_content の <memo>: 完了後も2枠に分離され、本文は「推論の本文です。」のみ・タグ残存なし",
    doneReason && doneReason.done && doneReason.dual && !doneReason.hasTags && doneBubbleReason === "推論の本文です。" &&
    doneReason.mainMdText.includes("推論で考える。") && doneReason.mainMdText.includes("推論のまとめ。（補足の思考）") && doneReason.memoText === "理由メモ: ここを強調",
    JSON.stringify({ cls: doneReason && doneReason.cls, main: doneReason && doneReason.mainMdText, memo: doneReason && doneReason.memoText, bubble: doneBubbleReason, label: doneReason && doneReason.label }));

  /* v6.10.2 送信7: 非推論モデル相当（思考トークンなし・<memo> なし）でも UI が壊れない */
  await sendAndWait(page, "ふつうの挨拶をして", STREAM_PLAIN, 7);
  const donePlain = await readTileDetail(page);
  const doneBubblePlain = await readLastBubble(page);
  ok("PC: 思考トークンも <memo> も無い応答（非推論モデル相当）でも UI は壊れず、本文だけ表示・タイルは完了状態で折りたたみ",
    donePlain && donePlain.done && !donePlain.live && !donePlain.hasTags && doneBubblePlain === "こんにちは、本文だけの応答です。" &&
    donePlain.label.includes("完了（") && donePlain.bodyH <= 1 && !donePlain.dual,
    JSON.stringify({ cls: donePlain && donePlain.cls, label: donePlain && donePlain.label, bubble: doneBubblePlain, bodyH: donePlain && donePlain.bodyH }));

  /* コンポーザーのモデル選択: 無検閲7本セクション（GGUF DL・設定で見る／導入・選択） */
  await page.click("#op-model");
  await page.waitForSelector("#op-model-panel.open .op-lineup-item", { timeout: 10000 });
  await page.waitForTimeout(250);
  const menu = await page.evaluate(() => {
    const panel = document.getElementById("op-model-panel");
    const items = [...panel.querySelectorAll(".op-lineup-item")];
    const dls = [...panel.querySelectorAll(".op-lineup-item .op-dl")].map((a) => ({ href: a.getAttribute("href"), target: a.getAttribute("target"), rel: a.getAttribute("rel"), text: a.textContent.trim(), svg: !!a.querySelector("svg"), right: Math.round(a.getBoundingClientRect().right) }));
    return {
      count: items.length,
      ids: items.map((i) => i.dataset.modelId),
      dls,
      selects: [...panel.querySelectorAll(".op-lineup-item .op-lineup-select")].map((b) => b.textContent.trim()),
      gotos: [...panel.querySelectorAll(".op-lineup-item .op-lineup-goto")].map((b) => b.textContent.trim()),
      emoji: /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(panel.querySelector(".op-lineup").textContent || ""),
      panelSW: panel.scrollWidth, panelCW: panel.clientWidth, winW: window.innerWidth,
      right: Math.max(...items.map((i) => Math.round(i.getBoundingClientRect().right))),
    };
  });
  const menuDlOk = menu.dls.length === 12 && menu.dls.every((d) => /^https:\/\/huggingface\.co\/[^\s]+\/resolve\/main\/[^\s]+$/.test(d.href || "") && d.target === "_blank" && d.rel === "noopener noreferrer" && d.text === "GGUF DL" && d.svg);
  ok("PC: コンポーザーのモデル選択に無検閲7本セクション（GGUF DL 12本・選択・設定で見る／導入・SVGのみ・絵文字なし）",
    menu.count === 7 && menu.ids.join(",") === "1.5b,1.7b,e2b,3b,coder3b,4b,6b" && menuDlOk && menu.selects.length === 7 && menu.selects.every((t) => t === "選択") && menu.gotos.length === 7 && menu.gotos.every((t) => t === "設定で見る／導入") && !menu.emoji && menu.panelSW <= menu.panelCW + 1 && menu.right <= menu.winW + 1,
    JSON.stringify({ count: menu.count, ids: menu.ids, dls: menu.dls.length, firstDl: menu.dls[0], selects: menu.selects.length, gotos: menu.gotos.length, emoji: menu.emoji, sw: [menu.panelSW, menu.panelCW], right: menu.right }));

  /* GGUF DL リンクをクリック → 新しいタブで外部 URL を開こうとする（傍受して中断・外部通信0） */
  let popup = null;
  const popupP = page.waitForEvent("popup", { timeout: 4000 }).catch(() => null);
  try { await page.click("#op-model-panel .op-lineup-item .op-dl"); } catch (e) { console.log("DLCLICK_ERR", String(e).slice(0, 200)); }
  popup = await popupP;
  if (popup) { try { await popup.waitForTimeout(350); } catch (e) {} }
  ok("PC: コンポーザーの「GGUF DL」クリックで Hugging Face の resolve/main URL が新しいタブで開かれる（傍受・中断）",
    !!popup && dlRequests.length >= 1 && dlRequests[0] === "https://huggingface.co/mradermacher/Qwen2.5-1.5B-Instruct-abliterated-i1-GGUF/resolve/main/Qwen2.5-1.5B-Instruct-abliterated.i1-IQ2_XXS.gguf",
    JSON.stringify({ popup: !!popup, requests: dlRequests }));
  if (popup) { try { await popup.close(); } catch (e) {} }

  /* 選択: モデル名が入力欄の選択中モデル（設定保存）へ入る */
  await page.click("#op-model-panel .op-lineup-item[data-model-id=\"1.5b\"] .op-lineup-select");
  await page.waitForTimeout(300);
  const picked = await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem("qwenfree-v6-settings-v1") || "{}");
    return { model: saved.model, text: document.getElementById("s-model-text").value, state: document.getElementById("op-model-state").textContent, open: document.getElementById("op-model-panel").classList.contains("open"), status: document.getElementById("status-text").textContent };
  });
  ok("PC: コンポーザーの「選択」でモデル名が選択中モデルへセットされ、パネルが閉じる",
    picked.model === "Qwen2.5-1.5B-Instruct-abliterated.i1-IQ2_XXS.gguf" && picked.text === picked.model && !picked.open && picked.state.includes("Qwen2.5-1.5B") && picked.status.includes("接続OK"),
    JSON.stringify(picked));

  /* 設定で見る／導入: 設定パネルを開いて該当カードへスクロール・フォーカス */
  await page.click("#op-model");
  await page.waitForSelector("#op-model-panel.open .op-lineup-item", { timeout: 10000 });
  await page.click("#op-model-panel .op-lineup-item[data-model-id=\"4b\"] .op-lineup-goto");
  await page.waitForTimeout(550);
  const gotoRes = await page.evaluate(() => {
    const panel = document.getElementById("settings-panel");
    const card = document.getElementById("lm-4b");
    const r = card ? card.getBoundingClientRect() : null;
    return { settingsOpen: panel && !panel.hidden, menuOpen: document.getElementById("op-model-panel").classList.contains("open"), activeId: document.activeElement ? document.activeElement.id : "", cardTop: r ? Math.round(r.top) : null, cardBottom: r ? Math.round(r.bottom) : null, winH: window.innerHeight };
  });
  ok("PC: コンポーザーの「設定で見る／導入」で設定が開き該当モデルのカードへスクロール・フォーカス",
    gotoRes.settingsOpen && !gotoRes.menuOpen && gotoRes.activeId === "lm-4b" && gotoRes.cardTop >= 0 && gotoRes.cardTop < gotoRes.winH && gotoRes.cardBottom <= gotoRes.winH + 1,
    JSON.stringify(gotoRes));
  /* モデルを元の local-model に戻して閉じる */
  await page.click("#preset-llama");
  await page.waitForTimeout(350);
  await page.click("#settings-close");
  await page.waitForTimeout(200);

  const st = await page.evaluate(() => ({ errs: window.__errs, csp: window.__csp, blocked: window.__blocked, reqs: window.__reqs.length,
    docSW: document.documentElement.scrollWidth, winW: window.innerWidth }));
  report.pc = { head, toggles, pre: { url: pre.url, model: pre.model }, afterPreset: { url: afterPreset.url, model: afterPreset.model, status: afterPreset.status }, lineup: { count: lineup.count, variants: lineup.variants, buttons: lineup.buttons }, reqs: st.reqs, blocked: st.blocked };
  ok("PC: 外部リクエスト（モック以外）0・JS例外0・CSP違反0・横はみ出しなし",
    st.blocked.length === 0 && st.errs.length === 0 && st.csp.length === 0 && st.docSW <= st.winW + 1,
    JSON.stringify({ blocked: st.blocked, errs: st.errs, csp: st.csp, doc: [st.docSW, st.winW] }));
  const unknownConsole = consoleErrors.filter((x) => !/favicon|ERR_FILE_NOT_FOUND/i.test(x));
  ok("PC: 想定外の console エラー 0", unknownConsole.length === 0, JSON.stringify(unknownConsole.slice(0, 5)));
  await ctx.close();
}

async function verifyMobile(browser, url, report) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  await ctx.addInitScript(INIT);
  /* アプリ更新の APK リンク遷移は傍受して中断（外部通信しない） */
  const ghRequests = [];
  await ctx.route("https://github.com/**", (route) => { ghRequests.push(route.request().url()); route.abort(); });
  const consoleErrors = [];
  const page = await ctx.newPage();
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => consoleErrors.push("pageerror: " + String(e)));
  await page.goto(url, { waitUntil: "load", timeout: 45000 });
  await waitWelcome(page);

  const base = await page.evaluate(() => {
    const vis = (el) => !!el && el.offsetParent !== null && el.getBoundingClientRect().width > 0;
    const boxes = [...document.querySelectorAll(".composer-bar > *")].filter(vis).map((el) => {
      const b = el.getBoundingClientRect();
      return { id: el.id || el.className, right: Math.round(b.right), left: Math.round(b.left), w: Math.round(b.width) };
    });
    const lib = document.getElementById("op-library"), dual = document.getElementById("op-dual");
    return {
      docSW: document.documentElement.scrollWidth, winW: window.innerWidth,
      libVis: vis(lib), dualVis: vis(dual), libPressed: lib.getAttribute("aria-pressed"), dualPressed: dual.getAttribute("aria-pressed"),
      boxes, libBox: lib.getBoundingClientRect().toJSON(), dualBox: dual.getBoundingClientRect().toJSON(),
    };
  });
  ok("Mobile390: 横はみ出しなし（document.scrollWidth <= 390・コンポーザーのトグルが画面内）",
    base.docSW <= base.winW + 1 && base.boxes.every((b) => b.right <= 390 + 1) && base.libBox.right <= 391 && base.dualBox.right <= 391,
    JSON.stringify({ doc: [base.docSW, base.winW], boxes: base.boxes }));
  ok("Mobile390: 「図書館」「デュアル」トグルが表示され ON", base.libVis && base.dualVis && base.libPressed === "true" && base.dualPressed === "true", JSON.stringify({ lib: base.libVis, dual: base.dualVis }));

  /* 設定シート（390px）: 横はみ出し・ガイド/ラインナップの収まり */
  await page.click("#settings-btn");
  await page.waitForSelector("#settings-panel:not([hidden])", { timeout: 8000 });
  await page.waitForTimeout(300);
  const setM = await page.evaluate(() => {
    const sheet = document.getElementById("settings-panel");
    const body = sheet.querySelector(".sheet-body");
    const codes = [...document.querySelectorAll(".guide-code")].map((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, right: Math.round(el.getBoundingClientRect().right) }));
    const items = [...document.querySelectorAll("#llama-models .lm-item")].map((el) => Math.round(el.getBoundingClientRect().right));
    const dls = [...document.querySelectorAll("#llama-models .lm-dl")].map((el) => ({ right: Math.round(el.getBoundingClientRect().right), text: el.textContent.trim(), href: el.getAttribute("href"), target: el.getAttribute("target"), rel: el.getAttribute("rel") }));
    const setup = document.getElementById("guide-cmd-termux-setup");
    const setupBlock = document.getElementById("termux-setup-block");
    const connBlock = document.getElementById("termux-connect-block");
    const termuxBtns = [...document.querySelectorAll("#llama-models .lm-termux")].map((el) => ({ right: Math.round(el.getBoundingClientRect().right), text: el.textContent.trim(), disabled: el.disabled, svg: !!el.querySelector("svg") }));
    return { sheetSW: sheet.scrollWidth, sheetCW: sheet.clientWidth, bodySW: body.scrollWidth, bodyCW: body.clientWidth, docSW: document.documentElement.scrollWidth, winW: window.innerWidth, codes, items, dls, count: items.length, url: document.getElementById("s-url").value,
      setupText: setup ? setup.textContent : "", setupRight: setupBlock ? Math.round(setupBlock.getBoundingClientRect().right) : 9999, setupNote: document.getElementById("guide-termux-setup-note").textContent,
      extCmd: document.getElementById("guide-cmd-termux-external").textContent, connRight: connBlock ? Math.round(connBlock.getBoundingClientRect().right) : 9999, termuxBtns };
  });
  ok("Mobile390: 設定シート内に横はみ出しなし（ガイドのコード・Termux 1回スクリプト・2ステップカード・ラインナップ7件/直DL12本/裏で導入12本が枠内）",
    setM.sheetSW <= setM.sheetCW + 1 && setM.docSW <= setM.winW + 1 && setM.codes.every((c) => c.sw <= c.cw + 1 && c.right <= 391) && setM.items.every((r) => r <= 391) && setM.count === 7 && setM.url === "http://127.0.0.1:8080/v1" && setM.setupRight <= 391 && setM.setupText.includes("~/.shortcuts/Start-QwenFree-Local.sh") && setM.dls.length === 12 && setM.dls.every((d) => d.right <= 391 && d.text.includes("GGUF を直接ダウンロード") && d.target === "_blank" && d.rel === "noopener noreferrer") &&
    setM.extCmd === EXPECT_TERMUX_CMD && setM.connRight <= 391 && setM.termuxBtns.length === 12 && setM.termuxBtns.every((b) => b.right <= 391 && b.text === "裏で導入（Termux）" && !b.disabled && b.svg),
    JSON.stringify({ sheet: [setM.sheetSW, setM.sheetCW], doc: [setM.docSW, setM.winW], count: setM.count, dls: setM.dls.length, maxDlRight: Math.max(...setM.dls.map((d) => d.right)), setupRight: setM.setupRight, connRight: setM.connRight, termuxBtnCount: setM.termuxBtns.length, maxTermuxRight: Math.max(...setM.termuxBtns.map((b) => b.right)), codes: setM.codes }));
  await page.screenshot({ path: path.join(OUT, "local-mobile-settings.png") });
  /* Termux 1回セットアップ枠とラインナップが見える位置へスクロール */
  await page.evaluate(() => document.getElementById("termux-setup-block").scrollIntoView({ block: "start" }));
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(OUT, "local-mobile-lineup.png") });
  await page.evaluate(() => document.getElementById("termux-setup-block").scrollIntoView({ block: "center" }));
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(OUT, "local-mobile-termux-setup.png") });
  /* アプリ更新（GitHub Releases）: 390px でも更新あり表示とリンク・遷移を検証 */
  await verifyUpdater(page, ghRequests, "Mobile390", report);
  await page.screenshot({ path: path.join(OUT, "local-mobile-updater.png") });
  await page.click("#settings-close");
  await page.waitForTimeout(250);

  /* 送信（モバイル）: 図書館 100 注入 ＋ デュアル 2 枠 */
  const req = await sendAndWait(page, T2, STREAM1, 1);
  const u = String(req.messages[req.messages.length - 1].content || "");
  const tile = await readLastTile(page);
  const bubble = await page.evaluate(() => { const b = [...document.querySelectorAll("#chat .row.ai .bubble")]; return b.length ? b[b.length - 1].textContent : ""; });
  ok("Mobile390: 送信で AI図書館 100 の <memo> が注入され、応答の <memo> が 2 枠に分離される",
    req.model === "local-model" && u.startsWith("<memo>\n[AI図書館 100 ゲーム実装]") && u.endsWith("</memo>\n\n" + T2) &&
    tile && /dual/.test(tile.cls) && tile.memoText.includes("- 制約: 変数名は短く") && !tile.memoText.includes("<memo>") && bubble.includes("function isHit") && !bubble.includes("<memo>"),
    JSON.stringify({ model: req.model, memo: tile && tile.memoText, head: u.slice(0, 100) }));

  const after = await page.evaluate(() => {
    const t = [...document.querySelectorAll("#chat .think")].pop();
    const r = t ? t.getBoundingClientRect() : null;
    return { docSW: document.documentElement.scrollWidth, winW: window.innerWidth, tileRight: r ? Math.round(r.right) : 0, tileLeft: r ? Math.round(r.left) : 0 };
  });
  ok("Mobile390: 2枠タイル表示後も横はみ出しなし", after.docSW <= after.winW + 1 && after.tileRight <= 390 + 1 && after.tileLeft >= 0, JSON.stringify(after));

  await page.evaluate(() => { const ts = [...document.querySelectorAll("#chat .think")]; const t = ts[ts.length - 1]; if (t && !t.classList.contains("open")) t.querySelector(".think-head").click(); t.scrollIntoView({ block: "center" }); });
  await page.waitForTimeout(450);
  await page.screenshot({ path: path.join(OUT, "local-mobile.png") });

  /* v6.10.2 Mobile390: delta.content の <think>＋<memo> がストリーミング中に自動で開いて2枠ライブ表示 */
  await setChunks(page, STREAM_THINK);
  await page.fill("#input", "思考タグ付きの応答をテストして");
  await page.click("#send");
  await page.waitForFunction(() => {
    const ts = [...document.querySelectorAll("#chat .think")];
    const t = ts[ts.length - 1];
    if (!t || !t.classList.contains("open")) return false;
    const m = t.querySelector(".think-main-md");
    const mm = t.querySelector(".think-memo-text");
    const bs = [...document.querySelectorAll("#chat .row.ai .bubble")];
    const bl = bs.length ? bs[bs.length - 1].textContent : "";
    return !!(m && m.textContent.includes("思考中: まずは条件を整理する。") && mm && mm.textContent.includes("変数名は短く") && bl === "本文です。");
  }, null, { timeout: 15000 });
  const mLiveThink = await readTileDetail(page);
  const mLiveBubbleThink = await readLastBubble(page);
  ok("Mobile390: delta.content の <think>＋<memo>: ストリーミング中に思考欄が自動で開き、2枠ともライブ表示・本文にタグなし",
    mLiveThink && mLiveThink.open && mLiveThink.live && mLiveThink.dual && mLiveThink.bodyH > 40 && mLiveThink.mainH > 0 && mLiveThink.memoH > 0 &&
    mLiveThink.mainMdText.includes("思考中: まずは条件を整理する。") && mLiveThink.memoText.includes("重要メモ: 変数名は短く") && !mLiveThink.hasTags && mLiveBubbleThink === "本文です。" &&
    mLiveThink.docSW <= mLiveThink.winW + 1,
    JSON.stringify({ cls: mLiveThink && mLiveThink.cls, bodyH: mLiveThink && mLiveThink.bodyH, main: mLiveThink && mLiveThink.mainMdText, memo: mLiveThink && mLiveThink.memoText, doc: mLiveThink && [mLiveThink.docSW, mLiveThink.winW] }));
  await page.evaluate(() => { const ts = [...document.querySelectorAll("#chat .think")]; const t = ts[ts.length - 1]; t.scrollIntoView({ block: "center" }); });
  await page.waitForTimeout(220);
  await page.screenshot({ path: path.join(OUT, "local-think-visible-mobile.png") });
  await waitTilesDone(page, 2);
  const mDoneThink = await readTileDetail(page);
  const mDoneBubbleThink = await readLastBubble(page);
  ok("Mobile390: <think>＋<memo> 完了後は2枠に分離・本文は「本文です。」のみ・自動折りたたみ・横はみ出しなし",
    mDoneThink && mDoneThink.done && mDoneThink.dual && !mDoneThink.hasTags && !mDoneThink.open && mDoneBubbleThink === "本文です。" &&
    mDoneThink.memoText === "重要メモ: 変数名は短く" && mDoneThink.docSW <= mDoneThink.winW + 1,
    JSON.stringify({ cls: mDoneThink && mDoneThink.cls, label: mDoneThink && mDoneThink.label, memo: mDoneThink && mDoneThink.memoText, bubble: mDoneBubbleThink }));

  /* v6.10.2 Mobile390: delta.reasoning_content に <memo> を混ぜた場合 */
  await setChunks(page, STREAM_REASONING);
  await page.fill("#input", "推論フィールドの思考テストをして");
  await page.click("#send");
  await page.waitForFunction(() => {
    const ts = [...document.querySelectorAll("#chat .think")];
    const t = ts[ts.length - 1];
    if (!t || !t.classList.contains("open")) return false;
    const m = t.querySelector(".think-main-md");
    const mm = t.querySelector(".think-memo-text");
    const bs = [...document.querySelectorAll("#chat .row.ai .bubble")];
    const bl = bs.length ? bs[bs.length - 1].textContent : "";
    return !!(m && m.textContent.includes("推論のまとめ。") && mm && mm.textContent.includes("理由メモ: ここを強調") && bl === "推論の本文です。");
  }, null, { timeout: 15000 });
  const mLiveReason = await readTileDetail(page);
  ok("Mobile390: delta.reasoning_content の <memo>: 思考欄が自動で開き、思考メインと重要メモに分離してライブ表示",
    mLiveReason && mLiveReason.open && mLiveReason.live && mLiveReason.dual && mLiveReason.bodyH > 40 && mLiveReason.mainH > 0 && mLiveReason.memoH > 0 &&
    mLiveReason.mainMdText.includes("推論で考える。") && mLiveReason.memoText.includes("理由メモ: ここを強調") && !mLiveReason.hasTags,
    JSON.stringify({ cls: mLiveReason && mLiveReason.cls, main: mLiveReason && mLiveReason.mainMdText, memo: mLiveReason && mLiveReason.memoText, hasTags: mLiveReason && mLiveReason.hasTags }));
  await waitTilesDone(page, 3);
  const mDoneReason = await readTileDetail(page);
  const mDoneBubbleReason = await readLastBubble(page);
  ok("Mobile390: delta.reasoning_content の <memo> 完了後、2枠分離・本文「推論の本文です。」のみ・タグ残存なし",
    mDoneReason && mDoneReason.done && mDoneReason.dual && !mDoneReason.hasTags && mDoneBubbleReason === "推論の本文です。" &&
    mDoneReason.mainMdText.includes("推論のまとめ。（補足の思考）") && mDoneReason.memoText === "理由メモ: ここを強調",
    JSON.stringify({ cls: mDoneReason && mDoneReason.cls, main: mDoneReason && mDoneReason.mainMdText, memo: mDoneReason && mDoneReason.memoText, bubble: mDoneBubbleReason }));

  /* v6.10.2 Mobile390: 非推論モデル相当（思考トークンも <memo> も無し） */
  await sendAndWait(page, "ふつうの挨拶をして", STREAM_PLAIN, 4);
  const mDonePlain = await readTileDetail(page);
  const mDoneBubblePlain = await readLastBubble(page);
  ok("Mobile390: 非推論モデル相当でも UI は壊れず、本文だけ表示・豪華な枠は完了状態で折りたたみ",
    mDonePlain && mDonePlain.done && !mDonePlain.live && !mDonePlain.hasTags && mDoneBubblePlain === "こんにちは、本文だけの応答です。" &&
    mDonePlain.label.includes("完了（") && mDonePlain.bodyH <= 1 && !mDonePlain.dual && mDonePlain.docSW <= mDonePlain.winW + 1,
    JSON.stringify({ cls: mDonePlain && mDonePlain.cls, label: mDonePlain && mDonePlain.label, bubble: mDoneBubblePlain }));

  /* Mobile390: コンポーザーのモデル選択（無検閲7本セクション）の表示・操作・横はみ出しなし */
  await page.click("#op-model");
  await page.waitForSelector("#op-model-panel.open .op-lineup-item", { timeout: 10000 });
  await page.waitForTimeout(250);
  const menuM = await page.evaluate(() => {
    const panel = document.getElementById("op-model-panel");
    const items = [...panel.querySelectorAll(".op-lineup-item")];
    const dls = [...panel.querySelectorAll(".op-lineup-item .op-dl")].map((a) => ({ href: a.getAttribute("href"), target: a.getAttribute("target"), rel: a.getAttribute("rel"), text: a.textContent.trim(), svg: !!a.querySelector("svg"), right: Math.round(a.getBoundingClientRect().right) }));
    return { count: items.length, dls, selects: panel.querySelectorAll(".op-lineup-select").length, gotos: panel.querySelectorAll(".op-lineup-goto").length,
      emoji: /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(panel.querySelector(".op-lineup").textContent || ""),
      panelSW: panel.scrollWidth, panelCW: panel.clientWidth, docSW: document.documentElement.scrollWidth, winW: window.innerWidth,
      right: Math.max(...items.map((i) => Math.round(i.getBoundingClientRect().right))), maxDlRight: Math.max(...dls.map((d) => d.right)) };
  });
  ok("Mobile390: コンポーザーのモデル選択に無検閲7本セクション（GGUF DL 12本・選択・設定で見る／導入・横はみ出しなし・絵文字なし）",
    menuM.count === 7 && menuM.dls.length === 12 && menuM.dls.every((d) => /^https:\/\/huggingface\.co\/[^\s]+\/resolve\/main\/[^\s]+$/.test(d.href || "") && d.target === "_blank" && d.rel === "noopener noreferrer" && d.text === "GGUF DL" && d.svg && d.right <= 391) && menuM.selects === 7 && menuM.gotos === 7 && !menuM.emoji && menuM.panelSW <= menuM.panelCW + 1 && menuM.docSW <= menuM.winW + 1 && menuM.right <= 391 && menuM.maxDlRight <= 391,
    JSON.stringify({ count: menuM.count, dls: menuM.dls.length, selects: menuM.selects, gotos: menuM.gotos, emoji: menuM.emoji, sw: [menuM.panelSW, menuM.panelCW], doc: [menuM.docSW, menuM.winW], right: menuM.right, maxDlRight: menuM.maxDlRight }));
  await page.screenshot({ path: path.join(OUT, "local-mobile-model-menu.png") });
  await page.click("#op-model-panel .op-lineup-item[data-model-id=\"1.7b\"] .op-lineup-select");
  await page.waitForTimeout(300);
  const pickedM = await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem("qwenfree-v6-settings-v1") || "{}");
    return { model: saved.model, text: document.getElementById("s-model-text").value, open: document.getElementById("op-model-panel").classList.contains("open") };
  });
  ok("Mobile390: コンポーザーの「選択」でモデル名が入力欄の選択中モデルへセットされる",
    pickedM.model === "LFM3-1.7B-Heretic-Abliterated-Q4_K_M.gguf" && pickedM.text === pickedM.model && !pickedM.open,
    JSON.stringify(pickedM));
  await page.click("#op-model");
  await page.waitForSelector("#op-model-panel.open .op-lineup-item", { timeout: 10000 });
  await page.click("#op-model-panel .op-lineup-item[data-model-id=\"1.5b\"] .op-lineup-goto");
  await page.waitForTimeout(550);
  const gotoM = await page.evaluate(() => {
    const panel = document.getElementById("settings-panel");
    const card = document.getElementById("lm-1.5b");
    const r = card ? card.getBoundingClientRect() : null;
    return { settingsOpen: panel && !panel.hidden, menuOpen: document.getElementById("op-model-panel").classList.contains("open"), activeId: document.activeElement ? document.activeElement.id : "", cardTop: r ? Math.round(r.top) : null, cardBottom: r ? Math.round(r.bottom) : null, winH: window.innerHeight };
  });
  ok("Mobile390: 「設定で見る／導入」で設定が開き該当カード（1.5B）へスクロール・フォーカス・横はみ出しなし",
    gotoM.settingsOpen && !gotoM.menuOpen && gotoM.activeId === "lm-1.5b" && gotoM.cardTop >= 0 && gotoM.cardTop < gotoM.winH && gotoM.cardBottom <= gotoM.winH + 1,
    JSON.stringify(gotoM));
  await page.click("#preset-llama");
  await page.waitForTimeout(350);
  await page.click("#settings-close");
  await page.waitForTimeout(200);

  const st = await page.evaluate(() => ({ errs: window.__errs, csp: window.__csp, blocked: window.__blocked }));
  report.mobile = { base: { doc: [base.docSW, base.winW] }, setM: { sheet: [setM.sheetSW, setM.sheetCW], count: setM.count }, blocked: st.blocked };
  ok("Mobile390: 外部リクエスト（モック以外）0・JS例外0・CSP違反0",
    st.blocked.length === 0 && st.errs.length === 0 && st.csp.length === 0,
    JSON.stringify({ blocked: st.blocked, errs: st.errs, csp: st.csp }));
  const unknownConsole = consoleErrors.filter((x) => !/favicon|ERR_FILE_NOT_FOUND/i.test(x));
  ok("Mobile390: 想定外の console エラー 0", unknownConsole.length === 0, JSON.stringify(unknownConsole.slice(0, 5)));
  await ctx.close();
}


/* ---------- v6.10.3: Termux 裏ワンタップ導入（モック window.QwenFreeTermux・オンライン／オフライン・PC／390px） ---------- */
async function verifyTermux(browser, url, report) {
  const out = {};

  /* ===== PC 1440x900 ===== */
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(url).origin });
    await ctx.addInitScript(TERMUX_MOCK_INIT);
    await ctx.addInitScript(INIT);
    const hfRequests = [];
    await ctx.route("https://huggingface.co/**", (route) => { hfRequests.push(route.request().url()); route.abort(); });
    const consoleErrors = [];
    const page = await ctx.newPage();
    page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
    page.on("pageerror", (e) => consoleErrors.push("pageerror: " + String(e)));
    await page.goto(url, { waitUntil: "load", timeout: 45000 });
    await waitWelcome(page);

    await page.click("#settings-btn");
    await page.waitForSelector("#settings-panel:not([hidden])", { timeout: 8000 });
    await page.waitForTimeout(300);

    /* 2ステップ設定カード */
    const step = await page.evaluate(() => {
      const blk = document.getElementById("termux-connect-block");
      const r = blk.getBoundingClientRect();
      return {
        cmd: document.getElementById("guide-cmd-termux-external").textContent,
        steps: blk.querySelectorAll(".termux-step").length,
        permText: document.getElementById("termux-open-permissions").textContent.trim(),
        note: document.getElementById("termux-connect-note").textContent,
        right: Math.round(r.right), winW: window.innerWidth,
        emoji: /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(blk.textContent || ""),
      };
    });
    ok("Termux-PC: 初回2ステップ設定カード（Step1 コマンド・Step2「アプリ権限を開く」・絵文字なし・はみ出しなし）",
      step.cmd === EXPECT_TERMUX_CMD && step.steps === 2 && step.permText === "アプリ権限を開く" && step.note.includes("Termux環境でコマンドを実行") && !step.emoji && step.right <= step.winW + 1,
      JSON.stringify(step));

    await page.click("#guide-copy-termux-external");
    await page.waitForTimeout(200);
    const stepCopy = await page.evaluate(async () => {
      const btn = document.getElementById("guide-copy-termux-external");
      let clip = ""; try { clip = await navigator.clipboard.readText(); } catch (e) {}
      return { text: btn.textContent, clip };
    });
    ok("Termux-PC: Step1 コピーボタンで allow-external-apps コマンドがクリップボードへ入る",
      stepCopy.text === "コピーしました" && stepCopy.clip === EXPECT_TERMUX_CMD, JSON.stringify({ text: stepCopy.text, clipLen: stepCopy.clip.length }));

    await page.click("#termux-open-permissions");
    await page.waitForTimeout(200);
    const stepPerm = await page.evaluate(() => ({
      permCalls: window.__termuxMock.permCalls,
      status: document.getElementById("termux-connect-status").textContent,
      ok: document.getElementById("termux-connect-status").classList.contains("ok"),
    }));
    ok("Termux-PC: 2ステップの「アプリ権限を開く」で openAppPermissions() が呼ばれ案内が表示される",
      stepPerm.permCalls === 1 && stepPerm.status.includes("アプリ設定を開きました") && stepPerm.ok, JSON.stringify(stepPerm));

    /* オンライン＋権限許可済み: 裏で導入ボタン有効 */
    const lm = await page.evaluate(() => {
      const btns = [...document.querySelectorAll("#llama-models .lm-termux")];
      return {
        count: btns.length, disabled: btns.filter((b) => b.disabled).length,
        labels: btns.map((b) => b.textContent.trim()), svgs: btns.filter((b) => b.querySelector("svg")).length,
        maxRight: Math.max(...btns.map((b) => Math.round(b.getBoundingClientRect().right))), winW: window.innerWidth,
        emoji: /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(document.getElementById("llama-models").textContent || ""),
      };
    });
    ok("Termux-PC: オンライン＋権限許可済み → 設定ラインナップ全12バリアントの「裏で導入（Termux）」が有効（SVG・絵文字なし・はみ出しなし）",
      lm.count === 12 && lm.disabled === 0 && lm.labels.every((t) => t === "裏で導入（Termux）") && lm.svgs === 12 && !lm.emoji && lm.maxRight <= lm.winW + 1,
      JSON.stringify(lm));

    await page.evaluate(() => { document.querySelector("[id='lm-1.5b'] .lm-termux").scrollIntoView({ block: "center" }); });
    await page.waitForTimeout(150);
    await page.click("[id='lm-1.5b'] .lm-termux");
    await page.waitForTimeout(200);
    const started = await page.evaluate(() => {
      const b = document.querySelector("[id='lm-1.5b'] .lm-termux");
      const st = document.getElementById("llama-models-status");
      return {
        calls: window.__termuxMock.calls.slice(),
        status: st.textContent, ok: st.classList.contains("ok"),
        btnDisabled: b.disabled, btnRunning: b.classList.contains("running"),
      };
    });
    const c0 = started.calls[0] || {};
    const HF15 = "https://huggingface.co/mradermacher/Qwen2.5-1.5B-Instruct-abliterated-i1-GGUF/resolve/main/Qwen2.5-1.5B-Instruct-abliterated.i1-IQ2_XXS.gguf";
    ok("Termux-PC: 「裏で導入（Termux）」タップで installModel が正しい引数で呼ばれる（repo/quant/filename/HF url/startServer=true）",
      started.calls.length === 1 && c0.repo === "mradermacher/Qwen2.5-1.5B-Instruct-abliterated-i1-GGUF" && c0.quant === "IQ2_XXS" &&
      c0.filename === "Qwen2.5-1.5B-Instruct-abliterated.i1-IQ2_XXS.gguf" && c0.url === HF15 && c0.startServer === true &&
      started.status.includes("バックグラウンド導入を開始") && started.ok && started.btnDisabled && started.btnRunning,
      JSON.stringify(started));

    const done = await page.evaluate(() => {
      window.__qfTermuxResult(JSON.stringify({ ok: true, event: "result", exitCode: 0, message: "モデル導入＆起動完了", stdout: "QF_DL_DONE\nQF_SERVER_STARTED\n", stderr: "" }));
      const b = document.querySelector("[id='lm-1.5b'] .lm-termux");
      const st = document.getElementById("llama-models-status");
      return { status: st.textContent, ok: st.classList.contains("ok"), btnDisabled: b.disabled, btnRunning: b.classList.contains("running") };
    });
    ok("Termux-PC: window.__qfTermuxResult 完了通知で「モデル導入＆起動完了」が表示され、ボタンが復帰する",
      done.status === "モデル導入＆起動完了" && done.ok && !done.btnDisabled && !done.btnRunning, JSON.stringify(done));

    const noLlama = await page.evaluate(() => {
      window.__qfTermuxResult(JSON.stringify({ ok: true, event: "result", exitCode: 0, stdout: "NO_LLAMA_CPP\nQF_DL_DONE\nNO_LLAMA_CPP\n", stderr: "" }));
      return document.getElementById("llama-models-status").textContent;
    });
    ok("Termux-PC: 完了通知に message が無くても stdout から「DL完了（llama-server は未導入）」と案内する",
      noLlama === "DL完了（llama-server は未導入）", noLlama);

    const failRes = await page.evaluate(() => {
      window.__qfTermuxResult(JSON.stringify({ ok: false, event: "result", exitCode: 1, stdout: "QF_DL_FAILED\n", stderr: "curl: (22)" }));
      const st = document.getElementById("llama-models-status");
      return { status: st.textContent, err: st.classList.contains("err") };
    });
    ok("Termux-PC: 失敗の完了通知はエラー表示（「ダウンロードに失敗しました」）",
      failRes.err && failRes.status.includes("ダウンロードに失敗しました"), JSON.stringify(failRes));

    /* コンポーザーのモデル選択メニュー */
    await page.click("#settings-close");
    await page.waitForTimeout(200);
    await page.click("#op-model");
    await page.waitForSelector("#op-model-panel.open .op-lineup-item", { timeout: 10000 });
    await page.waitForTimeout(250);
    const op = await page.evaluate(() => {
      const btns = [...document.querySelectorAll("#op-model-panel .op-termux")];
      const panel = document.getElementById("op-model-panel");
      return {
        count: btns.length, disabled: btns.filter((b) => b.disabled).length,
        labels: btns.map((b) => b.textContent.trim()), svgs: btns.filter((b) => b.querySelector("svg")).length,
        maxRight: Math.max(...btns.map((b) => Math.round(b.getBoundingClientRect().right))), winW: window.innerWidth,
        panelSW: panel.scrollWidth, panelCW: panel.clientWidth,
        emoji: /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(panel.querySelector(".op-lineup").textContent || ""),
      };
    });
    ok("Termux-PC: コンポーザーのモデル選択にも全12バリアントの「裏で導入（Termux）」が有効（SVG・絵文字なし・はみ出しなし）",
      op.count === 12 && op.disabled === 0 && op.labels.every((t) => t === "裏で導入（Termux）") && op.svgs === 12 && !op.emoji && op.maxRight <= op.winW + 1 && op.panelSW <= op.panelCW + 1,
      JSON.stringify(op));

    await page.evaluate(() => { document.querySelector('#op-model-panel .op-lineup-item[data-model-id="1.7b"] .op-termux').scrollIntoView({ block: "center" }); });
    await page.waitForTimeout(120);
    await page.click('#op-model-panel .op-lineup-item[data-model-id="1.7b"] .op-termux');
    await page.waitForTimeout(200);
    const opStarted = await page.evaluate(() => {
      const st = document.querySelector("#op-model-panel .op-lineup .op-termux-status");
      const calls = window.__termuxMock.calls;
      return { call: calls[calls.length - 1], count: calls.length, status: st.textContent, ok: st.classList.contains("ok") };
    });
    ok("Termux-PC: メニューの「裏で導入（Termux）」タップでも installModel が正しい引数で呼ばれ、メニュー内ステータスに表示",
      opStarted.count === 2 && opStarted.call.repo === "Vortecks/LFM3-1.7B-Heretic-Abliterated-GGUF" && opStarted.call.quant === "Q4_K_M" &&
      opStarted.call.filename === "LFM3-1.7B-Heretic-Abliterated-Q4_K_M.gguf" &&
      opStarted.call.url === "https://huggingface.co/Vortecks/LFM3-1.7B-Heretic-Abliterated-GGUF/resolve/main/LFM3-1.7B-Heretic-Abliterated-Q4_K_M.gguf" &&
      opStarted.call.startServer === true && opStarted.status.includes("バックグラウンド導入を開始") && opStarted.ok,
      JSON.stringify(opStarted));

    const opDone = await page.evaluate(() => {
      window.__qfTermuxResult(JSON.stringify({ ok: true, event: "result", exitCode: 0, stdout: "QF_DL_DONE\nQF_SERVER_ALREADY_RUNNING\n", stderr: "" }));
      const st = document.querySelector("#op-model-panel .op-lineup .op-termux-status");
      const st2 = document.getElementById("llama-models-status");
      return { status: st.textContent, ok: st.classList.contains("ok"), settingsStatus: st2.textContent };
    });
    ok("Termux-PC: メニュー内ステータスと設定側ステータスの両方に「モデル導入完了（llama-server は起動済み）」が表示される",
      opDone.status === "モデル導入完了（llama-server は起動済み）" && opDone.ok && opDone.settingsStatus === opDone.status, JSON.stringify(opDone));
    await page.click("#op-model");
    await page.waitForTimeout(200);

    /* 権限未許可 → 権限案内＋「アプリ権限を開く」ボタン */
    await page.evaluate(() => { window.__termuxMock.permission = false; });
    await page.click("#settings-btn");
    await page.waitForSelector("#settings-panel:not([hidden])", { timeout: 8000 });
    await page.waitForTimeout(250);
    await page.evaluate(() => { document.querySelector("[id='lm-1.5b'] .lm-termux").scrollIntoView({ block: "center" }); });
    await page.click("[id='lm-1.5b'] .lm-termux");
    await page.waitForTimeout(200);
    const permMissing = await page.evaluate(() => {
      const st = document.getElementById("llama-models-status");
      const next = st.nextSibling;
      const btn = next && next.classList && next.classList.contains("qf-termux-actions") ? next.querySelector(".qf-termux-perm-btn") : null;
      return { status: st.textContent, err: st.classList.contains("err"), hasBtn: !!btn, btnText: btn ? btn.textContent : "", calls: window.__termuxMock.calls.length };
    });
    ok("Termux-PC: 権限未許可 → 「権限が必要です」＋「アプリ権限を開く」ボタンが表示され、installModel は呼ばれない",
      permMissing.err && permMissing.status.includes("権限が必要です") && permMissing.hasBtn && permMissing.btnText === "アプリ権限を開く" && permMissing.calls === 2,
      JSON.stringify(permMissing));
    await page.click("#llama-models-status + .qf-termux-actions .qf-termux-perm-btn");
    await page.waitForTimeout(200);
    const permOpen = await page.evaluate(() => ({
      permCalls: window.__termuxMock.permCalls,
      status: document.getElementById("llama-models-status").textContent,
      ok: document.getElementById("llama-models-status").classList.contains("ok"),
    }));
    ok("Termux-PC: 権限案内の「アプリ権限を開く」押下で openAppPermissions() が呼ばれる",
      permOpen.permCalls === 2 && permOpen.status.includes("アプリ設定を開きました") && permOpen.ok, JSON.stringify(permOpen));

    /* Termux 未導入 */
    await page.evaluate(() => { window.__termuxMock.permission = true; window.__termuxMock.installed = false; });
    await page.evaluate(() => { document.querySelector("[id='lm-1.5b'] .lm-termux").scrollIntoView({ block: "center" }); });
    await page.click("[id='lm-1.5b'] .lm-termux");
    await page.waitForTimeout(200);
    const notInstalled = await page.evaluate(() => {
      const st = document.getElementById("llama-models-status");
      return { status: st.textContent, err: st.classList.contains("err"), calls: window.__termuxMock.calls.length };
    });
    ok("Termux-PC: Termux 未導入 → 「Termux を入れてください」の案内（installModel は呼ばれない）",
      notInstalled.err && notInstalled.status.includes("Termux を入れてください") && notInstalled.calls === 2, JSON.stringify(notInstalled));

    /* オフライン → ボタン無効化＋「オフライン中」、オンライン復帰で再有効化 */
    await page.evaluate(() => {
      window.__termuxMock.installed = true; window.__termuxMock.online = false;
      window.dispatchEvent(new Event("offline"));
    });
    await page.waitForTimeout(150);
    const offline = await page.evaluate(() => {
      const btns = [...document.querySelectorAll("#llama-models .lm-termux")];
      return { count: btns.length, disabled: btns.filter((b) => b.disabled).length, labels: btns.map((b) => b.textContent.trim()),
        sheetSW: document.getElementById("settings-panel").scrollWidth, sheetCW: document.getElementById("settings-panel").clientWidth };
    });
    ok("Termux-PC: オフライン → 設定ラインナップの「裏で導入（Termux）」12本すべて無効化され「オフライン中」表示",
      offline.count === 12 && offline.disabled === 12 && offline.labels.every((t) => t === "オフライン中") && offline.sheetSW <= offline.sheetCW + 1,
      JSON.stringify(offline));

    /* オフラインのままコンポーザーを開いても無効 */
    await page.click("#settings-close");
    await page.waitForTimeout(200);
    await page.click("#op-model");
    await page.waitForSelector("#op-model-panel.open .op-lineup-item", { timeout: 10000 });
    await page.waitForTimeout(250);
    const opOffline = await page.evaluate(() => {
      const btns = [...document.querySelectorAll("#op-model-panel .op-termux")];
      return { count: btns.length, disabled: btns.filter((b) => b.disabled).length, labels: btns.map((b) => b.textContent.trim()) };
    });
    ok("Termux-PC: オフライン時はコンポーザーの「裏で導入（Termux）」12本も無効化され「オフライン中」",
      opOffline.count === 12 && opOffline.disabled === 12 && opOffline.labels.every((t) => t === "オフライン中"), JSON.stringify(opOffline));

    /* オンライン復帰 → online イベントで再有効化 */
    await page.evaluate(() => { window.__termuxMock.online = true; window.dispatchEvent(new Event("online")); });
    await page.waitForTimeout(150);
    const onlineAgain = await page.evaluate(() => {
      const btns = [...document.querySelectorAll("#op-model-panel .op-termux")];
      return { disabled: btns.filter((b) => b.disabled).length, labels: btns.map((b) => b.textContent.trim()) };
    });
    ok("Termux-PC: オンライン復帰（online イベント）でボタンが再び有効になり「裏で導入（Termux）」へ戻る",
      onlineAgain.disabled === 0 && onlineAgain.labels.every((t) => t === "裏で導入（Termux）"), JSON.stringify(onlineAgain));
    await page.click("#op-model");
    await page.waitForTimeout(150);

    const st = await page.evaluate(() => ({
      errs: window.__errs, csp: window.__csp, blocked: window.__blocked,
      docSW: document.documentElement.scrollWidth, winW: window.innerWidth,
    }));
    report.termux = Object.assign(report.termux || {}, { pc: { lm, started: { calls: started.calls, status: started.status }, done, offline, opOffline, onlineAgain, errs: st.errs, csp: st.csp, blocked: st.blocked } });
    ok("Termux-PC: 外部リクエスト（モック以外）0・JS例外0・CSP違反0・横はみ出しなし",
      st.blocked.length === 0 && st.errs.length === 0 && st.csp.length === 0 && st.docSW <= st.winW + 1,
      JSON.stringify({ blocked: st.blocked, errs: st.errs, csp: st.csp, doc: [st.docSW, st.winW] }));
    const unknownConsole = consoleErrors.filter((x) => !/favicon|ERR_FILE_NOT_FOUND/i.test(x));
    ok("Termux-PC: 想定外の console エラー 0", unknownConsole.length === 0, JSON.stringify(unknownConsole.slice(0, 5)));
    await ctx.close();
  }

  /* ===== Mobile 390x844 ===== */
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    await ctx.addInitScript(TERMUX_MOCK_INIT);
    await ctx.addInitScript(INIT);
    const hfRequests = [];
    await ctx.route("https://huggingface.co/**", (route) => { hfRequests.push(route.request().url()); route.abort(); });
    const consoleErrors = [];
    const page = await ctx.newPage();
    page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
    page.on("pageerror", (e) => consoleErrors.push("pageerror: " + String(e)));
    await page.goto(url, { waitUntil: "load", timeout: 45000 });
    await waitWelcome(page);

    await page.click("#settings-btn");
    await page.waitForSelector("#settings-panel:not([hidden])", { timeout: 8000 });
    await page.waitForTimeout(300);
    const mb = await page.evaluate(() => {
      const sheet = document.getElementById("settings-panel");
      const conn = document.getElementById("termux-connect-block");
      const cmd = document.getElementById("guide-cmd-termux-external");
      const btns = [...document.querySelectorAll("#llama-models .lm-termux")];
      return {
        sheetSW: sheet.scrollWidth, sheetCW: sheet.clientWidth, docSW: document.documentElement.scrollWidth, winW: window.innerWidth,
        cmdText: cmd.textContent, cmdSW: cmd.scrollWidth, cmdCW: cmd.clientWidth, cmdRight: Math.round(cmd.getBoundingClientRect().right),
        connRight: Math.round(conn.getBoundingClientRect().right),
        btnCount: btns.length, btnDisabled: btns.filter((b) => b.disabled).length,
        btnMaxRight: Math.max(...btns.map((b) => Math.round(b.getBoundingClientRect().right))),
        btnLabels: btns.map((b) => b.textContent.trim()),
        emoji: /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(conn.textContent || ""),
        permBtn: document.getElementById("termux-open-permissions").getBoundingClientRect().toJSON(),
      };
    });
    ok("Termux-Mobile390: 2ステップカード・裏で導入ボタン12本が390px内に収まり、横はみ出しなし（オンライン＋権限許可済みで有効）",
      mb.sheetSW <= mb.sheetCW + 1 && mb.docSW <= mb.winW + 1 && mb.cmdText === EXPECT_TERMUX_CMD && mb.cmdSW <= mb.cmdCW + 1 && mb.cmdRight <= 391 &&
      mb.connRight <= 391 && mb.permBtn.right <= 391 && mb.btnCount === 12 && mb.btnDisabled === 0 &&
      mb.btnLabels.every((t) => t === "裏で導入（Termux）") && mb.btnMaxRight <= 391 && !mb.emoji,
      JSON.stringify({ sheet: [mb.sheetSW, mb.sheetCW], doc: [mb.docSW, mb.winW], cmd: [mb.cmdSW, mb.cmdCW, mb.cmdRight], connRight: mb.connRight, btnCount: mb.btnCount, btnDisabled: mb.btnDisabled, btnMaxRight: mb.btnMaxRight, emoji: mb.emoji }));

    await page.evaluate(() => { document.querySelector("[id='lm-1.5b'] .lm-termux").scrollIntoView({ block: "center" }); });
    await page.waitForTimeout(200);
    await page.click("[id='lm-1.5b'] .lm-termux");
    await page.waitForTimeout(200);
    const mStarted = await page.evaluate(() => {
      const st = document.getElementById("llama-models-status");
      const calls = window.__termuxMock.calls;
      const c = calls[calls.length - 1];
      return { count: calls.length, args: c, status: st.textContent };
    });
    const mDone = await page.evaluate(() => {
      window.__qfTermuxResult(JSON.stringify({ ok: true, event: "result", exitCode: 0, message: "モデル導入＆起動完了", stdout: "QF_DL_DONE\nQF_SERVER_STARTED\n", stderr: "" }));
      const st = document.getElementById("llama-models-status");
      return { status: st.textContent, ok: st.classList.contains("ok"), docSW: document.documentElement.scrollWidth, winW: window.innerWidth };
    });
    ok("Termux-Mobile390: タップで installModel 正しい引数呼び出し → __qfTermuxResult 完了通知で「モデル導入＆起動完了」表示・横はみ出しなし",
      mStarted.count === 1 && mStarted.args.filename === "Qwen2.5-1.5B-Instruct-abliterated.i1-IQ2_XXS.gguf" && mStarted.args.startServer === true &&
      mStarted.status.includes("バックグラウンド導入を開始") && mDone.status === "モデル導入＆起動完了" && mDone.ok && mDone.docSW <= mDone.winW + 1,
      JSON.stringify({ mStarted, mDone }));

    /* 390px スクリーンショット（1.5B カードの「裏で導入（Termux）」ボタンが見える位置） */
    await page.evaluate(() => { document.querySelector('[id="lm-1.5b"]').scrollIntoView({ block: "start" }); });
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(OUT, "local-termux-onetap-mobile.png") });

    /* 2ステップのアプリ権限ボタン（390px） */
    await page.evaluate(() => document.getElementById("termux-connect-block").scrollIntoView({ block: "center" }));
    await page.waitForTimeout(150);
    await page.click("#termux-open-permissions");
    await page.waitForTimeout(150);
    const mPerm = await page.evaluate(() => ({ permCalls: window.__termuxMock.permCalls, status: document.getElementById("termux-connect-status").textContent }));
    ok("Termux-Mobile390: 2ステップの「アプリ権限を開く」で openAppPermissions() が呼ばれる",
      mPerm.permCalls === 1 && mPerm.status.includes("アプリ設定を開きました"), JSON.stringify(mPerm));

    const st = await page.evaluate(() => ({ errs: window.__errs, csp: window.__csp, blocked: window.__blocked }));
    report.termux = Object.assign(report.termux || {}, { mobile: { mb: { doc: [mb.docSW, mb.winW], btnCount: mb.btnCount, btnMaxRight: mb.btnMaxRight }, mStarted, mDone, mPerm, errs: st.errs, csp: st.csp, blocked: st.blocked } });
    ok("Termux-Mobile390: 外部リクエスト（モック以外）0・JS例外0・CSP違反0",
      st.blocked.length === 0 && st.errs.length === 0 && st.csp.length === 0,
      JSON.stringify({ blocked: st.blocked, errs: st.errs, csp: st.csp }));
    const unknownConsole = consoleErrors.filter((x) => !/favicon|ERR_FILE_NOT_FOUND/i.test(x));
    ok("Termux-Mobile390: 想定外の console エラー 0", unknownConsole.length === 0, JSON.stringify(unknownConsole.slice(0, 5)));
    await ctx.close();
  }
}

async function verifyFileOffline(browser, report) {
  /* 単一HTMLを file:// で直接開いても動くか（APK の file:///android_asset/index.html 相当） */
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  await ctx.addInitScript(INIT);
  const consoleErrors = [];
  const page = await ctx.newPage();
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => consoleErrors.push("pageerror: " + String(e)));
  await page.goto("file:///workspace/qwenfree-local/index.html", { waitUntil: "load", timeout: 45000 });
  let okLoad = false;
  try {
    await page.waitForFunction(() => { const t = document.querySelector("#status-text"); return t && t.textContent.includes("接続OK"); }, null, { timeout: 15000 });
    okLoad = true;
  } catch (e) {}
  const info = await page.evaluate(() => ({ title: document.title, libVis: !!document.getElementById("op-library") && document.getElementById("op-library").offsetParent !== null, lineup: document.querySelectorAll("#llama-models .lm-item").length, errs: window.__errs, blocked: window.__blocked }));
  ok("単一HTML(file://): オフライン起動でも QwenFree ~Local が初期化され、ラインナップ7件が描画される",
    okLoad && info.title === "QwenFree ~Local" && info.lineup === 7 && info.errs.length === 0 && info.blocked.length === 0,
    JSON.stringify(info));
  report.fileOffline = info;
  await ctx.close();
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const { server, port } = await startServer();
  const URL = `http://127.0.0.1:${port}/QwenFree-Local.html`;
  const browser = await chromium.launch({
    executablePath: EXE,
    args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--font-render-hinting=none", "--allow-file-access-from-files"],
    env: { ...process.env, LD_LIBRARY_PATH: LIBS },
  });
  const report = { url: URL, startedAt: new Date().toISOString(), pc: {}, mobile: {}, results };
  try {
    await verifyPc(browser, URL, report);
    await verifyMobile(browser, URL, report);
    await verifyTermux(browser, URL, report);
    await verifyFileOffline(browser, report);
  } finally {
    await browser.close();
    server.close();
  }
  const pass = results.filter((r) => r.pass).length;
  report.summary = { total: results.length, pass, fail: results.length - pass };
  fs.writeFileSync(jsonOut, JSON.stringify(report, null, 2));
  console.log("SUMMARY", JSON.stringify(report.summary));
  process.exit(report.summary.fail ? 1 : 0);
})();
