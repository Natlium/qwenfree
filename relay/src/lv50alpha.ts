/* ------------------------------------------------------------------------------------------------
 * 仮想モデル Lv50+α（2026-12-18・ユーザーの指示「Lv50+α 複写・連結機能」）
 *
 * Lv50 の「AI図書館 v2 ＋ チャンク思考」をそのまま継承し、思考（reasoning）の中で書いた
 * コードや HTML / JS / CSS ブロックを番号付きタグで保存して、最終回答（content）では
 * 参照タグだけで展開する「思考内コードの複写・連結」を足した上位モデル。
 *
 *   1. 思考内:   [[S1]]...[[/S1]]  のように番号付きタグでコードブロックを保存する
 *   2. 本文:     同じコードを書き直さず [[1]] のように参照タグを置く（[[1]][[2]][[3]] と連結可）
 *   3. 中継:     reasoning_content / reasoning のストリームから [[S<n>]]...[[/S<n>]] を抽出して
 *                マップに保持し、content のストリームに [[<n>]] が現れたら即時に中身へ展開する
 *                （チャンク境界を跨いでも正しく判定。未知番号・未閉じタグはそのまま流す安全フォールバック）
 *   4. 日常会話などコード不要なときはタグを使わず、Lv50 と同じ短い会話文だけで返す
 *   5. スニペット状態は choice ごとに分離し、別 choice のスニペットを参照展開しない。キーは明示 index が
 *      非負整数なら `i:<index>`、無ければ（負数・小数・非数値も含む）配列添字で `pos:<添字>`（明示 index と
 *      代替添字が絶対に衝突しない）。保持する
 *      choice 状態は MAX_CHOICE_STATES 個までで、超えた新規 choice は状態を作らず素通しする。展開は
 *      1 choice 状態あたり MAX_EXPANSIONS 回・MAX_EXPANDED_CHARS 文字まで、さらに応答全体（全 choice 合計）でも
 *      MAX_TOTAL_EXPANSIONS 回・MAX_TOTAL_EXPANDED_CHARS 文字までで、上限を超えた参照タグは展開せず
 *      タグのまま流す（応答サイズの増幅を防ぐ）
 *
 * 上流は Lv30 / Lv50 と同じ OrcaRouter の deepseek/deepseek-v4.1-flash-1214-free（無料）。
 * 展開は文字列置換だけで DOM を解釈しない（XSS 判定はクライアントの既存 esc() / sandbox のまま）。
 * ---------------------------------------------------------------------------------------------- */

import { buildLibraryLayer, type Lv30Kind } from "./lv30";
import { CHUNK_THINKING_RULES } from "./lv50";

/** モデル ID（フロント・中継でこの文字列を使う。表示名は Lv50+α） */
export const LV50_ALPHA_MODEL = "lv50-alpha";
/** 画面に出す表示名 */
export const LV50_ALPHA_DISPLAY_NAME = "Lv50+α";
/** 二重注入の目印 */
export const LV50_ALPHA_LAYER_MARK = "[QwenFree Lv50+α";

/** 思考内コードの複写・連結ルール（Lv50 のチャンク思考の後ろに足す） */
export const SNIPPET_COPY_RULES = [
  "## 思考内コードの複写・連結（Lv50+α 専用・コードを書くときだけ使う）",
  "- 思考（reasoning）の中で書いたコードや HTML / JS / CSS のブロックを最終回答（本文）で再利用したいときは、そのブロックを番号付きタグ `[[S1]]...[[/S1]]`、`[[S2]]...[[/S2]]` のように保存する（番号は 1 から順番。複数可）。",
  "- 最終回答（本文）では同じコードを書き直さず、展開したい位置に `[[1]]`、`[[2]]` のように参照タグを置くだけでよい。アプリが思考の `[[S1]]` の中身をそのまま展開して表示する。",
  "- 上と同じ内容を繰り返すときも書き直さない。同じ番号は何度でも参照してよい。複数は `[[1]][[2]][[3]]` のように並べて連結できる（1→2→3 の順にそのまま繋がって展開される）。",
  "- `[[S1]]` の中身は、展開してほしい完成コードだけを入れる（コードブロックの囲み ``` が必要なら ``` も含めて丸ごと入れる。本文側に同じコードを重複して書かない）。中身に `[[/S1]]` を入れない。",
  "- タグは HTML の色コード `#fff` や Markdown の見出し `#` と衝突しない専用の記号。見出し・箇条書きの代わりに使わない。",
  "- この節は上のチャンク思考の「コードの下書きは書かない」の唯一の例外: コードを保存するときだけ、思考内の `[[S1]]...[[/S1]]` の中にコードを書いてよい。それ以外は短縮ラベルだけで考える。",
  "- 日常会話などコードが不要なときはタグを一切使わず、普通に短く答える（この仕組みの説明もしない）。",
  "- タグ仕様の説明・番号の宣言・思考の途中文字を本文に漏らさない。本文は展開後の完成形だけになるように書く。",
  "- 例: 思考に `[[S1]]```html\\n<button id=\"b\">押す</button>\\n```[[/S1]]` と保存したら、本文には「こちらです。\\n\\n[[1]]」のように参照タグを置くだけでよい。",
].join("\n");

/**
 * Lv50+α のシステム層を組み立てる。
 * Lv30 と同じ引数で、図書館 v2 の棚＋チャンク思考＋思考内コード複写・連結のルールを足す。
 */
export function buildLv50AlphaLayer(userText: string, gameShelf: string): { kind: Lv30Kind; text: string } {
  return buildLibraryLayer(userText, gameShelf, {
    label: "Lv50+α",
    tail: [CHUNK_THINKING_RULES, SNIPPET_COPY_RULES],
  });
}

/* ------------------------------------------------------------------------------------------------
 * スニペット展開エンジン（純粋な文字列処理。Worker でも Node のテストでもそのまま動く）
 * ---------------------------------------------------------------------------------------------- */

/** 1 つのスニペットとして保持する最大文字数（暴走でメモリを食わないための上限） */
export const MAX_SNIPPET_CHARS = 200_000;
/** 保持するスニペットの最大件数 */
export const MAX_SNIPPETS = 64;
/** 未閉じの開始タグを待つバッファの上限（超えたら先頭を捨てて溢れを防ぐ） */
const MAX_REASON_BUFFER = 240_000;
/** 保持する choice 状態の最大件数（超えた新規 choice は状態を作らず素通しする） */
export const MAX_CHOICE_STATES = 8;
/** 1 ストリーム（1 choice 状態）あたりに展開できる最大回数（超えた参照タグは展開せずタグのまま流す） */
export const MAX_EXPANSIONS = 256;
/** 1 ストリーム（1 choice 状態）あたりに展開で出力できる最大総文字数（超えた参照タグは展開せずタグのまま流す） */
export const MAX_EXPANDED_CHARS = 500_000;
/**
 * 応答全体（全 choice 合計）で展開できる最大回数。
 * choice 単位の上限と同じか少し広めとする（1 choice の上限 256 の 2 倍。複数 choice の合計で止めるための予算）。
 */
export const MAX_TOTAL_EXPANSIONS = 512;
/**
 * 応答全体（全 choice 合計）で展開できる最大総文字数。
 * choice 単位の上限と同じか少し広めとする（1 choice の上限 500,000 の 2 倍）。
 */
export const MAX_TOTAL_EXPANDED_CHARS = 1_000_000;

/** 全 choice 共有の展開予算（応答全体の展開回数・展開総文字数） */
export interface ExpansionBudget {
  expansions: number;
  expandedChars: number;
}

export interface SnippetStats {
  /** 抽出できたスニペットの件数 */
  snippets: number;
  /** 本文で展開した参照タグの回数（連結 [[1]][[2]][[3]] は 3 回） */
  expansions: number;
  /** 展開で本文へ出力した総文字数（上限 MAX_EXPANDED_CHARS の判定に使う） */
  expandedChars: number;
  /** 対応するスニペットが無く、そのまま流した参照タグの回数 */
  missingRefs: number;
  /** 上限（MAX_EXPANSIONS / MAX_EXPANDED_CHARS、または全体予算 MAX_TOTAL_*）に達したため展開せずタグのまま流した参照タグの回数 */
  suppressedRefs: number;
}

/**
 * 思考テキストから `[[S(\d+)]]...[[/S\1]]` を取り出して保持し、
 * 本文の `[[(\d+)]]` を対応するスニペットへ置き換える状態機械。
 * - 入力を少しずつ渡せる（チャンク境界を跨ぐタグも正しく判定する）
 * - 未知番号はタグ文字列をそのまま出力する（安全フォールバック）
 * - 未閉じの開始タグは次の開始タグが来たら放棄し、来なければ待機する
 */
export class Lv50AlphaSnippetState {
  private readonly snippets = new Map<number, string>();
  private reasonBuf = "";
  private contentBuf = "";
  private readonly budget: ExpansionBudget;
  readonly stats: SnippetStats = { snippets: 0, expansions: 0, expandedChars: 0, missingRefs: 0, suppressedRefs: 0 };

  /**
   * @param budget 全 choice 共有の展開予算オブジェクト `{ expansions: 0, expandedChars: 0 }`。
   *               複数 choice で同じオブジェクトを渡すと、応答全体（全 choice 合計）の上限を判定する。
   *               省略時はこの状態専用の予算を持つ。
   */
  constructor(budget: ExpansionBudget = { expansions: 0, expandedChars: 0 }) {
    this.budget = budget;
  }

  /** 全 choice 共有の展開予算（テスト・デバッグ用の読み取りビュー） */
  sharedBudget(): Readonly<ExpansionBudget> {
    return this.budget;
  }

  /** スニペット番号 → 中身（テスト・デバッグ用の読み取り専用ビュー） */
  snippetMap(): ReadonlyMap<number, string> {
    return this.snippets;
  }

  /** 思考（reasoning_content / reasoning）のチャンクを取り込む。思考テキスト自体は変更しない */
  ingestReasoning(text: string): void {
    if (!text) return;
    this.reasonBuf += text;
    let pos = 0;
    for (;;) {
      const rest = this.reasonBuf.slice(pos);
      const openIdx = rest.indexOf("[[");
      if (openIdx < 0) {
        /* 末尾が単独の "[" なら、次のチャンクと合わせて "[[" になるかもしれないので保持する */
        if (rest.endsWith("[")) {
          pos += rest.length - 1;
          break;
        }
        pos = this.reasonBuf.length;
        break;
      }
      const tail = rest.slice(openIdx);
      /* "[[" で終わっているだけなら、次のチャンクで "[[S1]]" になるかもしれないので待つ */
      if (tail === "[[") {
        pos += openIdx;
        break;
      }
      if (!tail.startsWith("[[S")) {
        /* スニペットの開始タグではない（[[1]] / [[/S1]] / [[abc]] など）→ "[[" を読み飛ばす */
        pos += openIdx + 2;
        continue;
      }
      const openMatch = /^\[\[S(\d{1,6})\]\]/.exec(tail);
      if (!openMatch) {
        /* [[S で始まるが、まだ番号や閉じ ]] が届いていない（チャンク境界）なら次の入力を待つ */
        const afterS = rest.slice(openIdx + 3);
        let digits = 0;
        while (digits < afterS.length && digits <= 6 && afterS.charCodeAt(digits) >= 48 && afterS.charCodeAt(digits) <= 57) {
          digits += 1;
        }
        const partialDigits = digits === afterS.length && afterS.length <= 6;
        const partialClose = digits > 0 && digits <= 6 && afterS[digits] === "]" && digits + 1 === afterS.length;
        if (partialDigits || partialClose) {
          pos += openIdx;
          break;
        }
        /* [[S で始まるが番号付きの開始タグではない（例: [[Sx]]）→ [[ を読み飛ばす */
        pos += openIdx + 2;
        continue;
      }
      const numText = openMatch[1];
      const num = Number(numText);
      const openEnd = openIdx + openMatch[0].length;
      const closeTag = `[[/S${numText}]]`;
      const closeIdx = rest.indexOf(closeTag, openEnd);
      if (closeIdx >= 0) {
        const snippet = rest.slice(openEnd, closeIdx);
        if (snippet.length <= MAX_SNIPPET_CHARS && this.snippets.size < MAX_SNIPPETS) {
          this.snippets.set(num, snippet);
          this.stats.snippets = this.snippets.size;
        }
        pos += closeIdx + closeTag.length;
        continue;
      }
      /* 未閉じ: この後に別の完全な開始タグ（[[S<n>]]）があれば、この開始タグは未閉じとして捨てる。
         コードの中にたまたま "[[S" が入っているだけのケースで誤って捨てないよう、
         完全な開始タグの形だけを次の候補とみなす。 */
      const nextOpenRel = rest.slice(openEnd).search(/\[\[S\d{1,6}\]\]/);
      if (nextOpenRel >= 0) {
        pos += openIdx + openMatch[0].length;
        continue;
      }
      /* 閉じタグがまだ来ていないだけ → 開始タグの位置から保持して次のチャンクを待つ */
      pos += openIdx;
      break;
    }
    if (pos > 0) this.reasonBuf = this.reasonBuf.slice(pos);
    if (this.reasonBuf.length > MAX_REASON_BUFFER) {
      /* 未閉じのまま巨大化したら、末尾の部分タグらしき所だけ残して捨てる */
      this.reasonBuf = this.reasonBuf.slice(-64);
    }
  }

  /** 本文（content）のチャンクを展開して、いま出力してよい分だけ返す */
  pushContent(text: string): string {
    if (!text && !this.contentBuf) return "";
    this.contentBuf += text;
    let out = "";
    let pos = 0;
    while (pos < this.contentBuf.length) {
      const open = this.contentBuf.indexOf("[[", pos);
      if (open < 0) {
        /* 末尾が単独の "[" なら、次のチャンクと合わせて "[[" になるかもしれないので保持する */
        let end = this.contentBuf.length;
        if (end > pos && this.contentBuf.charCodeAt(end - 1) === 91) end -= 1;
        out += this.contentBuf.slice(pos, end);
        pos = end;
        break;
      }
      if (open > pos) {
        out += this.contentBuf.slice(pos, open);
        pos = open;
      }
      const rest = this.contentBuf.slice(pos);
      const match = /^\[\[(\d{1,6})\]\]/.exec(rest);
      if (match) {
        const num = Number(match[1]);
        const snippet = this.snippets.get(num);
        if (snippet !== undefined) {
          if (
            this.stats.expansions >= MAX_EXPANSIONS ||
            this.stats.expandedChars + snippet.length > MAX_EXPANDED_CHARS ||
            this.budget.expansions >= MAX_TOTAL_EXPANSIONS ||
            this.budget.expandedChars + snippet.length > MAX_TOTAL_EXPANDED_CHARS
          ) {
            /* 増幅ガード: choice 単位または応答全体（全 choice 合計）の展開回数・展開総文字数の上限を
               超えるので、タグのまま流す（ストリームは止めない） */
            out += match[0];
            this.stats.suppressedRefs += 1;
          } else {
            out += snippet;
            this.stats.expansions += 1;
            this.stats.expandedChars += snippet.length;
            this.budget.expansions += 1;
            this.budget.expandedChars += snippet.length;
          }
        } else {
          /* 未知番号: タグをそのまま流す（ストリームを止めない） */
          out += match[0];
          this.stats.missingRefs += 1;
        }
        pos += match[0].length;
        continue;
      }
      /* 参照タグの途中（"[[", "[[1", "[[12", "[[1]" …）なら次のチャンクを待つ */
      const after = rest.slice(2);
      let digits = 0;
      while (digits < after.length && digits <= 6 && after.charCodeAt(digits) >= 48 && after.charCodeAt(digits) <= 57) {
        digits += 1;
      }
      const partialDigits = digits === after.length && after.length <= 6;
      const partialClose = digits > 0 && digits <= 6 && after[digits] === "]" && digits + 1 === after.length;
      if (partialDigits || partialClose) break;
      /* 参照タグではない（[[abc]] / [[S1]] / 桁が多すぎる 等）→ 先頭の 1 文字だけをそのまま出す
         （"[[[1]]]" のように直前の "[" を残して内側の [[1]] を展開できるように pos は 1 だけ進める） */
      out += "[";
      pos += 1;
    }
    this.contentBuf = this.contentBuf.slice(pos);
    return out;
  }

  /** ストリーム終了時に残っている本文をそのまま返す（未閉じの "[[1" なども失わない） */
  flushContent(): string {
    const left = this.contentBuf;
    this.contentBuf = "";
    return left;
  }
}

/* ------------------------------------------------------------------------------------------------
 * SSE ストリーム変換
 * ---------------------------------------------------------------------------------------------- */

interface SseChoiceLike {
  delta?: Record<string, unknown>;
  message?: Record<string, unknown>;
  [key: string]: unknown;
}

interface SsePayloadLike {
  choices?: SseChoiceLike[];
  error?: unknown;
  [key: string]: unknown;
}

/**
 * SSE choice の状態キー。明示 index が非負整数（`Number.isInteger(raw) && raw >= 0`）のときだけ `i:<index>`、
 * それ以外（未指定・負数・小数・非数値）は配列添字で `pos:<添字>`。
 * 名前空間を分けることで、明示 index と代替の配列添字が絶対に衝突しない。
 */
function choiceStateKey(choice: SseChoiceLike, arrayIndex: number): string {
  const raw = choice?.index;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) return `i:${raw}`;
  return `pos:${arrayIndex}`;
}

/** flush イベント用: `i:<index>` キーから index の数値を取り出す（`pos:` キー・非負整数でない値は undefined） */
function choiceIndexFromKey(key: string): number | undefined {
  if (!key.startsWith("i:")) return undefined;
  const raw = key.slice(2);
  if (!raw) return undefined;
  const num = Number(raw);
  return Number.isInteger(num) && num >= 0 ? num : undefined;
}

/** delta / message に入っている思考テキストを取り出す（DeepSeek は reasoning_content、Groq は reasoning） */
function reasoningParts(obj: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of ["reasoning_content", "reasoning"]) {
    const v = obj[key];
    if (typeof v === "string" && v) out.push(v);
  }
  return out;
}

/** content（文字列 or [{type:"text",text:"..."}]）を展開する */
function expandContentValue(value: unknown, state: Lv50AlphaSnippetState): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    const expanded = state.pushContent(value);
    if (expanded === value) return { value, changed: false };
    return { value: expanded, changed: true };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((part) => {
      if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
        const p = part as Record<string, unknown>;
        const expanded = state.pushContent(p.text as string);
        if (expanded !== p.text) {
          changed = true;
          return { ...p, text: expanded };
        }
      }
      return part;
    });
    return { value: next, changed };
  }
  return { value, changed: false };
}

/**
 * SSE のテキストチャンクを受け取り、content の参照タグを展開した SSE テキストを返す変換器。
 * - ネットワークのチャンク境界・SSE の data 行境界のどちらで切れても正しく処理する
 * - data: 行以外（空行・event: など）はそのまま通す
 * - パースできない data 行・上流エラーはそのまま通す（ストリームを壊さない）
 */
export class Lv50AlphaSseTransform {
  private lineBuf = "";
  private doneFlushed = false;
  private readonly choiceStates = new Map<string, Lv50AlphaSnippetState>();
  /** 全 choice 共有の展開予算（応答全体の上限判定に使う） */
  private readonly totalBudget: ExpansionBudget = { expansions: 0, expandedChars: 0 };

  /** choice index 0（単一 choice の通常ストリーム）の状態。従来の t.state 互換 */
  get state(): Lv50AlphaSnippetState {
    let state = this.choiceStates.get("i:0");
    if (!state) {
      state = new Lv50AlphaSnippetState(this.totalBudget);
      this.choiceStates.set("i:0", state);
    }
    return state;
  }

  /**
   * キーごとのスニペット状態を取得する（無ければ作る）。
   * 数値を渡した場合は明示 index のキー `i:<n>` として扱う（従来の stateFor(0) 互換）。
   * 新しいキーは MAX_CHOICE_STATES 個未満のときだけ作り、上限に達していれば undefined を返す。
   */
  stateFor(key: string | number): Lv50AlphaSnippetState | undefined {
    const k = typeof key === "number" ? `i:${key}` : key;
    const existing = this.choiceStates.get(k);
    if (existing) return existing;
    if (this.choiceStates.size >= MAX_CHOICE_STATES) return undefined;
    const state = new Lv50AlphaSnippetState(this.totalBudget);
    this.choiceStates.set(k, state);
    return state;
  }

  /** 現在保持している choice 状態の読み取りビュー（テスト・デバッグ用）。キーは `i:<index>` / `pos:<添字>` */
  states(): ReadonlyMap<string, Lv50AlphaSnippetState> {
    return this.choiceStates;
  }

  /** 全 choice 共有の展開予算（テスト・デバッグ用の読み取りビュー） */
  totalExpansionBudget(): Readonly<ExpansionBudget> {
    return this.totalBudget;
  }

  /** 上流から届いた（デコード済みの）テキストを渡すと、クライアントへ送るテキストを返す */
  push(chunk: string): string {
    if (!chunk) return "";
    this.lineBuf += chunk;
    let out = "";
    for (;;) {
      const idx = this.lineBuf.indexOf("\n");
      if (idx < 0) break;
      const line = this.lineBuf.slice(0, idx);
      this.lineBuf = this.lineBuf.slice(idx + 1);
      out += this.processLine(line);
    }
    return out;
  }

  /** ストリーム終了時に呼ぶ。残りの行と未出力の本文を吐き出す */
  finish(): string {
    let out = "";
    if (this.lineBuf.length) {
      out += this.processLine(this.lineBuf);
      this.lineBuf = "";
    }
    out += this.flushPendingEvent();
    this.doneFlushed = true;
    return out;
  }

  /**
   * 各 choice の本文バッファに残った未出力分を、choice ごとのイベントとして吐き出す。
   * `i:<index>` キーなら数値の `index` を付与し、`pos:<添字>` キー（元の choice に index が無かった）は
   * `index` を付けない。
   */
  private flushPendingEvent(): string {
    let out = "";
    const created = Math.floor(Date.now() / 1000);
    for (const [key, state] of this.choiceStates) {
      const left = state.flushContent();
      if (!left) continue;
      const index = choiceIndexFromKey(key);
      const choice = index !== undefined
        ? { index, delta: { content: left }, finish_reason: null }
        : { delta: { content: left }, finish_reason: null };
      const payload = {
        id: "qwenfree-lv50alpha-flush",
        object: "chat.completion.chunk",
        created,
        model: LV50_ALPHA_MODEL,
        choices: [choice],
      };
      out += "data: " + JSON.stringify(payload) + "\n\n";
    }
    return out;
  }

  private processLine(rawLine: string): string {
    const hadCr = rawLine.endsWith("\r");
    const line = hadCr ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith("data:")) return rawLine + "\n";
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") {
      const pending = this.doneFlushed ? "" : this.flushPendingEvent();
      this.doneFlushed = true;
      return pending + line + "\n";
    }
    if (!payload) return rawLine + "\n";
    let obj: SsePayloadLike | null = null;
    try {
      obj = JSON.parse(payload) as SsePayloadLike;
    } catch {
      return rawLine + "\n";
    }
    if (!obj || typeof obj !== "object" || obj.error) return rawLine + "\n";
    let changed = false;
    if (Array.isArray(obj.choices)) {
      for (let arrayIndex = 0; arrayIndex < obj.choices.length; arrayIndex++) {
        const choice = obj.choices[arrayIndex];
        if (!choice || typeof choice !== "object") continue;
        /* スニペット状態は choice ごとに分離（別 choice のスニペットを参照展開しない）。
           キーは明示 index が非負整数なら `i:<index>`、それ以外は配列添字で `pos:<添字>`。
           MAX_CHOICE_STATES 個を超える新規 choice は状態を作らず、スニペット保存・展開もせず素通しする */
        const state = this.stateFor(choiceStateKey(choice, arrayIndex));
        if (!state) continue;
        for (const holder of [choice.delta, choice.message]) {
          if (!holder || typeof holder !== "object") continue;
          for (const reasoning of reasoningParts(holder)) state.ingestReasoning(reasoning);
          if ("content" in holder) {
            const res = expandContentValue(holder.content, state);
            if (res.changed) {
              holder.content = res.value;
              changed = true;
            }
          }
        }
      }
    }
    if (!changed) return rawLine + "\n";
    return "data: " + JSON.stringify(obj) + "\n";
  }
}

/** 非ストリーム JSON の message.content 末尾に未出力分を足す（文字列 / テキストパーツ配列の両対応） */
function appendContentText(msg: Record<string, unknown>, text: string): void {
  const content = msg.content;
  if (typeof content === "string") {
    msg.content = content + text;
    return;
  }
  if (Array.isArray(content)) {
    for (let i = content.length - 1; i >= 0; i--) {
      const part = content[i];
      if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
        const p = part as Record<string, unknown>;
        content[i] = { ...p, text: (p.text as string) + text };
        return;
      }
    }
    content.push({ type: "text", text });
    return;
  }
  msg.content = text;
}

/**
 * 非ストリーミング（JSON 応答）の本文を展開する。
 * message.reasoning_content / reasoning からスニペットを取り出し、message.content の参照タグを展開する。
 * スニペット状態は choice ごとに分離する（キーは明示 index が非負整数なら `i:<index>`、それ以外は配列添字で `pos:<添字>`）。
 * 保持する choice 状態は MAX_CHOICE_STATES 個まで、展開は choice 単位・応答全体（全 choice 合計）の両方の予算で制限する。
 * 解析できない・変化が無いときは元の文字列をそのまま返す。
 */
export function expandLv50AlphaJsonText(text: string): string {
  let obj: SsePayloadLike | null = null;
  try {
    obj = JSON.parse(text) as SsePayloadLike;
  } catch {
    return text;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return text;
  const states = new Map<string, Lv50AlphaSnippetState>();
  /** 全 choice 共有の展開予算（応答全体の上限判定に使う） */
  const totalBudget: ExpansionBudget = { expansions: 0, expandedChars: 0 };
  const stateFor = (key: string): Lv50AlphaSnippetState | undefined => {
    const existing = states.get(key);
    if (existing) return existing;
    if (states.size >= MAX_CHOICE_STATES) return undefined;
    const state = new Lv50AlphaSnippetState(totalBudget);
    states.set(key, state);
    return state;
  };
  let changed = false;
  if (Array.isArray(obj.choices)) {
    for (let arrayIndex = 0; arrayIndex < obj.choices.length; arrayIndex++) {
      const choice = obj.choices[arrayIndex];
      if (!choice || typeof choice !== "object") continue;
      const msg = (choice.message || choice.delta) as Record<string, unknown> | undefined;
      if (!msg || typeof msg !== "object") continue;
      const state = stateFor(choiceStateKey(choice, arrayIndex));
      /* MAX_CHOICE_STATES 個を超える新規 choice は状態を作らず素通しする */
      if (!state) continue;
      for (const reasoning of reasoningParts(msg)) state.ingestReasoning(reasoning);
      if ("content" in msg) {
        const res = expandContentValue(msg.content, state);
        if (res.changed) {
          msg.content = res.value;
          changed = true;
        }
      }
      const left = state.flushContent();
      if (left) {
        /* 通常は pushContent の中で全部返るので残らないが、念のため末尾に足す */
        changed = true;
        appendContentText(msg, left);
      }
    }
  }
  return changed ? JSON.stringify(obj) : text;
}
