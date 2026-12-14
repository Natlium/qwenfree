interface Env {
  ASSETS: Fetcher;
}

/**
 * アプリ本体（index.html / style.css / app.js）に付ける CSP。
 *
 * 合体版は HTML・CSS・JS を完全に分離し、インラインの
 * <script> / <style> / style="" / on*="..." を一切使わないため、
 * script-src / style-src を 'self' だけに絞った厳格なポリシーで全機能が動く。
 */
const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  // v6.4: 生成された画像・動画は、設定された API の https URL か data: / blob: で表示する
  "img-src 'self' data: blob: https:",
  "media-src 'self' data: blob: https:",
  "font-src 'self'",
  "connect-src 'self' https://qwenfree-relay.natlium0000.workers.dev https://www.bing.com https://html.duckduckgo.com https://api.github.com https:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * アーティファクト（AI が生成した HTML/SVG の実行サンドボックス）専用ページの CSP。
 *
 * このページは iframe（sandbox="allow-scripts" / allow-same-origin なし = 不透明オリジン）
 * の中だけで読み込まれ、document.write でアーティファクト本体を描画する。
 * アプリ本体と違い、生成コードのインライン script / style を実行する必要があるため
 * インラインだけを許可し、ネットワーク（connect-src）とオブジェクト埋め込みは禁止する。
 * v6.5: img-src / media-src は data: と blob: だけに絞った。アーティファクトから
 * 外部 URL の画像・動画を読むと、URL に情報を載せた「画像ビーコン」で外へ漏らせて
 * しまうため。SVG（data:）、canvas、Blob（fetch なしで生成したもの）は従来どおり動く。
 * 親ページが frame-ancestors で守られているので、このページを外部サイトに埋め込ませない
 * よう frame-ancestors も自オリジン（room-chat）に限定する。
 */
const SANDBOX_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "media-src data: blob:",
  "font-src data:",
  "connect-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors https://room-chat.natlium0000.workers.dev",
].join("; ");

const COMMON_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "Cache-Control": "no-store",
};

const APP_HEADERS: Record<string, string> = {
  ...COMMON_HEADERS,
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": APP_CSP,
};

const SANDBOX_HEADERS: Record<string, string> = {
  ...COMMON_HEADERS,
  // X-Frame-Options は付けない（自サイトの iframe 内でのみ使うため）。
  // 外部サイトからの埋め込みは CSP の frame-ancestors で拒否する。
  "Content-Security-Policy": SANDBOX_CSP,
};

function harden(response: Response, headers: Record<string, string>): Response {
  const out = new Headers(response.headers);
  for (const [key, value] of Object.entries(headers)) out.set(key, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: out,
  });
}

const SANDBOX_PATH = "/artifact-sandbox.html";
const SANDBOX_PATH_ALIAS = "/artifact-sandbox";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const isSandbox = url.pathname === SANDBOX_PATH || url.pathname === SANDBOX_PATH_ALIAS;
    const asset = await env.ASSETS.fetch(request);
    return harden(asset, isSandbox ? SANDBOX_HEADERS : APP_HEADERS);
  },
} satisfies ExportedHandler<Env>;
