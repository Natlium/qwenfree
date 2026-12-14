/**
 * ニュース見出しの取得（固定上流のみ）。
 *
 * 上流 URL はここで固定しており、リクエストから URL を受け付けない（SSRF 防止）。
 * RSS（XML）は DOMParser を使わず、長さを制限した正規表現で <item> 単位に切り出し、
 * 取り出すのは見出し・https の URL・配信元・日時だけ。HTML タグは落とし、
 * エンティティは既知のものだけ復号する（外部の XML をそのまま画面に出さない）。
 *
 * 上流の優先順:
 *   1. Google News RSS（検索語あり）
 *   2. NHK ニュース RSS（検索語なしのときの代替）
 *   3. Yahoo!ニュース トピックス RSS（代替）
 */

export interface NewsItem {
  title: string;
  url: string;
  source: string;
  published: string;
}

export interface NewsOutcome {
  items: NewsItem[];
  source: string;
  query: string;
  /** 検索語に合う見出しが取れたか（トップニュースに切り替えたとき false） */
  matched: boolean;
}

const UPSTREAM_TIMEOUT_MS = 6500;
const MAX_ITEMS = 8;
const MAX_XML_CHARS = 1_500_000;
const MAX_TITLE_CHARS = 160;
const MAX_SOURCE_CHARS = 60;

const GOOGLE_NEWS = "https://news.google.com/rss/search";
const BING_NEWS = "https://www.bing.com/news/search";
const NHK_FEEDS = [
  "https://www.nhk.or.jp/rss/news/cat0.xml",
  "https://www.nhk.or.jp/rss/news/cat1.xml",
  "https://www.nhk.or.jp/rss/news/cat2.xml",
  "https://www.nhk.or.jp/rss/news/cat3.xml",
  "https://www.nhk.or.jp/rss/news/cat4.xml",
  "https://www.nhk.or.jp/rss/news/cat5.xml",
  "https://www.nhk.or.jp/rss/news/cat6.xml",
  "https://www.nhk.or.jp/rss/news/cat7.xml",
];
const YAHOO_FEED = "https://news.yahoo.co.jp/rss/topics/top-picks.xml";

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

function stripCdata(input: string): string {
  return String(input).replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, "$1");
}

function stripTags(input: string): string {
  return String(input)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function clean(input: string, maxChars: number): string {
  return String(input)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

/** <item> の中の 1 つのタグ（<tag>...</tag> または <tag attr="...">...</tag>）を取り出す */
function tagInner(block: string, tag: string): string {
  const re = new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + ">", "i");
  const m = block.match(re);
  return m ? stripCdata(m[1]) : "";
}

function tagAttr(block: string, tag: string, attr: string): string {
  const re = new RegExp("<" + tag + "\\s[^>]*\\b" + attr + "\\s*=\\s*[\"']([^\"']*)[\"'][^>]*>", "i");
  const m = block.match(re);
  return m ? decodeEntities(m[1]) : "";
}

function safeLink(raw: string): string | null {
  const value = decodeEntities(raw).trim();
  if (!/^https:\/\//i.test(value)) return null;
  const url = value.length > 600 ? value.slice(0, 600) : value;
  return url;
}

/** RSS の <item> を解析する */
function parseRss(xml: string, sourceLabel: string): NewsItem[] {
  const items: NewsItem[] = [];
  const re = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) && items.length < MAX_ITEMS * 3) {
    const block = m[1];
    const title = clean(decodeEntities(stripTags(tagInner(block, "title"))), MAX_TITLE_CHARS);
    const link = safeLink(tagInner(block, "link"));
    if (!title || !link) continue;
    const sourceName = clean(
      decodeEntities(stripTags(tagInner(block, "source"))) || tagAttr(block, "source", "url") || sourceLabel,
      MAX_SOURCE_CHARS,
    );
    const published = clean(tagInner(block, "pubDate"), 40);
    items.push({ title, url: link, source: sourceName || sourceLabel, published });
    if (items.length >= MAX_ITEMS) break;
  }
  return items;
}

async function fetchText(url: string, timeoutMs = UPSTREAM_TIMEOUT_MS): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        Accept: "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
        "Accept-Language": "ja,en;q=0.7",
        "User-Agent": "QwenFreeRelay/1.0 (news)",
      },
      signal: controller.signal,
      redirect: "follow",
    });
    if (!res.ok) return null;
    const text = await res.text();
    if (!text || text.length > MAX_XML_CHARS) return null;
    return text;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Google News の見出しは「タイトル - 配信元」の形なので、配信元の重複を落とす */
function tidyGoogleTitle(title: string, source: string): string {
  if (!source) return title;
  const suffix = " - " + source;
  return title.endsWith(suffix) ? title.slice(0, -suffix.length).trim() : title;
}

/** 検索語を、見出しとの照合用の小さい語に分解する（カタカナ・漢字・英数） */
function queryTerms(query: string): string[] {
  const terms: string[] = [];
  const push = (v: string) => {
    const t = v.trim().toLowerCase();
    if (t.length >= 2 && !terms.includes(t)) terms.push(t);
  };
  for (const part of query.split(/[\s　,、。・/]+/)) push(part);
  // 「AI の 最新ニュース」のような助詞だけの語は落とす
  return terms.filter((t) => !/^(の|を|は|が|に|で|と|最新|ニュース|話題|教えて|調べて)$/.test(t));
}

function pickMatched(items: NewsItem[], terms: string[]): NewsItem[] {
  if (!terms.length) return [];
  return items.filter((it) => {
    const hay = (it.title + " " + it.source).toLowerCase();
    return terms.some((t) => hay.includes(t));
  });
}

/** ニュース見出しを取得する。取れなければ空配列 */
export async function fetchNews(query: string): Promise<NewsOutcome> {
  const q = clean(query, 120);
  const terms = queryTerms(q);

  // 1. 国内の固定フィード（NHK のトップ＋分野）を先に取る（速い・確実）
  const feeds = await Promise.all(NHK_FEEDS.map((u) => fetchText(u)));
  const all: NewsItem[] = [];
  const seen = new Set<string>();
  for (const xml of feeds) {
    if (!xml) continue;
    for (const it of parseRss(xml, "NHK")) {
      if (seen.has(it.url)) continue;
      seen.add(it.url);
      all.push(it);
    }
  }

  const nhkMatched = pickMatched(all, terms).slice(0, MAX_ITEMS);
  if (nhkMatched.length) return { items: nhkMatched, source: "nhk", query: q, matched: true };

  // 2. 検索語に合う見出しが NHK に無いときだけ、検索つきの上流を短い待ち時間で試す
  if (q) {
    const googleUrl =
      GOOGLE_NEWS + "?q=" + encodeURIComponent(q) + "&hl=ja&gl=JP&ceid=JP:ja";
    const bingUrl =
      BING_NEWS + "?q=" + encodeURIComponent(q) + "&format=RSS&setlang=ja&cc=JP";
    const [googleXml, bingXml] = await Promise.all([
      fetchText(googleUrl, 2500),
      fetchText(bingUrl, 2500),
    ]);
    if (googleXml) {
      const items = parseRss(googleXml, "Google News").map((it) => ({
        ...it,
        title: tidyGoogleTitle(it.title, it.source),
      }));
      if (items.length) return { items, source: "google-news", query: q, matched: true };
    }
    if (bingXml) {
      const items = parseRss(bingXml, "Bing ニュース");
      if (items.length) return { items, source: "bing", query: q, matched: true };
    }
  }

  if (all.length) {
    return { items: all.slice(0, MAX_ITEMS), source: "nhk", query: q, matched: false };
  }

  // 最後の手段として Yahoo! のトピックス
  const yahooXml = await fetchText(YAHOO_FEED);
  if (yahooXml) {
    const items = parseRss(yahooXml, "Yahoo!ニュース");
    if (items.length) return { items, source: "yahoo", query: q, matched: false };
  }

  return { items: [], source: "none", query: q, matched: false };
}
