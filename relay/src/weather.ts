/**
 * 天気の取得（固定上流のみ）。
 *
 * - 地名検索: Open-Meteo Geocoding API
 * - 予報: Open-Meteo Forecast API
 * どちらも URL をここで固定しており、リクエストから URL を受け付けない（SSRF 防止）。
 * API キーは不要。返すのは整形した JSON だけで、上流の生データはそのまま返さない。
 *
 * タイムゾーンは日本向けに Asia/Tokyo を要求する（地点が別地域でも現地時刻で返る）。
 */

export interface WeatherPlace {
  name: string;
  admin: string;
  country: string;
  latitude: number;
  longitude: number;
  timezone: string;
}

export interface WeatherCurrent {
  time: string;
  temperature: number | null;
  apparent: number | null;
  humidity: number | null;
  precipitation: number | null;
  wind: number | null;
  code: number | null;
  description: string;
}

export interface WeatherDay {
  date: string;
  weekday: string;
  code: number | null;
  description: string;
  max: number | null;
  min: number | null;
  pop: number | null;
}

export interface WeatherOutcome {
  place: WeatherPlace;
  current: WeatherCurrent;
  hourly: { time: string; temperature: number | null; pop: number | null }[];
  daily: WeatherDay[];
}

const GEO_BASE = "https://geocoding-api.open-meteo.com/v1/search";
const FORECAST_BASE = "https://api.open-meteo.com/v1/forecast";
const UPSTREAM_TIMEOUT_MS = 6000;
const MAX_DAYS = 7;
const MAX_HOURLY = 12;

/** WMO 天気コード → 日本語の短い説明 */
const WMO: Record<number, string> = {
  0: "快晴",
  1: "晴れ",
  2: "晴れ時々くもり",
  3: "くもり",
  45: "霧",
  48: "霧氷",
  51: "弱い霧雨",
  53: "霧雨",
  55: "強い霧雨",
  56: "凍結霧雨",
  57: "強い凍結霧雨",
  61: "弱い雨",
  63: "雨",
  65: "強い雨",
  66: "凍結雨",
  67: "強い凍結雨",
  71: "弱い雪",
  73: "雪",
  75: "強い雪",
  77: "雪粒",
  80: "弱いにわか雨",
  81: "にわか雨",
  82: "強いにわか雨",
  85: "にわか雪",
  86: "強いにわか雪",
  95: "雷雨",
  96: "雷雨（ひょう）",
  99: "激しい雷雨（ひょう）",
};

function describe(code: unknown): string {
  const n = typeof code === "number" && Number.isFinite(code) ? Math.round(code) : -1;
  return WMO[n] || (n >= 0 ? "不明（コード " + n + "）" : "不明");
}

function numOrNull(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  return Math.round(v * 10) / 10;
}

function clean(input: unknown, maxChars: number): string {
  return String(input == null ? "" : input)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

/** 日本語の地名を Open-Meteo（GeoNames）が探せる英語名に寄せる表。地名は固定の表だけで、外部入力は使わない。 */
const JP_ALIAS: Record<string, string> = {
  北海道: "Hokkaido", 青森: "Aomori", 岩手: "Iwate", 宮城: "Miyagi", 秋田: "Akita",
  山形: "Yamagata", 福島: "Fukushima", 茨城: "Ibaraki", 栃木: "Tochigi", 群馬: "Gunma",
  埼玉: "Saitama", 千葉: "Chiba", 東京: "Tokyo", 神奈川: "Kanagawa", 新潟: "Niigata",
  富山: "Toyama", 石川: "Ishikawa", 福井: "Fukui", 山梨: "Yamanashi", 長野: "Nagano",
  岐阜: "Gifu", 静岡: "Shizuoka", 愛知: "Aichi", 三重: "Mie", 滋賀: "Shiga",
  京都: "Kyoto", 大阪: "Osaka", 兵庫: "Hyogo", 奈良: "Nara", 和歌山: "Wakayama",
  鳥取: "Tottori", 島根: "Shimane", 岡山: "Okayama", 広島: "Hiroshima", 山口: "Yamaguchi",
  徳島: "Tokushima", 香川: "Kagawa", 愛媛: "Ehime", 高知: "Kochi", 福岡: "Fukuoka",
  佐賀: "Saga", 長崎: "Nagasaki", 熊本: "Kumamoto", 大分: "Oita", 宮崎: "Miyazaki",
  鹿児島: "Kagoshima", 沖縄: "Okinawa",
  札幌: "Sapporo", 仙台: "Sendai", 横浜: "Yokohama", 川崎: "Kawasaki", 名古屋: "Nagoya",
  神戸: "Kobe", 北九州: "Kitakyushu", 那覇: "Naha", 金沢: "Kanazawa", 浜松: "Hamamatsu",
  松山: "Matsuyama", 高松: "Takamatsu", 松江: "Matsue", 前橋: "Maebashi", 宇都宮: "Utsunomiya",
  水戸: "Mito", 甲府: "Kofu", 盛岡: "Morioka", 旭川: "Asahikawa", 函館: "Hakodate",
  釧路: "Kushiro", 帯広: "Obihiro", 小樽: "Otaru", 八王子: "Hachioji", 藤沢: "Fujisawa",
  横須賀: "Yokosuka", 船橋: "Funabashi", 川口: "Kawaguchi", 姫路: "Himeji", 岡崎: "Okazaki",
  豊田: "Toyota", 一宮: "Ichinomiya", 四日市: "Yokkaichi", 堺: "Sakai", 東大阪: "Higashiosaka",
  奈良市: "Nara", 大津: "Otsu", 津: "Tsu", 岐阜市: "Gifu", 富山市: "Toyama",
  福井市: "Fukui", 長野市: "Nagano", 静岡市: "Shizuoka", 新潟市: "Niigata", 岡山市: "Okayama",
  広島市: "Hiroshima", 福岡市: "Fukuoka", 北九州市: "Kitakyushu", 熊本市: "Kumamoto",
  鹿児島市: "Kagoshima", 大分市: "Oita", 宮崎市: "Miyazaki", 長崎市: "Nagasaki", 佐賀市: "Saga",
  高知市: "Kochi", 徳島市: "Tokushima", 和歌山市: "Wakayama", 鳥取市: "Tottori", 山口市: "Yamaguchi",
  秋田市: "Akita", 山形市: "Yamagata", 青森市: "Aomori", 福島市: "Fukushima", 水戸市: "Mito",
  ニューヨーク: "New York", ロンドン: "London", パリ: "Paris", ソウル: "Seoul", 北京: "Beijing",
  上海: "Shanghai", 台北: "Taipei", 香港: "Hong Kong", シンガポール: "Singapore", バンコク: "Bangkok",
  ロサンゼルス: "Los Angeles", サンフランシスコ: "San Francisco", シドニー: "Sydney", ホノルル: "Honolulu",
  グアム: "Guam", ハワイ: "Honolulu", ドバイ: "Dubai", ローマ: "Rome", ベルリン: "Berlin",
  マドリード: "Madrid", トロント: "Toronto", バンクーバー: "Vancouver", ホーチミン: "Ho Chi Minh City",
};

/** 地名の言い回しを落とし、候補（そのまま／英語名）を作る */
function placeCandidates(raw: string): string[] {
  const out: string[] = [];
  const add = (v: string) => {
    const t = clean(v, 80);
    if (t && !out.includes(t)) out.push(t);
  };
  const bases = [raw];
  const trimmed = raw
    .replace(/(の)?(天気|気温|予報|降水確率|週間予報)(を)?(教えて|見せて|しらべて|調べて)?$/u, "")
    .replace(/[?？。！!\s]+$/g, "")
    .trim();
  if (trimmed && trimmed !== raw) bases.push(trimmed);
  for (const base of bases) {
    add(base);
    const noSuffix = base.replace(/(都|府|県|市|区|町|村|駅|付近|周辺)$/u, "").trim();
    if (noSuffix && noSuffix !== base) {
      add(noSuffix);
      if (JP_ALIAS[noSuffix]) add(JP_ALIAS[noSuffix]);
    }
    if (JP_ALIAS[base]) add(JP_ALIAS[base]);
  }
  return out;
}

async function fetchJson(url: string): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "QwenFreeRelay/1.0 (weather)" },
      signal: controller.signal,
      redirect: "follow",
    });
    if (!res.ok) return null;
    const text = await res.text();
    // 極端に大きな応答は読まない（上流が壊れたときの保険）
    if (!text || text.length > 800_000) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 地名から最初の候補を選ぶ（見つからなければ null） */
async function geocode(query: string): Promise<WeatherPlace | null> {
  const url =
    GEO_BASE +
    "?name=" + encodeURIComponent(query) +
    "&count=1&language=ja&format=json";
  const data = (await fetchJson(url)) as { results?: Record<string, unknown>[] } | null;
  const first = data && Array.isArray(data.results) ? data.results[0] : null;
  if (!first) return null;
  const lat = numOrNull(first.latitude);
  const lon = numOrNull(first.longitude);
  if (lat == null || lon == null) return null;
  return {
    name: clean(first.name, 60) || query,
    admin: clean(first.admin1, 60),
    country: clean(first.country, 60),
    latitude: lat,
    longitude: lon,
    timezone: clean(first.timezone, 60) || "Asia/Tokyo",
  };
}

const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];

/** 日付（YYYY-MM-DD）から曜日を返す（UTC 計算なので時差の影響を受けない） */
function weekdayOf(date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return "";
  const d = new Date(date + "T00:00:00Z");
  if (Number.isNaN(d.getTime())) return "";
  return WEEKDAYS[d.getUTCDay()] || "";
}

/** 天気を取得する。見つからない・上流エラーのときは null */
export async function fetchWeather(query: string): Promise<WeatherOutcome | null> {
  let place: WeatherPlace | null = null;
  for (const candidate of placeCandidates(query)) {
    place = await geocode(candidate);
    if (place) break;
  }
  if (!place) return null;

  const params = [
    "latitude=" + encodeURIComponent(String(place.latitude)),
    "longitude=" + encodeURIComponent(String(place.longitude)),
    "current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m",
    "hourly=temperature_2m,precipitation_probability",
    "daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max",
    "timezone=Asia%2FTokyo",
    "forecast_days=" + MAX_DAYS,
  ].join("&");

  const data = (await fetchJson(FORECAST_BASE + "?" + params)) as Record<string, unknown> | null;
  if (!data) return null;

  const cur = (data.current || {}) as Record<string, unknown>;
  const hourly = (data.hourly || {}) as Record<string, unknown>;
  const daily = (data.daily || {}) as Record<string, unknown>;
  const hTimes = Array.isArray(hourly.time) ? (hourly.time as unknown[]) : [];
  const hTemps = Array.isArray(hourly.temperature_2m) ? (hourly.temperature_2m as unknown[]) : [];
  const hPops = Array.isArray(hourly.precipitation_probability) ? (hourly.precipitation_probability as unknown[]) : [];
  const dTimes = Array.isArray(daily.time) ? (daily.time as unknown[]) : [];
  const dCodes = Array.isArray(daily.weather_code) ? (daily.weather_code as unknown[]) : [];
  const dMax = Array.isArray(daily.temperature_2m_max) ? (daily.temperature_2m_max as unknown[]) : [];
  const dMin = Array.isArray(daily.temperature_2m_min) ? (daily.temperature_2m_min as unknown[]) : [];
  const dPop = Array.isArray(daily.precipitation_probability_max) ? (daily.precipitation_probability_max as unknown[]) : [];

  // 現在時刻以降の 12 時間分だけ返す（過去分は使わない）
  const nowIso = clean(cur.time, 20);
  const startIdx = Math.max(0, hTimes.findIndex((t) => String(t) >= nowIso));
  const hours: WeatherOutcome["hourly"] = [];
  for (let i = startIdx; i < hTimes.length && hours.length < MAX_HOURLY; i += 1) {
    hours.push({
      time: clean(hTimes[i], 20),
      temperature: numOrNull(hTemps[i]),
      pop: numOrNull(hPops[i]),
    });
  }

  const days: WeatherDay[] = [];
  for (let i = 0; i < dTimes.length && days.length < MAX_DAYS; i += 1) {
    const date = clean(dTimes[i], 10);
    days.push({
      date,
      weekday: weekdayOf(date),
      code: typeof dCodes[i] === "number" ? (dCodes[i] as number) : null,
      description: describe(dCodes[i]),
      max: numOrNull(dMax[i]),
      min: numOrNull(dMin[i]),
      pop: numOrNull(dPop[i]),
    });
  }

  return {
    place,
    current: {
      time: nowIso,
      temperature: numOrNull(cur.temperature_2m),
      apparent: numOrNull(cur.apparent_temperature),
      humidity: numOrNull(cur.relative_humidity_2m),
      precipitation: numOrNull(cur.precipitation),
      wind: numOrNull(cur.wind_speed_10m),
      code: typeof cur.weather_code === "number" ? (cur.weather_code as number) : null,
      description: describe(cur.weather_code),
    },
    hourly: hours,
    daily: days,
  };
}
