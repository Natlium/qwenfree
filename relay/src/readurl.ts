/**
 * v6.8: `GET /read-url?url=...` — ページを取得して読みやすい本文テキストにする。
 *
 * proto-type モードでユーザーが URL を貼ったとき、その中身をモデルに渡すために使う。
 * 中継 Worker から任意の URL を取りに行く機能なので、SSRF 対策を先に固める:
 *   - http:// / https:// だけ。URL にユーザー情報（user:pass@）は入れさせない。ポートは 80/443 のみ。
 *   - ホスト名は localhost / *.local / *.internal / *.localhost、メタデータ用の名前を拒否。
 *   - IP リテラルはそのまま、ホスト名は DNS over HTTPS（Cloudflare の 1.1.1.1）で A/AAAA を
 *     引いてから判定し、プライベート・ループバック・リンクローカル・CGNAT・マルチキャスト等を拒否。
 *   - リダイレクトは自分で追い（redirect: "manual"）、各ホップで同じ検証をする。最大 5 回。
 *   - 本文は 2MB まで、全体で 20 秒まで。HTML は script/style 等を落としてテキストにする。
 *
 * Cloudflare Workers には生の DNS 解決 API が無いため、ホスト名の検証は DoH の回答で行う。
 * 検証した IP に接続を固定することはできない（fetch が再度解決する）ため、DNS リバインディングを
 * 完全には排除できない。ここでは「明らかに内部を指す名前・IP」を通さないことを目的にしている。
 */

/** 取得する本文の上限（2MB） */
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** 全体のタイムアウト（20 秒） */
const TIMEOUT_MS = 20_000;
/** リダイレクトを追う回数の上限 */
const MAX_REDIRECTS = 5;
/** URL の長さ上限 */
const MAX_URL_CHARS = 2048;
/** 返すテキストの長さ上限（文字数。モデルに渡す前提なのでここで切る） */
const MAX_TEXT_CHARS = 20_000;
/** HTML タイトルの上限 */
const MAX_TITLE_CHARS = 200;
/** 受け付ける Content-Type（これ以外は「読めない」と返す） */
const TEXTUAL_TYPES = [
  "text/html",
  "application/xhtml+xml",
  "text/plain",
  "text/markdown",
  "text/x-markdown",
  "application/json",
  "text/csv",
  "application/xml",
  "text/xml",
];

/** 取得できなかった理由を、呼び出し側がそのまま status に使える形で持つ */
export class ReadUrlError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface ReadUrlResult {
  url: string;
  finalUrl: string;
  title: string;
  text: string;
  chars: number;
  truncated: boolean;
  contentType: string;
  hops: number;
}

/* ------------------------------------------------------------------ IP 判定 */

/** "1.2.3.4" → 32bit 整数（形式が違えば null） */
export function ipv4ToInt(ip: string): number | null {
  const parts = String(ip || "").split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = value * 256 + n;
  }
  return value >>> 0;
}

function inV4Range(value: number, cidr: string): boolean {
  const [base, bitsRaw] = cidr.split("/");
  const baseInt = ipv4ToInt(base);
  if (baseInt === null) return false;
  const bits = Number(bitsRaw);
  if (!Number.isFinite(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (value & mask) === (baseInt & mask);
}

/**
 * プライベート・予約済みの IPv4 か。
 * 10/8・172.16/12・192.168/16・127/8・169.254/16（メタデータ含む）に加えて、
 * 「そのままでは外に出ない／内部を指す」帯域もまとめて拒否する。
 */
const BLOCKED_V4 = [
  "0.0.0.0/8", // このネットワーク
  "10.0.0.0/8", // プライベート
  "100.64.0.0/10", // CGNAT（クラウドの内部アドレスに使われる）
  "127.0.0.0/8", // ループバック
  "169.254.0.0/16", // リンクローカル（169.254.169.254 = メタデータ）
  "172.16.0.0/12", // プライベート
  "192.0.0.0/24", // IETF 予約
  "192.0.2.0/24", // ドキュメント用
  "192.88.99.0/24", // 6to4 リレー
  "192.168.0.0/16", // プライベート
  "198.18.0.0/15", // ベンチマーク
  "198.51.100.0/24", // ドキュメント用
  "203.0.113.0/24", // ドキュメント用
  "224.0.0.0/4", // マルチキャスト
  "240.0.0.0/4", // 予約（255.255.255.255 を含む）
];

export function isBlockedIpv4(ip: string): boolean {
  const value = ipv4ToInt(ip);
  if (value === null) return true; // 解釈できないものは通さない
  return BLOCKED_V4.some((cidr) => inV4Range(value, cidr));
}

/** IPv6 を 8 個の 16bit 群に展開する（形式が違えば null） */
export function ipv6ToGroups(ip: string): number[] | null {
  let s = String(ip || "").trim().toLowerCase();
  if (!s.includes(":")) return null;
  // 末尾の IPv4 表記（::ffff:1.2.3.4）を 2 群に直す
  const v4Tail = s.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4Tail) {
    const value = ipv4ToInt(v4Tail[0]);
    if (value === null) return null;
    s = s.slice(0, v4Tail.index) + ((value >>> 16) & 0xffff).toString(16) + ":" + (value & 0xffff).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 && fill !== 0) return null;
  if (fill < 0) return null;
  const groups: number[] = [];
  for (const part of head) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  for (let i = 0; i < fill; i += 1) groups.push(0);
  for (const part of tail) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups.length === 8 ? groups : null;
}

/**
 * プライベート・予約済みの IPv6 か。
 * ::1・fc00::/7（ULA）・fe80::/10（リンクローカル）に加えて、IPv4 を埋め込む表記
 * （::ffff:0:0/96, 64:ff9b::/96, 2002::/16）は埋め込み先の IPv4 も検査する。
 */
export function isBlockedIpv6(ip: string): boolean {
  const g = ipv6ToGroups(ip);
  if (!g) return true;
  const allZero = g.every((n) => n === 0);
  if (allZero) return true; // ::
  if (g.slice(0, 7).every((n) => n === 0) && g[7] === 1) return true; // ::1
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 マルチキャスト
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32 ドキュメント用
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64
  const embedded = (hi: number, lo: number) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  // ::ffff:a.b.c.d（IPv4 射影）
  if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) {
    return isBlockedIpv4(embedded(g[6], g[7]));
  }
  // 64:ff9b::/96（NAT64）
  if (g[0] === 0x0064 && g[1] === 0xff9b && g.slice(2, 6).every((n) => n === 0)) {
    return isBlockedIpv4(embedded(g[6], g[7]));
  }
  // 2002::/16（6to4）は先頭 2 群の後ろに IPv4 を埋め込む
  if (g[0] === 0x2002) return isBlockedIpv4(embedded(g[1], g[2]));
  return false;
}

/** IP リテラルか（IPv4 / IPv6）。リテラルなら正規化した文字列を返す */
export function asIpLiteral(host: string): { kind: "v4" | "v6"; ip: string } | null {
  const h = String(host || "").replace(/^\[|\]$/g, "");
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    return ipv4ToInt(h) === null ? null : { kind: "v4", ip: h };
  }
  // 10 進 1 個の表記（2130706433）や 16 進・8 進は URL パーサーが正規化済みだが、
  // 念のため「数字だけ」のホストは IPv4 として解釈しない（不正として扱う）。
  if (h.includes(":")) {
    return ipv6ToGroups(h) ? { kind: "v6", ip: h } : null;
  }
  return null;
}

/* ------------------------------------------------------------------ URL 検証 */

/** 内部を指す名前（ホスト名で拒否するもの） */
const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
]);
const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".lan", ".intranet", ".corp"];

/** ホスト名の表記をそろえる（小文字・末尾ドット削除） */
function normalizeHost(host: string): string {
  return String(host || "").trim().toLowerCase().replace(/\.+$/, "");
}

/**
 * URL を受け取り、スキーム・ポート・ホスト名の時点で危険なものを弾く。
 * DNS 解決は別（resolveAndCheck）。
 */
export function parseTargetUrl(raw: string): URL {
  const input = String(raw || "").trim();
  if (!input) throw new ReadUrlError(400, "url（読みたいページの URL）が必要です。");
  if (input.length > MAX_URL_CHARS) throw new ReadUrlError(400, "URL が長すぎます。");
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new ReadUrlError(400, "URL の形式が正しくありません（例: https://example.com/page）。");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ReadUrlError(400, "http:// か https:// の URL だけを読み込めます。");
  }
  if (url.username || url.password) {
    throw new ReadUrlError(400, "URL にユーザー情報（user:pass@）は含められません。");
  }
  if (url.port && url.port !== "80" && url.port !== "443") {
    throw new ReadUrlError(400, "ポートは 80（http）か 443（https）だけを使えます。");
  }
  const host = normalizeHost(url.hostname);
  if (!host) throw new ReadUrlError(400, "URL にホスト名がありません。");
  if (BLOCKED_HOSTNAMES.has(host)) throw new ReadUrlError(403, "このホストは読み込めません（内部向けのアドレスです）。");
  if (BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new ReadUrlError(403, "このホストは読み込めません（内部向けのアドレスです）。");
  }
  const literal = asIpLiteral(host);
  if (literal) {
    const blocked = literal.kind === "v4" ? isBlockedIpv4(literal.ip) : isBlockedIpv6(literal.ip);
    if (blocked) throw new ReadUrlError(403, "このアドレスは読み込めません（内部向けのアドレスです）。");
  } else if (!/^[a-z0-9._-]+$/.test(host) || host.includes("_")) {
    // 記号を含むホスト名は URL パーサーの解釈揺れを招くので通さない
    throw new ReadUrlError(400, "ホスト名の形式が正しくありません。");
  }
  return url;
}

/** DoH で A / AAAA を引く（Cloudflare の 1.1.1.1。JSON 形式） */
async function resolveHost(host: string, signal: AbortSignal): Promise<string[]> {
  const out: string[] = [];
  for (const type of ["A", "AAAA"]) {
    let res: Response;
    try {
      res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
        headers: { Accept: "application/dns-json" },
        signal,
      });
    } catch {
      throw new ReadUrlError(502, "ホスト名を解決できませんでした。");
    }
    if (!res.ok) throw new ReadUrlError(502, "ホスト名を解決できませんでした。");
    const data = (await res.json().catch(() => null)) as { Answer?: Array<{ type?: number; data?: string }> } | null;
    for (const answer of data?.Answer || []) {
      const value = typeof answer?.data === "string" ? answer.data.trim() : "";
      if (!value) continue;
      // type 1 = A, 28 = AAAA
      if (answer.type === 1 && ipv4ToInt(value) !== null) out.push(value);
      if (answer.type === 28 && ipv6ToGroups(value)) out.push(value);
    }
  }
  return out;
}

/** ホスト名を解決し、内部を指すアドレスが 1 つでもあれば拒否する */
export async function resolveAndCheck(url: URL, signal: AbortSignal): Promise<void> {
  const host = normalizeHost(url.hostname);
  if (asIpLiteral(host)) return; // リテラルは parseTargetUrl で検査済み
  const addresses = await resolveHost(host, signal);
  if (!addresses.length) throw new ReadUrlError(502, "ホスト名を解決できませんでした（見つかりません）。");
  for (const address of addresses) {
    const blocked = address.includes(":") ? isBlockedIpv6(address) : isBlockedIpv4(address);
    if (blocked) throw new ReadUrlError(403, "このホストは読み込めません（内部向けのアドレスです）。");
  }
}

/* ------------------------------------------------------------------ HTML → テキスト */

/** 実体参照を戻す（よくあるものだけ。数値参照にも対応） */
export function decodeEntities(s: string): string {
  const named: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    middot: "・",
    hellip: "…",
    mdash: "—",
    ndash: "–",
    yen: "¥",
    copy: "©",
  };
  return String(s || "")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&([a-z]+);/gi, (m, name: string) => named[name.toLowerCase()] ?? m);
}

/** <title> を取り出す */
export function extractTitle(html: string): string {
  const m = String(html || "").match(/<title[^>]*>([\s\S]{0,1000}?)<\/title>/i);
  if (!m) return "";
  return decodeEntities(m[1])
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TITLE_CHARS);
}

/**
 * HTML を読みやすいテキストにする。
 * script / style / noscript / template / svg / iframe / object / embed は中身ごと落とし、
 * 見出し・段落・リスト・改行系のタグを改行に置き換えてからタグを外す。
 * （外部の HTML を正規表現で扱うので、DOMParser がある環境ではそちらを使う）
 */
export function htmlToText(html: string): string {
  let s = String(html || "");
  // コメントと、中身を読む意味のないブロック
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<(script|style|noscript|template|svg|canvas|iframe|object|embed|form|select|button)\b[\s\S]*?<\/\1\s*>/gi, " ");
  s = s.replace(/<(script|style|noscript|template|svg|canvas|iframe|object|embed)\b[^>]*\/?>/gi, " ");
  // 見出し・段落・改行系は改行にする
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/(p|div|section|article|header|footer|main|aside|nav|li|ul|ol|dl|dt|dd|tr|h[1-6]|blockquote|pre|table|thead|tbody|figure|figcaption)\s*>/gi, "\n");
  s = s.replace(/<(li|tr|h[1-6]|p|div|section|article|blockquote)\b[^>]*>/gi, "\n");
  s = s.replace(/<\/t[dh]\s*>/gi, " | ");
  // 残りのタグを外す
  s = s.replace(/<[^>]{0,2000}>/g, " ");
  s = decodeEntities(s);
  s = s
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return s;
}

/** 中身が HTML か（content-type か、本文の先頭で判断する） */
function looksLikeHtml(contentType: string, bodyHead: string): boolean {
  if (contentType.includes("html")) return true;
  if (contentType && !contentType.startsWith("text/") && !contentType.includes("xml") && !contentType.includes("json")) {
    return false;
  }
  return /^\s*(<!doctype html|<html|<head|<body|<meta|<div|<p\b)/i.test(bodyHead);
}

/* ------------------------------------------------------------------ 取得 */

async function readCapped(res: Response): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(0), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    const room = MAX_RESPONSE_BYTES - total;
    if (value.byteLength >= room) {
      chunks.push(value.subarray(0, room));
      total += room;
      truncated = true;
      try {
        await reader.cancel();
      } catch {
        /* 上限に達したので読むのをやめる */
      }
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, truncated };
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * URL を取得して読みやすいテキストにする。
 * 失敗は ReadUrlError（status 付き）で返す。
 */
export async function readUrl(rawUrl: string): Promise<ReadUrlResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    let current = parseTargetUrl(rawUrl);
    let hops = 0;
    let res: Response | null = null;
    while (true) {
      await resolveAndCheck(current, controller.signal);
      let hop: Response;
      try {
        hop = await fetch(current.toString(), {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: {
            Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8,*/*;q=0.5",
            "Accept-Language": "ja,en;q=0.8",
            // サイト側に「ブラウザ以外」と分かる最低限の身元だけ名乗る
            "User-Agent": "QwenFree-ReadUrl/1.0 (+https://room-chat.natlium0000.workers.dev)",
          },
        });
      } catch (err) {
        if (controller.signal.aborted) throw new ReadUrlError(504, "ページの取得が時間内に終わりませんでした。");
        throw new ReadUrlError(502, "ページを取得できませんでした。");
      }
      if (REDIRECT_STATUSES.has(hop.status)) {
        const location = hop.headers.get("Location") || "";
        try {
          await hop.body?.cancel();
        } catch {
          /* リダイレクトの本文は捨てる */
        }
        if (!location) throw new ReadUrlError(502, "リダイレクト先がありませんでした。");
        if (hops >= MAX_REDIRECTS) throw new ReadUrlError(508, "リダイレクトが多すぎます。");
        hops += 1;
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          throw new ReadUrlError(502, "リダイレクト先の URL が正しくありません。");
        }
        // 次のホップも同じ検査（スキーム・ポート・内部アドレス）
        current = parseTargetUrl(next.toString());
        continue;
      }
      res = hop;
      break;
    }
    if (!res) throw new ReadUrlError(502, "ページを取得できませんでした。");
    if (!res.ok) {
      try {
        await res.body?.cancel();
      } catch {
        /* 本文は要らない */
      }
      if (res.status === 404) throw new ReadUrlError(404, "ページが見つかりませんでした（404）。");
      if (res.status === 401 || res.status === 403) {
        throw new ReadUrlError(403, "このページは閲覧が制限されています（" + res.status + "）。");
      }
      throw new ReadUrlError(502, "ページを取得できませんでした（HTTP " + res.status + "）。");
    }
    const contentType = String(res.headers.get("Content-Type") || "").toLowerCase().split(";")[0].trim();
    if (contentType && !TEXTUAL_TYPES.some((t) => contentType.startsWith(t))) {
      try {
        await res.body?.cancel();
      } catch {
        /* 本文は要らない */
      }
      throw new ReadUrlError(415, "この URL はテキストとして読めません（" + contentType + "）。");
    }
    const { bytes, truncated } = await readCapped(res);
    const body = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    const isHtml = looksLikeHtml(contentType, body.slice(0, 400));
    const title = isHtml ? extractTitle(body) : "";
    const text = isHtml ? htmlToText(body) : body.replace(/\r\n?/g, "\n").trim();
    if (!text) throw new ReadUrlError(422, "このページから読めるテキストがありませんでした。");
    const clipped = text.length > MAX_TEXT_CHARS;
    return {
      url: String(rawUrl),
      finalUrl: current.toString(),
      title,
      text: clipped ? text.slice(0, MAX_TEXT_CHARS) : text,
      chars: text.length,
      truncated: truncated || clipped,
      contentType: contentType || (isHtml ? "text/html" : "text/plain"),
      hops,
    };
  } finally {
    clearTimeout(timer);
  }
}
