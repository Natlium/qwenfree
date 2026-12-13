/**
 * Web 検索（固定上流のみ）。
 *
 * 上流 URL はここで固定しており、リクエストから URL を受け付けない（SSRF 防止）。
 * 取得したページの HTML はそのまま返さず、タイトル・URL（http/https のみ）・
 * スニペットの配列に整形して返す。
 *
 * 上流の優先順:
 *   1. DuckDuckGo HTML（https://html.duckduckgo.com/html/）
 *   2. Wikipedia 検索 API（ja → en）
 *   3. DuckDuckGo Instant Answer API
 * どれも結果を返さない場合は空配列。
 */

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  source: string;
}

export interface SearchOutcome {
  results: SearchResult[];
  source: string;
}

const MAX_RESULTS = 8;
const MAX_TITLE_CHARS = 120;
const MAX_SNIPPET_CHARS = 240;
const UPSTREAM_TIMEOUT_MS = 6000;

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  laquo: "«",
  raquo: "»",
  copy: "©",
  reg: "®",
  trade: "™",
};

/** HTML エンティティを復号する（名前付き・10進・16進） */
function decodeEntities(input: string): string {
  return String(input).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith("#")) {
      const hex = body[1] === "x" || body[1] === "X";
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return "";
        }
      }
      return "";
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named == null ? whole : named;
  });
}

/** タグを落として 1 行のテキストにする */
function stripTags(input: string): string {
  return String(input)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 制御文字・余分な空白を落とし、長さを制限する */
function clean(input: string, maxChars: number): string {
  return String(input)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

const PRIVATE_HOST =
  /^(localhost|.*\.localhost|.*\.local|.*\.internal|0\.0\.0\.0|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?|\[?fc|\[?fd|\[?fe80)/i;

/**
 * 検索結果の URL を http/https に限定する。
 * DuckDuckGo のリダイレクト（//duckduckgo.com/l/?uddg=...）は実 URL に展開する。
 */
function safeUrl(raw: string): string | null {
  let value = decodeEntities(raw).trim();
  if (!value) return null;
  try {
    const parsed = new URL(value, "https://duckduckgo.com/");
    const wrapped = parsed.searchParams.get("uddg");
    if (wrapped) {
      const inner = new URL(wrapped);
      return finalizeUrl(inner);
    }
    return finalizeUrl(parsed);
  } catch {
    return null;
  }
}

function finalizeUrl(u: URL): string | null {
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (!u.hostname || PRIVATE_HOST.test(u.hostname)) return null;
  u.hash = "";
  const out = u.toString();
  return out.length > 512 ? out.slice(0, 512) : out;
}

/** 1 つの <a ...> タグから属性を取り出す */
function anchorInfo(tag: string): { href: string; className: string; inner: string } | null {
  const open = tag.match(/^<a\b([^>]*)>/i);
  if (!open) return null;
  const attrs = open[1];
  const href = (attrs.match(/\bhref\s*=\s*"([^"]*)"/i) || attrs.match(/\bhref\s*=\s*'([^']*)'/i))?.[1] || "";
  const className = (attrs.match(/\bclass\s*=\s*"([^"]*)"/i) || attrs.match(/\bclass\s*=\s*'([^']*)'/i))?.[1] || "";
  return { href, className, inner: "" };
}

const ANCHOR_RE = /<a\b[^>]*>[\s\S]*?<\/a>/gi;

/** DuckDuckGo HTML の検索結果を解析する */
function parseDuckDuckGoHtml(html: string): SearchResult[] {
  const anchors: { href: string; className: string; inner: string }[] = [];
  let m: RegExpExecArray | null;
  while ((m = ANCHOR_RE.exec(html)) && anchors.length < 120) {
    const tag = m[0];
    const info = anchorInfo(tag);
    if (!info) continue;
    info.inner = tag.replace(/^<a\b[^>]*>/i, "").replace(/<\/a>$/i, "");
    anchors.push(info);
  }

  const results: SearchResult[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < anchors.length; i += 1) {
    const a = anchors[i];
    if (!/\bresult__a\b/.test(a.className)) continue;
    const url = safeUrl(a.href);
    if (!url || seen.has(url)) continue;
    const title = clean(stripTags(decodeEntities(a.inner)), MAX_TITLE_CHARS);
    if (!title) continue;
    let snippet = "";
    for (let j = i + 1; j < anchors.length && j <= i + 3; j += 1) {
      if (/\bresult__a\b/.test(anchors[j].className)) break;
      if (/\bresult__snippet\b/.test(anchors[j].className)) {
        snippet = clean(stripTags(decodeEntities(anchors[j].inner)), MAX_SNIPPET_CHARS);
        break;
      }
    }
    seen.add(url);
    results.push({ title, url, snippet, source: "duckduckgo" });
    if (results.length >= MAX_RESULTS) break;
  }
  return results;
}

async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** 1. DuckDuckGo HTML */
async function searchDuckDuckGo(query: string): Promise<SearchResult[]> {
  try {
    const res = await fetchWithTimeout("https://html.duckduckgo.com/html/", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "ja,en;q=0.8",
        "User-Agent": UA,
      },
      body: "q=" + encodeURIComponent(query) + "&kl=jp-jp",
    });
    if (!res.ok) return [];
    const html = await res.text();
    if (!html || html.length > 2_500_000) return [];
    return parseDuckDuckGoHtml(html);
  } catch {
    return [];
  }
}

/** 2. Wikipedia 検索 API（クエリの文字種で ja / en の順を決める） */
async function searchWikipedia(query: string): Promise<SearchResult[]> {
  const japanese = /[\u3040-\u30ff\u3400-\u9fff]/.test(query);
  const langs = japanese ? ["ja", "en"] : ["en", "ja"];
  for (const lang of langs) {
    try {
      const api =
        `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&format=json&utf8=1` +
        `&srlimit=${MAX_RESULTS}&srprop=snippet|timestamp&srsearch=` +
        encodeURIComponent(query);
      const res = await fetchWithTimeout(api, {
        headers: { Accept: "application/json", "User-Agent": "QwenFreeRelay/1.0 (search)" },
      });
      if (!res.ok) continue;
      const data = (await res.json()) as {
        query?: { search?: { title?: unknown; snippet?: unknown }[] };
      };
      const hits = data?.query?.search;
      if (!Array.isArray(hits) || !hits.length) continue;
      const results: SearchResult[] = [];
      const seen = new Set<string>();
      for (const hit of hits) {
        const title = clean(String(hit?.title ?? ""), MAX_TITLE_CHARS);
        if (!title) continue;
        const url = `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`;
        if (seen.has(url)) continue;
        seen.add(url);
        results.push({
          title,
          url,
          snippet: clean(stripTags(decodeEntities(String(hit?.snippet ?? ""))), MAX_SNIPPET_CHARS),
          source: "wikipedia",
        });
        if (results.length >= MAX_RESULTS) break;
      }
      if (results.length) return results;
    } catch {
      /* 次の言語へ */
    }
  }
  return [];
}

/** 3. DuckDuckGo Instant Answer API（要約・関連トピック） */
async function searchDuckDuckGoInstant(query: string): Promise<SearchResult[]> {
  try {
    const api =
      "https://api.duckduckgo.com/?format=json&no_html=1&skip_disambig=1&q=" + encodeURIComponent(query);
    const res = await fetchWithTimeout(api, {
      headers: { Accept: "application/json", "User-Agent": UA },
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      AbstractText?: unknown;
      AbstractURL?: unknown;
      Heading?: unknown;
      RelatedTopics?: { Text?: unknown; FirstURL?: unknown }[];
    };
    const results: SearchResult[] = [];
    const seen = new Set<string>();
    const abstractUrl = safeUrl(String(data?.AbstractURL ?? ""));
    if (abstractUrl) {
      const title = clean(String(data?.Heading ?? query), MAX_TITLE_CHARS) || query;
      seen.add(abstractUrl);
      results.push({
        title,
        url: abstractUrl,
        snippet: clean(stripTags(String(data?.AbstractText ?? "")), MAX_SNIPPET_CHARS),
        source: "duckduckgo",
      });
    }
    for (const topic of data?.RelatedTopics || []) {
      if (results.length >= MAX_RESULTS) break;
      const url = safeUrl(String(topic?.FirstURL ?? ""));
      if (!url || seen.has(url)) continue;
      const text = clean(stripTags(String(topic?.Text ?? "")), MAX_SNIPPET_CHARS);
      if (!text) continue;
      seen.add(url);
      results.push({ title: text.slice(0, MAX_TITLE_CHARS), url, snippet: text, source: "duckduckgo" });
    }
    return results;
  } catch {
    return [];
  }
}

/** 上流を順に試し、最初に結果を返せたものを使う */
export async function searchWeb(query: string): Promise<SearchOutcome> {
  // DuckDuckGo と Wikipedia は固定上流なので並行して問い合わせる
  const [ddg, wiki] = await Promise.all([searchDuckDuckGo(query), searchWikipedia(query)]);
  if (ddg.length) return { results: ddg, source: "duckduckgo" };
  if (wiki.length) return { results: wiki, source: "wikipedia" };

  const instant = await searchDuckDuckGoInstant(query);
  if (instant.length) return { results: instant, source: "duckduckgo" };

  return { results: [], source: "none" };
}
