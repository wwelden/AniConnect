/**
 * Turns what a person calls a show ("jjk", "the second season of spy x family",
 * "frieran") into one AniList entry, or a short list of candidates when it is
 * genuinely ambiguous. See docs/REQUIREMENTS.md, R1.
 */
import { typeOf, type ListStatus, type Media, type RelationEdge, type TitleLanguage } from "./anilist";
import { bothTitles, displayTitle, literalTitle, normalize, releaseYear } from "./logic";
import { nextSeasons } from "./whatsnext";

/**
 * What the caller wants to do with the show; it decides which season is most likely meant.
 * "show" reads about a show: ranked like "status", without the extra search a write makes
 * for a title that may not be the listed show's (see `exactOnly`).
 */
export type Intent = "progress" | "status" | "show" | "rate" | "add" | "remove" | "lookup";

export interface AnimeSource {
  /** Everything on the user's list, with `mediaListEntry` set. */
  listMedia(): Promise<Media[]>;
  /** AniList-wide title search; results carry `relations` and the user's `mediaListEntry` when present. */
  search(query: string): Promise<Media[]>;
  /**
   * Fetch anime by ID with `relations`, where each related anime is a full `Media`
   * (with `mediaListEntry`) carrying its own `relations`: two steps of a sequel chain.
   */
  getRelated(ids: number[]): Promise<Media[]>;
  /**
   * Titles `search` leaves out because of the user's settings (adult titles), searched
   * only to explain a miss. Omit, or return nothing, when nothing is hidden.
   */
  searchHidden?(query: string): Promise<Media[]>;
}

export type Resolution =
  | {
      kind: "match";
      media: Media;
      why: string;
      /** The name as read, when it said nothing of a season, a part or a format, so it may mean the whole show. */
      plain?: ParsedQuery;
    }
  | {
      kind: "ambiguous";
      candidates: Media[];
      why: string;
      /** Every show that tied, when a plain name (no season named) left several equally likely; `candidates` may be cut short. */
      tied?: Media[];
      /** With `tied`, the name as read, when it said nothing of a part or a format either. */
      plain?: ParsedQuery;
    }
  | { kind: "none"; why: string; hidden?: boolean };

export interface SeasonHint {
  season?: number;
  part?: number;
  movie?: boolean;
  /** "the new season", "latest season": the most recent season that has aired. */
  latest?: boolean;
  /** "the next season": the one after the furthest season the user has started. */
  next?: boolean;
  /** "the X light novel", "the X manga": which of a work's formats is meant, when it has several. */
  format?: "NOVEL" | "MANGA";
}

export interface ParsedQuery {
  /** Normalized query with season words removed, for exact comparisons. */
  exact: string;
  /** Meaningful words, for containment matching. */
  words: string[];
  hint: SeasonHint;
  /** The query as written (see `literalTitle`), to tell apart titles that differ only in punctuation. */
  typed?: string;
  /**
   * Set when "new"/"next" was read as a season word but sits apart from "season"
   * ("the new Frieren season"). The words might instead be part of a title
   * ("New Game", "My Next Life as a Villainess"), so this literal reading is tried first.
   * Also set when an abbreviation was expanded next to other words, holding the unexpanded words.
   */
  literal?: ParsedQuery;
}

/** Common fan abbreviations AniList's synonyms don't reliably cover. */
const ALIASES: Record<string, string> = {
  jjk: "jujutsu kaisen",
  aot: "attack on titan",
  snk: "shingeki no kyojin",
  mha: "my hero academia",
  bnha: "boku no hero academia",
  fma: "fullmetal alchemist",
  fmab: "fullmetal alchemist brotherhood",
  hxh: "hunter x hunter",
  kny: "demon slayer",
  csm: "chainsaw man",
  sxf: "spy x family",
  opm: "one punch man",
  sao: "sword art online",
  ngnl: "no game no life",
  mp100: "mob psycho 100",
  tensura: "tensei shitara slime datta ken",
  rezero: "re zero",
  dbz: "dragon ball z",
  eva: "neon genesis evangelion",
  jojo: "jojo no kimyou na bouken",
};

const STOPWORDS = new Set([
  "the", "of", "a", "an", "ep", "eps", "episode", "episodes", "anime", "show", "series", "my",
  // A manga's words, as an anime's are: "chainsaw man manga" is Chainsaw Man (#104).
  "manga", "manhwa", "manhua", "novel", "novels", "ln", "chapter", "chapters", "ch", "volume", "volumes", "vol",
]);

/** Words that say a name means a manga (or light novel): "chainsaw man manga", "the mushoku tensei light novel". */
export const MANGA_WORDS = /(?:^|\s)(?:manga|manhwa|manhua|light novels?|novels?|ln|chapters?|ch|volumes?|vol)(?:\s|$)/;

const ORDINALS: Record<string, number> = {
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8,
};
const ROMAN: Record<string, number> = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7 };
const ORDINAL_WORD = `(${Object.keys(ORDINALS).join("|")})`;
const ORDINAL_SEASON_RE = new RegExp(` ${ORDINAL_WORD} season `);
const ORDINAL_PART_RE = new RegExp(` ${ORDINAL_WORD} (?:part|cour|half) `);
const TITLE_ORDINAL_SEASON_RE = new RegExp(`\\b${ORDINAL_WORD} season\\b`);

function num(token: string): number {
  return ORDINALS[token] ?? ROMAN[token] ?? Number.parseInt(token, 10);
}

export function parseQuery(raw: string): ParsedQuery {
  let q = ` ${normalize(raw)} `;
  const hint: SeasonHint = {};
  const take = (re: RegExp, set: (m: RegExpExecArray) => void) => {
    const m = re.exec(q);
    if (!m) return;
    set(m);
    q = q.replace(m[0], " ");
  };

  take(/ season (\d{1,2}|ii|iii|iv|v|vi) /, (m) => (hint.season = num(m[1]!)));
  take(/ (\d{1,2})(?:st|nd|rd|th) season /, (m) => (hint.season = num(m[1]!)));
  take(ORDINAL_SEASON_RE, (m) => (hint.season = num(m[1]!)));
  take(/ s(\d{1,2}) /, (m) => (hint.season = num(m[1]!)));
  take(/ (?:part|cour) (\d+|ii|iii|iv) /, (m) => (hint.part = num(m[1]!)));
  take(/ (\d+)(?:st|nd|rd|th) (?:part|cour|half) /, (m) => (hint.part = num(m[1]!)));
  take(ORDINAL_PART_RE, (m) => (hint.part = num(m[1]!)));
  take(/ (?:movie|film) /, () => (hint.movie = true));
  // "light" is no stopword on its own ("Light Yagami"), only before "novel". The words also say
  // which format is meant, since a novel and its manga can share a title (#103).
  take(/ light novels? /, () => (hint.format = "NOVEL"));
  if (/ (?:novels?|ln) /.test(q)) hint.format = "NOVEL";
  else if (/ (?:manga|manhwa|manhua) /.test(q)) hint.format ??= "MANGA";
  // A chapter or volume with its number says where the user is, not which manga: "berserk volume 5".
  while (/ (?:chapters?|ch|volumes?|vol) \d+ /.test(q)) take(/ (?:chapters?|ch|volumes?|vol) \d+ /, () => {});
  take(/ (?:new|newest|latest|most recent|recent|current) (?:season|cour) /, () => (hint.latest = true));
  take(/ next (?:season|cour) /, () => (hint.next = true));

  // Split around the title: "the new Frieren season", "next oshi no ko season".
  let literal: ParsedQuery | undefined;
  if (hint.season === undefined && !hint.latest && !hint.next && / (?:season|cour) /.test(q)) {
    const split = / (new|newest|latest|recent|current|next) /.exec(q);
    if (split) {
      literal = finish(q.replace(/ (?:season|cour) /, " "), { ...hint }, false);
      if (split[1] === "next") hint.next = true;
      else hint.latest = true;
      q = q.replace(split[0], " ").replace(/ (?:season|cour) /, " ");
    }
  }
  const parsed = finish(q, hint);
  // Both readings kept: "next jjk 0 season" tries "next jjk 0", then "jjk 0" (next season).
  const result = literal ? { ...parsed, literal: { ...literal, literal: parsed.literal } } : parsed;
  // Only readings that compare the whole query, with nothing read as a season or expanded.
  for (let r: ParsedQuery | undefined = result; r; r = r.literal) {
    if (r.exact === normalize(raw)) r.typed = literalTitle(raw);
  }
  return result;
}

const isAlias = (w: string) => Object.hasOwn(ALIASES, w);
const meaningful = (s: string) => s.split(" ").filter((w) => w && !STOPWORDS.has(w));

/** `expand` false keeps abbreviations as written, for a reading that is already literal. */
function finish(q: string, hint: SeasonHint, expand = true): ParsedQuery {
  const raw = q.replace(/\s+/g, " ").trim();
  if (!expand) return { exact: raw, words: meaningful(raw), hint };
  // Expand an abbreviation wherever it stands as a word: "aot final season".
  const exact = raw
    .split(" ")
    .map((w) => (isAlias(w) ? ALIASES[w]! : w))
    .join(" ");
  const parsed: ParsedQuery = { exact, words: meaningful(exact), hint };
  // Some names really contain the short form ("HxH: Phantom Rogue", "JJK 0"), so with
  // other words around it the unexpanded reading is tried first.
  const rawWords = meaningful(raw);
  if (exact !== raw && !rawWords.every(isAlias)) parsed.literal = { exact: raw, words: rawWords, hint: { ...hint } };
  return parsed;
}

/** `own` leaves out AniList's synonyms: only the show's titles (romaji, English, native). */
function rawNames(m: Media, own = false): string[] {
  return [m.title.romaji, m.title.english, m.title.native, ...(own ? [] : m.synonyms)].filter((n): n is string => Boolean(n));
}

/**
 * A format AniList appends to a title to tell it from another anime of the same name:
 * "SPRIGGAN (ONA)", the 2022 series, beside "SPRIGGAN", the 1998 movie.
 */
const FORMAT_TAG = /\s*\((?:TV|ONA|OVA|OAD|Movie|Special)\)\s*$/i;

/** Titles with a format tag, without it: the name the show goes by. */
function untagged(m: Media, own = false): string[] {
  return rawNames(m, own).filter((n) => FORMAT_TAG.test(n)).map((n) => n.replace(FORMAT_TAG, ""));
}

interface IndexedName {
  name: string;
  words: string[];
  compact: string;
  acronym: string;
}

interface TitleIndex {
  romaji: string | null;
  english: string | null;
  native: string | null;
  synValues: readonly string[];
  all: IndexedName[];
  own: IndexedName[];
  synNames: string[];
  untaggedAll: string[];
  untaggedOwn: string[];
}

const EMPTY_STRINGS: readonly string[] = [];

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Precomputed title index keyed on `m.title` (not `m`): `listMedia()` wraps cached `Media` objects
 * in fresh `{ ...media, mediaListEntry }` shells per tool call, sharing the underlying `m.title`.
 * Guards on the title strings and synonym values so mutated test fixtures recompute.
 */
const TITLE_INDEX = new WeakMap<Media["title"], TitleIndex>();

function indexName(name: string): IndexedName {
  const words = name.split(" ");
  let acronym = "";
  if (words.length >= 2) {
    for (let i = 0; i < words.length; i++) acronym += words[i]![0]!;
  }
  return {
    name,
    words,
    compact: words.length === 1 ? name : words.join(""),
    acronym,
  };
}

function titleIndex(m: Media): TitleIndex {
  const { title, synonyms } = m;
  const cached = TITLE_INDEX.get(title);
  if (
    cached &&
    cached.romaji === title.romaji &&
    cached.english === title.english &&
    cached.native === title.native &&
    sameStrings(cached.synValues, synonyms)
  ) {
    return cached;
  }

  const own: IndexedName[] = [];
  const untaggedOwn: string[] = [];
  const addRaw = (raw: string | null | undefined, into: IndexedName[], intoUntagged: string[], namesOut?: string[]) => {
    if (!raw) return;
    const norm = normalize(raw);
    if (norm) {
      into.push(indexName(norm));
      namesOut?.push(norm);
    }
    if (FORMAT_TAG.test(raw)) {
      const stripped = normalize(raw.replace(FORMAT_TAG, ""));
      if (stripped) intoUntagged.push(stripped);
    }
  };

  addRaw(title.romaji, own, untaggedOwn);
  addRaw(title.english, own, untaggedOwn);
  addRaw(title.native, own, untaggedOwn);

  const synIndexed: IndexedName[] = [];
  const synNames: string[] = [];
  const untaggedSyn: string[] = [];
  for (let i = 0; i < synonyms.length; i++) {
    addRaw(synonyms[i], synIndexed, untaggedSyn, synNames);
  }

  const entry: TitleIndex = {
    romaji: title.romaji,
    english: title.english,
    native: title.native,
    synValues: synonyms.length ? synonyms.slice() : EMPTY_STRINGS,
    all: synIndexed.length ? [...own, ...synIndexed] : own,
    own,
    synNames,
    untaggedAll: untaggedSyn.length ? [...untaggedOwn, ...untaggedSyn] : untaggedOwn,
    untaggedOwn,
  };
  TITLE_INDEX.set(title, entry);
  return entry;
}

/** Reusable scratch row for bounded Levenshtein (`maxDist >= 2`). */
let levRow = new Int32Array(64);

/**
 * Edit distance between `a` and `b` when it is at most `maxDist`, else `maxDist + 1`.
 * Zero-allocation O(n) linear scan for `maxDist === 1`, and banded DP with a reusable
 * `Int32Array` plus row-minimum early exit for `maxDist >= 2`.
 */
export function boundedLevenshtein(a: string, b: string, maxDist: number): number {
  const la = a.length;
  const lb = b.length;
  const diff = la > lb ? la - lb : lb - la;
  if (diff > maxDist) return maxDist + 1;
  if (a === b) return 0;
  if (maxDist <= 0) return maxDist + 1;
  if (la === 0) return lb;
  if (lb === 0) return la;

  if (maxDist === 1) {
    if (la === lb) {
      let diffs = 0;
      for (let i = 0; i < la; i++) {
        if (a.charCodeAt(i) !== b.charCodeAt(i) && ++diffs > 1) return 2;
      }
      return diffs;
    }
    const shorter = la < lb ? a : b;
    const longer = la < lb ? b : a;
    const ls = shorter.length;
    let i = 0;
    let j = 0;
    let skipped = false;
    while (i < ls) {
      if (shorter.charCodeAt(i) === longer.charCodeAt(j)) {
        i++;
        j++;
      } else if (skipped) {
        return 2;
      } else {
        skipped = true;
        j++;
      }
    }
    return 1;
  }

  const inf = maxDist + 1;
  if (lb + 1 > levRow.length) levRow = new Int32Array(Math.max(lb + 1, levRow.length * 2));
  const initEnd = lb < maxDist ? lb : maxDist;
  for (let j = 0; j <= initEnd; j++) levRow[j] = j;

  for (let i = 1; i <= la; i++) {
    const ai = a.charCodeAt(i - 1);
    const from = i > maxDist ? i - maxDist : 1;
    const to = i + maxDist < lb ? i + maxDist : lb;
    if (i + maxDist <= lb) levRow[i + maxDist] = inf;

    let diag: number;
    if (from === 1) {
      diag = i - 1;
      levRow[0] = i;
    } else {
      diag = levRow[from - 1]!;
      levRow[from - 1] = inf;
    }

    let rowMin = inf;
    for (let j = from; j <= to; j++) {
      const up = levRow[j]!;
      const left = levRow[j - 1]!;
      let val = up < left ? up + 1 : left + 1;
      const sub = diag + (ai === b.charCodeAt(j - 1) ? 0 : 1);
      if (sub < val) val = sub;
      levRow[j] = val;
      diag = up;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return inf;
  }
  const dist = levRow[lb]!;
  return dist > maxDist ? inf : dist;
}

const LATIN = /^[a-z0-9]+$/;

/** Numbers and Roman numerals: "ii" must not match "iii", "1" must not match "100". */
const NUMBERISH = /^(\d+|[ivx]+)$/;

interface QueryWord {
  word: string;
  numberish: boolean;
  latin: boolean;
  allowedTypo: number;
  st?: string;
  nd?: string;
  rd?: string;
  th?: string;
}

interface QueryMeta {
  exact: string;
  hasSpace: boolean;
  words: QueryWord[];
}

function compileWord(word: string): QueryWord {
  const numberish = NUMBERISH.test(word);
  const latin = LATIN.test(word);
  const allowedTypo = word.length >= 4 && latin ? (word.length >= 8 ? 2 : 1) : 0;
  return numberish
    ? { word, numberish, latin, allowedTypo, st: `${word}st`, nd: `${word}nd`, rd: `${word}rd`, th: `${word}th` }
    : { word, numberish, latin, allowedTypo };
}

function compileQuery(q: ParsedQuery): QueryMeta {
  return {
    exact: q.exact,
    hasSpace: q.exact.includes(" "),
    words: q.words.map(compileWord),
  };
}

/** `inside` also counts a Latin word found inside a word of the name ("bocchi" in "hitoribocchi"). */
function wordHit(qw: QueryWord, entry: IndexedName, inside = true): boolean {
  const { word } = qw;
  const nameWords = entry.words;
  if (qw.numberish) {
    for (let i = 0; i < nameWords.length; i++) {
      const nw = nameWords[i]!;
      if (nw === word || nw === qw.st || nw === qw.nd || nw === qw.rd || nw === qw.th) return true;
    }
    return false;
  }
  for (let i = 0; i < nameWords.length; i++) {
    if (nameWords[i]!.startsWith(word)) return true;
  }
  // Scripts without spaces (Japanese), or words run together ("spyxfamily", "rezero").
  if (!qw.latin) return entry.name.includes(word);
  if (word.length < 4) return false;
  if (!entry.compact.includes(word)) return false;
  if (inside) return true;
  let pos = 0;
  for (let i = 0; i < nameWords.length; i++) {
    if (entry.compact.startsWith(word, pos)) return true;
    pos += nameWords[i]!.length;
  }
  return false;
}

function typoHit(qw: QueryWord, nameWords: string[]): boolean {
  const allowed = qw.allowedTypo;
  if (allowed === 0) return false;
  const { word } = qw;
  for (let i = 0; i < nameWords.length; i++) {
    if (boundedLevenshtein(word, nameWords[i]!, allowed) <= allowed) return true;
  }
  return false;
}

/**
 * The query respelled from the titles of the listed shows it only matches with typos
 * ("frieran" -> "frieren"), so it resolves as the right spelling would: AniList's search has
 * no typo tolerance, so the sequels and same-named shows the guards weigh never come back for
 * the misspelling. Each mistyped word takes the closest word of the shows' own titles, else of
 * their synonyms. Undefined when the shows disagree on a word (R1.2).
 */
function correction(q: ParsedQuery, listed: Media[]): ParsedQuery | undefined {
  const fixes = new Map<string, string>();
  for (const word of q.words) {
    const qw = compileWord(word);
    if (listed.some((m) => titleIndex(m).all.some((entry) => wordHit(qw, entry, true)))) continue;
    if (qw.allowedTypo === 0) return undefined;
    // Each show's own nearest word: a show further off still counts, so two that would respell
    // the word differently are left as they are, whichever is closer.
    const closest = new Set<string>();
    for (const m of listed) {
      const idx = titleIndex(m);
      for (const entries of [idx.own, idx.all]) {
        let best = Number.POSITIVE_INFINITY;
        let near: string[] = [];
        for (const entry of entries) {
          for (const nw of entry.words) {
            const d = boundedLevenshtein(word, nw, qw.allowedTypo);
            if (d > qw.allowedTypo) continue;
            if (d < best) [best, near] = [d, [nw]];
            else if (d === best) near.push(nw);
          }
        }
        near.forEach((nw) => closest.add(nw));
        if (near.length) break;
      }
    }
    if (closest.size !== 1) return undefined;
    fixes.set(word, [...closest][0]!);
  }
  if (!fixes.size) return undefined;
  // Read again as the right spelling is: a respelled season word names the season ("aot seson 2"),
  // and an abbreviation expands ("rezzero" -> "rezero"). The season already read is kept.
  const text = q.exact.split(" ").map((w) => fixes.get(w) ?? w).join(" ");
  let again = parseQuery(text);
  // The right spelling tries a reading as written first ("tensura movie 2", not its expansion), so
  // here too, when a listed show matches it.
  for (let l = again.literal; l; l = l.literal) {
    const meta = compileQuery(l);
    if (listed.some((m) => matchScoreWith(m, meta, false) >= 2)) {
      again = l;
      break;
    }
  }
  const fixed: ParsedQuery = { exact: again.exact, words: again.words, hint: { ...again.hint, ...q.hint } };
  // The title as typed keeps its marks, respelled too: "Kaguye-sama: Love is War?" still names season 2 (#73).
  if (q.typed && again.exact === text) fixed.typed = [...fixes].reduce((t, [word, fix]) => t.replace(word, fix), q.typed);
  return fixed;
}

function matchScoreWith(m: Media, meta: QueryMeta, own: boolean): number {
  const qWords = meta.words;
  if (qWords.length === 0) return 0;
  const idx = titleIndex(m);
  const exact = meta.exact;
  const untaggedList = own ? idx.untaggedOwn : idx.untaggedAll;
  for (let i = 0; i < untaggedList.length; i++) {
    if (untaggedList[i] === exact) return 4;
  }
  const entries = own ? idx.own : idx.all;
  const inside = !own;
  const checkAcronym = !meta.hasSpace;
  let best = 0;
  for (let e = 0; e < entries.length; e++) {
    const entry = entries[e]!;
    if (entry.name === exact) return 4;
    if (checkAcronym && entry.acronym === exact) {
      best = Math.max(best, 3);
    }
    if (best >= 2) continue;
    let allExact = true;
    let allFuzzy = best === 0;
    for (let i = 0; i < qWords.length; i++) {
      const qw = qWords[i]!;
      if (wordHit(qw, entry, inside)) continue;
      allExact = false;
      if (!allFuzzy) break;
      if (!typoHit(qw, entry.words)) {
        allFuzzy = false;
        break;
      }
    }
    if (allExact) best = 2;
    else if (allFuzzy) best = 1;
  }
  return best;
}

/**
 * 4 = exact title or synonym, 3 = acronym of a title, 2 = every word appears,
 * 1 = every word appears allowing small typos, 0 = no match.
 * `own` scores the show's titles alone, by whole words: no synonyms, no match inside a word.
 */
export function matchScore(m: Media, q: ParsedQuery, own = false): number {
  if (q.words.length === 0) return 0;
  return matchScoreWith(m, compileQuery(q), own);
}

export const SERIES_FORMATS = new Set(["TV", "TV_SHORT", "ONA"]);
const FORMAT_ORDER: Record<string, number> = { TV: 0, ONA: 1, TV_SHORT: 2, MOVIE: 3, OVA: 3, SPECIAL: 3, MUSIC: 4 };

function isSeries(m: Pick<Media, "format">): boolean {
  return SERIES_FORMATS.has(m.format ?? "");
}

/** Season number written in a title ("2nd Season", "Season 3", "Mob Psycho 100 II"). */
export function titleSeason(m: Media): number | undefined {
  const idx = titleIndex(m);
  for (const { name } of idx.all) {
    const match =
      / season (\d{1,2})\b/.exec(` ${name}`) ??
      /\b(\d{1,2})(?:st|nd|rd|th) season\b/.exec(name) ??
      TITLE_ORDINAL_SEASON_RE.exec(name) ??
      / (ii|iii|iv|v|vi)$/.exec(name);
    if (match) return num(match[1]!);
  }
  // Short fan tags in AniList synonyms ("KnY 2", "AoT 4") number seasons named by arc.
  // Synonyms only: real titles like "Macross 7" aren't season numbers.
  for (const synonym of idx.synNames) {
    const tag = /^[a-z]{2,8} ([1-9])$/.exec(synonym);
    if (tag) return num(tag[1]!);
  }
  return undefined;
}

/** Split-cour part written in a title ("Part 2", "2nd Cour", "Kouhen"). */
export function titlePart(m: Media): number | undefined {
  for (const { name } of titleIndex(m).all) {
    const match =
      /\bpart (\d+|ii|iii|iv)\b/.exec(name) ?? /\b(\d+)(?:st|nd|rd|th) cour\b/.exec(name);
    if (match) return num(match[1]!);
    if (/\bkouhen\b/.test(name)) return 2;
    if (/\bkanketsu hen\b/.test(name)) return 3;
  }
  return undefined;
}

type Status = ListStatus | "NONE";

/** Lower is more likely, per intent. */
const STATUS_RANK: Record<Intent, Record<Status, number>> = {
  // A dropped show might be picked back up; a completed one usually means the next season.
  progress: { CURRENT: 0, REPEATING: 0, PAUSED: 1, PLANNING: 2, DROPPED: 3, NONE: 4, COMPLETED: 5 },
  // Status changes are almost always about something already on the list.
  status: { CURRENT: 0, REPEATING: 0, PAUSED: 1, PLANNING: 2, DROPPED: 3, COMPLETED: 4, NONE: 5 },
  show: { CURRENT: 0, REPEATING: 0, PAUSED: 1, PLANNING: 2, DROPPED: 3, COMPLETED: 4, NONE: 5 },
  rate: { COMPLETED: 0, REPEATING: 0, CURRENT: 1, PAUSED: 2, DROPPED: 2, PLANNING: 3, NONE: 4 },
  add: { CURRENT: 0, REPEATING: 0, PAUSED: 0, PLANNING: 0, NONE: 0, DROPPED: 0, COMPLETED: 0 },
  remove: { CURRENT: 0, REPEATING: 0, PAUSED: 0, PLANNING: 0, NONE: 9, DROPPED: 0, COMPLETED: 0 },
  lookup: { CURRENT: 0, REPEATING: 0, PAUSED: 0, PLANNING: 0, NONE: 1, DROPPED: 0, COMPLETED: 0 },
};

const STATUS_WHY: Record<Status, string> = {
  CURRENT: "you're watching it",
  REPEATING: "you're rewatching it",
  PAUSED: "it's paused on your list",
  PLANNING: "it's on your plan-to-watch list",
  DROPPED: "it's dropped on your list",
  COMPLETED: "you've completed it",
  NONE: "it's not on your list yet",
};

const MANGA_STATUS_WHY: Record<Status, string> = {
  ...STATUS_WHY,
  CURRENT: "you're reading it",
  REPEATING: "you're rereading it",
  PLANNING: "it's on your plan-to-read list",
};

/** Why a show's list status makes it the likely one, in a manga's words for a manga. */
function statusWhy(m: Media): string {
  return (typeOf(m) === "MANGA" ? MANGA_STATUS_WHY : STATUS_WHY)[status(m)];
}

function status(m: Media): Status {
  return m.mediaListEntry?.status ?? "NONE";
}

function dateKey(m: Pick<Media, "startDate">): number {
  const d = m.startDate;
  return d?.year ? d.year * 10000 + (d.month ?? 12) * 100 + (d.day ?? 31) : 99_999_999;
}

function sharedLead(aw: string[], bw: string[]): number {
  let n = 0;
  while (n < aw.length && n < bw.length && aw[n] === bw[n]) n++;
  if (n === 0) return 0;
  let len = n - 1;
  for (let i = 0; i < n; i++) len += aw[i]!.length;
  return len;
}

/** Same franchise when titles start with the same words ("sousou no frieren 2nd season" / "... 3rd season"). */
export function sameFranchise(items: Media[]): boolean {
  const all = items.map((m) => titleIndex(m).all);
  return all.every((ns) => all.every((other) => ns.some((a) => other.some((b) => sharedLead(a.words, b.words) >= 6))));
}

const YEAR_SUFFIX = / (19|20)\d\d$/;

/** Joined directly by a sequel or prequel edge, from the relations either one carries. */
function seasonsOf(a: Media, b: Media): boolean {
  const joined = (x: Media, y: Media) =>
    (x.relations?.edges ?? []).some((e) => (e.relationType === "SEQUEL" || e.relationType === "PREQUEL") && e.node.id === y.id);
  return joined(a, b) || joined(b, a);
}

/** True when both popularities are known and `a`'s is the higher. */
function morePopular(a: Media, b: Media): boolean {
  return a.popularity != null && b.popularity != null && a.popularity > b.popularity;
}

/**
 * A remake shares its original's title plus a year ("Hunter x Hunter" / "Hunter x Hunter (2011)").
 * Unless the two share a title, a less popular show's synonyms don't make it a version of the
 * other: "NARUTO (2026)" is a synonym of NARUTO×NINKU, a different show.
 */
function isRemake(a: Media, b: Media): boolean {
  if (a.id === b.id || !isSeries(a) || !isSeries(b)) return false;
  const ia = titleIndex(a);
  const ib = titleIndex(b);
  const shared = ia.own.some((na) => ib.own.some((nb) => na.name === nb.name));
  const listA = !shared && morePopular(b, a) ? ia.own : ia.all;
  const listB = !shared && morePopular(a, b) ? ib.own : ib.all;
  return listA.some(({ name: na }) =>
    listB.some(
      ({ name: nb }) => na !== nb && (YEAR_SUFFIX.test(na) || YEAR_SUFFIX.test(nb)) && na.replace(YEAR_SUFFIX, "") === nb.replace(YEAR_SUFFIX, ""),
    ),
  );
}

/** A first season: a series whose title doesn't mark it as a later season or part. */
function isRoot(m: Media): boolean {
  return isSeries(m) && (titleSeason(m) ?? 1) === 1 && (titlePart(m) ?? 1) === 1;
}

interface Scored {
  media: Media;
  score: number;
  /** matchScore of the show's own titles (see `matchScore`). */
  own: number;
  /** Set when the score fell to `own`, giving way to a more popular show titled with the words (see `score`). */
  yielded?: boolean;
  /** Set when it would give way, but to a show neither copy carries relations for (both from the list). */
  unsure?: boolean;
  /**
   * Titled exactly as written, beside shows that match only once normalized and lack a mark
   * the query has ("Love is War?" beside "Love is War"): that show is the one meant (#73).
   */
  asTyped?: boolean;
}

/** Punctuation and symbols in a title as written (see `literalTitle`), counted. */
function marks(literal: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const c of literal.replace(/[\p{L}\p{N}]/gu, "")) counts.set(c, (counts.get(c) ?? 0) + 1);
  return counts;
}

/** The titles of `m` that are written as `typed` (see `literalTitle`). */
function writtenAs(m: Media, typed: string): boolean {
  return [...rawNames(m), ...untagged(m)].some((n) => literalTitle(n) === typed);
}

/** Every title of `m` that reads as the query lacks one of the marks it was typed with (`q.typed`). */
function lacksMark(m: Media, q: ParsedQuery): boolean {
  const asked = marks(q.typed ?? "");
  return [...rawNames(m), ...untagged(m)]
    .filter((n) => normalize(n) === q.exact)
    .every((n) => {
      const has = marks(literalTitle(n));
      return [...asked].some(([c, k]) => (has.get(c) ?? 0) < k);
    });
}

function dedupe(items: Media[]): Media[] {
  const byId = new Map<number, Media>();
  for (const m of items) {
    const existing = byId.get(m.id);
    // Prefer the copy that knows about the user's list entry, with relations from either.
    const keep = !existing || (!existing.mediaListEntry && m.mediaListEntry) ? m : existing;
    const relations = keep.relations ?? (keep === m ? existing?.relations : m.relations);
    byId.set(m.id, relations === keep.relations ? keep : { ...keep, relations });
  }
  return [...byId.values()];
}

function score(items: Media[], q: ParsedQuery): Scored[] {
  const meta = compileQuery(q);
  const scored: Scored[] = [];
  for (let i = 0; i < items.length; i++) {
    const media = items[i]!;
    const s = matchScoreWith(media, meta, false);
    if (s === 0) continue;
    scored.push({ media, score: s, own: matchScoreWith(media, meta, true) });
  }
  // A show that matches only through a synonym or inside a word ("Demon Slayer" is a synonym of
  // Onigiri; "bocchi" is inside "Hitoribocchi") gives way to a more popular show whose own title
  // has the words, and keeps only what its titles match. Not to its own prequel or sequel, and
  // when a movie is asked for, only to a movie.
  const strongOwn = scored.filter(
    (o) =>
      o.own >= 2 &&
      (!q.hint.movie || o.media.format === "MOVIE") &&
      // A music video not on the list only counts when nothing else matches (`preferSeries`).
      !(o.media.format === "MUSIC" && !o.media.mediaListEntry),
  );
  if (strongOwn.length) {
    for (const s of scored) {
      if (s.own >= s.score) continue;
      let hasUnsure = false;
      let yields = false;
      for (const o of strongOwn) {
        if (o.own <= s.own || !morePopular(o.media, s.media)) continue;
        if (o.media.relations || s.media.relations) {
          if (!seasonsOf(o.media, s.media)) {
            yields = true;
            break;
          }
        } else {
          hasUnsure = true;
        }
      }
      if (yields) {
        s.score = s.own;
        s.yielded = true;
      } else if (hasUnsure) {
        s.unsure = true;
      }
    }
  }
  // "Kaguya-sama: Love is War?" and "Kaguya-sama: Love is War" normalize alike (#61): when a
  // title is written exactly as asked, the others that only match once normalized rank below it.
  if (q.typed) {
    const typed = q.typed;
    const exact = scored.filter((s) => s.score === EXACT).map((s) => ({ s, typed: writtenAs(s.media, typed) }));
    if (exact.some((e) => e.typed)) for (const e of exact) if (!e.typed) e.s.score = NORMALIZED_EXACT;
    // The others' titles that read as the query lack one of its marks: the one titled as written
    // is meant whatever the list says. Not the other way round: "Love is War" against "Love is
    // War?" names the first season, which may mean the season being watched (R1.4).
    const others = exact.filter((e) => !e.typed);
    if (others.length && others.every((e) => lacksMark(e.s.media, q))) for (const e of exact) if (e.typed) e.s.asTyped = true;
  }
  const strong = scored.filter((s) => s.score >= 2);
  if (!strong.length) return scored.filter((s) => s.score === 1);
  // A show on the list that gave way stays: its list status may still settle it (see `keepNamedShow`).
  return [...strong, ...scored.filter((s) => s.yielded && s.score < 2 && s.media.mediaListEntry)];
}

/**
 * Drop movies/OVAs/specials unless asked for, or unless they match clearly better than any
 * series. Music videos not on the list only count when nothing else matches: an MV titled
 * after its song ("Idol") is never the show someone means when a show matches too.
 */
function preferSeries(items: Scored[], hint: SeasonHint): Scored[] {
  if (hint.movie) return items.filter((s) => s.media.format === "MOVIE");
  // One on the user's list is theirs to name, so it stays.
  const music = (s: Scored) => s.media.format === "MUSIC" && !s.media.mediaListEntry;
  if (items.some((s) => !music(s))) items = items.filter((s) => !music(s));
  const bestSeries = Math.max(-1, ...items.filter((s) => isSeries(s.media)).map((s) => s.score));
  if (bestSeries < 0) return items;
  // A listed show that gave way stays whatever its format, for `keepNamedShow` to weigh; not
  // when a season is named, which `keepNamedShow` doesn't see.
  const seasonal = hint.season !== undefined || hint.part !== undefined || hint.latest || hint.next;
  return items.filter((s) => isSeries(s.media) || s.score > bestSeries || (s.yielded && !seasonal));
}

const MAX_CANDIDATES = 8;
/** AniList's `Page(perPage: 50)` cap on `getRelated` responses. */
const MAX_RELATED_BATCH = 50;

/** Fetch the list once, each search once, and each related ID once per resolution (or per tool call). */
export function memo(source: AnimeSource): AnimeSource {
  let list: Promise<Media[]> | undefined;
  const searches = new Map<string, Promise<Media[]>>();
  const hiddenSearches = new Map<string, Promise<Media[]>>();
  const relatedResolved = new Map<number, Media | undefined>();
  const relatedInFlight = new Map<number, Promise<void>>();
  return {
    listMedia: () => (list ??= source.listMedia()),
    search: (query) => {
      if (!searches.has(query)) searches.set(query, source.search(query));
      return searches.get(query)!;
    },
    getRelated: async (ids) => {
      if (ids.length === 0) return [];
      const waits = new Set<Promise<void>>();
      const missing: number[] = [];
      const seenMissing = new Set<number>();
      for (const id of ids) {
        if (relatedResolved.has(id)) continue;
        const inflight = relatedInFlight.get(id);
        if (inflight) {
          waits.add(inflight);
        } else if (!seenMissing.has(id)) {
          seenMissing.add(id);
          missing.push(id);
        }
      }
      for (let i = 0; i < missing.length; i += MAX_RELATED_BATCH) {
        const chunk = missing.slice(i, i + MAX_RELATED_BATCH);
        let done!: Promise<void>;
        done = source
          .getRelated(chunk)
          .then((items) => {
            for (const m of items) {
              relatedResolved.set(m.id, m);
            }
            for (const id of chunk) {
              if (!relatedResolved.has(id)) relatedResolved.set(id, undefined);
            }
          })
          .finally(() => {
            for (const id of chunk) {
              if (relatedInFlight.get(id) === done) relatedInFlight.delete(id);
            }
          });
        for (const id of chunk) relatedInFlight.set(id, done);
        waits.add(done);
      }
      if (waits.size) await Promise.all(waits);
      const out: Media[] = [];
      const seenOut = new Set<number>();
      for (const id of ids) {
        if (seenOut.has(id)) continue;
        seenOut.add(id);
        const m = relatedResolved.get(id);
        if (m) out.push(m);
      }
      return out;
    },
    ...(source.searchHidden && {
      searchHidden: (query: string) => {
        if (!hiddenSearches.has(query)) {
          const p = source.searchHidden!(query).catch((err) => {
            if (hiddenSearches.get(query) === p) hiddenSearches.delete(query);
            throw err;
          });
          hiddenSearches.set(query, p);
        }
        return hiddenSearches.get(query)!;
      },
    }),
  };
}

/** `language` is the user's title language, for titles quoted in `why`; matching ignores it. */
export async function resolveAnime(
  query: string,
  intent: Intent,
  source: AnimeSource,
  language: TitleLanguage,
): Promise<Resolution> {
  const src = memo(source);
  const q = parseQuery(query);
  let hidden: Resolution | undefined;
  const skipped: ParsedQuery[] = [];
  for (let literal = q.literal; literal; literal = literal.literal) {
    if (!(await matchesStrongly(literal, intent, src))) {
      skipped.push(literal);
      continue;
    }
    // A name can match yet miss the hint ("aot final season movie" against a TV synonym):
    // then the next reading gets its turn.
    const r = await resolveParsed(query, literal, intent, src, language);
    if (r.kind !== "none") return r;
    if (r.hidden) hidden ??= r;
  }
  const r = await resolveParsed(query, q, intent, src, language);
  if (r.kind !== "none" || r.hidden) return r;
  // Keep "only adult titles match" over a plain "couldn't find", including for an
  // adult title named with the short form as written ("JJK 0").
  if (hidden) return hidden;
  for (const literal of skipped) {
    const l = await resolveParsed(query, literal, intent, src, language);
    if (l.kind === "none" && l.hidden) return l;
  }
  return r;
}

async function matchesStrongly(q: ParsedQuery, intent: Intent, source: AnimeSource): Promise<boolean> {
  if (q.words.length === 0) return false;
  const meta = compileQuery(q);
  const strong = (items: Media[]) => items.some((m) => matchScoreWith(m, meta, false) >= 2);
  if (strong(await source.listMedia())) return true;
  return intent !== "remove" && strong(await source.search(q.words.join(" ")));
}

/** `corrected` is set when `q` is already a typo's correction (see `correction`). */
async function resolveParsed(
  query: string,
  q: ParsedQuery,
  intent: Intent,
  source: AnimeSource,
  language: TitleLanguage,
  corrected = false,
): Promise<Resolution> {
  if (q.words.length === 0) return { kind: "none", why: `"${query}" doesn't name a show.` };

  const list = await source.listMedia();
  let pool = score(list, q);
  // Everything fetched so far, unscored: sequels with unrelated titles still help walk a chain.
  let fetched = list;
  let searched = false;
  const searchAll = async () => {
    if (searched) return;
    searched = true;
    const results = await source.search(q.words.join(" "));
    fetched = [...list, ...results];
    pool = score(dedupe(fetched), q);
  };

  const typoOnly = () => pool.length > 0 && pool.every((s) => s.score === 1);
  if (intent !== "remove" && !corrected && typoOnly()) {
    // Matched only with typos, and only on the list. The name may be a real title one letter
    // off a listed one ("kaiji" beside Kaiju No. 8): search it as written first. If nothing
    // matches better, resolve the spelling the listed titles give, sequels and all (R1.2).
    await searchAll();
    const listed = pool.filter((s) => s.media.mediaListEntry).map((s) => s.media);
    const fixed = typoOnly() && listed.length ? correction(q, listed) : undefined;
    if (fixed) return resolveParsed(query, fixed, intent, source, language, true);
  }

  // A listed title reads as the query only once normalized, and the query has a mark it lacks
  // ("Kaguya-sama: Love is War?" with only "Kaguya-sama: Love is War" listed): the show titled
  // as written may be another season, off the list (#73). One search.
  const twin = () => {
    const exact = pool.filter((s) => s.media.mediaListEntry && s.score === EXACT);
    return Boolean(q.typed && exact.length && exact.every((s) => lacksMark(s.media, q)));
  };

  const named =
    q.hint.season !== undefined || q.hint.part !== undefined || q.hint.latest || q.hint.next || q.hint.movie;
  if (intent === "remove") {
    // Removing only ever targets the list, so AniList-wide results can't change the answer,
    // except to tell that the title written is a show the list doesn't have.
    if (twin()) {
      await searchAll();
      const typed = pool.filter((s) => s.asTyped);
      if (typed.length) {
        const listed = pool.filter((s) => s.media.mediaListEntry && s.score >= NORMALIZED_EXACT);
        return {
          kind: "ambiguous",
          candidates: [...typed, ...listed].slice(0, MAX_CANDIDATES).map((s) => s.media),
          why: `"${query}" is the title of a show that isn't on your list, and shows with that name in their title are.`,
        };
      }
    }
  } else if (intent === "add" || named) {
    await searchAll();
  } else {
    const ranks = STATUS_RANK[intent];
    const listed = pool.filter((s) => s.media.mediaListEntry);
    // Look beyond the list when nothing there is a likely target, or, for a status or a
    // rating, when nothing there is titled exactly that: "Naruto" may be a show the user
    // hasn't listed, not the Shippuden they have. Also when every listed match comes only
    // through a synonym or inside a word: a more popular show may have the words in its title
    // (`score`), or when one would give way to another listed show and the search brings the
    // relations that tell whether the two are seasons of one show.
    if (
      !listed.some((s) => ranks[status(s.media)] < ranks.NONE) ||
      (exactOnly(intent) && !listed.some((s) => s.score === EXACT)) ||
      (listed.length && listed.every((s) => s.own < 2 && s.own < s.score)) ||
      listed.some((s) => s.unsure) ||
      twin()
    ) {
      await searchAll();
    }
  }

  pool = preferSeries(pool, q.hint);
  // A format the name asked for ("the X light novel"), when any match has it.
  const asked = q.hint.format && pool.filter((s) => s.media.format === q.hint.format);
  if (asked && asked.length) pool = asked;
  if (intent === "remove") pool = pool.filter((s) => s.media.mediaListEntry);

  if (pool.length === 0) {
    if (intent !== "remove" && source.searchHidden) {
      // Say why rather than "not found", so the assistant doesn't report that the show doesn't exist.
      const hidden = preferSeries(score(await source.searchHidden(q.words.join(" ")), q), q.hint);
      if (hidden.length) {
        return {
          kind: "none",
          hidden: true,
          why: `Only adult (18+) titles match "${query}", and they're hidden because 18+ content is off in the user's AniList settings.`,
        };
      }
    }
    const where = intent === "remove" ? "on your list" : "on AniList";
    return { kind: "none", why: `Couldn't find "${query}" ${where}.` };
  }

  if (q.hint.latest || q.hint.next) return resolveRelative(query, q, pool, source, fetched, language);
  if (q.hint.season !== undefined || q.hint.part !== undefined) {
    return resolveSeason(q, intent, pool, source, fetched);
  }
  if (intent === "progress") pool = await keepCompleted(pool, source, fetched);
  if (exactOnly(intent)) {
    // A show titled exactly as asked that isn't on the list, beside listed ones that only
    // contain the words: either could be meant, so ask rather than change the listed one.
    const exact = pool.filter((s) => s.score === EXACT);
    const listed = pool.filter((s) => s.media.mediaListEntry);
    if (exact.length && listed.length && !exact.some((s) => s.media.mediaListEntry)) {
      const ranks = STATUS_RANK[intent];
      listed.sort((a, b) => ranks[status(a.media)] - ranks[status(b.media)] || b.score - a.score || dateKey(a.media) - dateKey(b.media));
      return {
        kind: "ambiguous",
        candidates: [...exact, ...listed].slice(0, MAX_CANDIDATES).map((s) => s.media),
        why: `"${query}" is the title of a show that isn't on your list, and shows with that name in their title are.`,
      };
    }
  }
  // A season titled exactly as written, beside one that lacks its mark, is the one meant,
  // whatever either's list status (#73). Adding already goes by the title (see `pick`).
  const typed = pool.filter((s) => s.asTyped);
  if (intent !== "add" && typed.length === 1) {
    return { kind: "match", media: typed[0]!.media, why: "its title is written exactly that way" };
  }
  const { planned, ...picked } = pick(query, intent, pool, q.hint.movie);
  let r: Resolution = picked;
  if (planned) r = (await nextPlanned(q, planned, source, fetched, language)) ?? r;
  // A season, part or format named ("demon slayer movie") never means the whole show.
  const plain = !Object.values(q.hint).some((h) => h !== undefined && h !== false);
  // Only asking about a show whose seasons tie, all watched or all left off: the furthest one says
  // what's next. Planned ones are in the order above.
  if (r.kind === "ambiguous" && intent === "show" && r.tied && plain) {
    const at = status(r.tied[0]!);
    const same = LEFT_BEHIND.has(at) && r.tied.every((m) => status(m) === at);
    const last = same ? furthest((await listedSeasons(r.tied, q, source))?.entries, at) : undefined;
    if (last) return last;
  }
  if (r.kind !== "match") return r.kind === "ambiguous" && r.tied && plain ? { ...r, plain: q } : r;
  const kept = await keepNamedShow(query, q, intent, r, pool, source, fetched);
  if (kept.kind !== "match" || !plain) return kept;
  // The same when the first season won because its title is the name exactly.
  const at = status(kept.media);
  if (intent === "show" && LEFT_BEHIND.has(at)) {
    const last = furthest((await wholeShow(kept.media, q, source))?.entries, at);
    if (last && last.media.id !== kept.media.id) return last;
  }
  return { ...kept, plain: q };
}

/** Statuses that say nothing of a season is being watched, so the furthest one says what's next. */
const LEFT_BEHIND = new Set<ListStatus | "NONE">(["COMPLETED", "PAUSED", "DROPPED"]);

/**
 * The furthest season of a show with status `at` on the list, from its listed entries in order. After
 * a completed one, movies watched since carry it on (Mugen Train, between Demon Slayer's seasons),
 * as far as one that something unwatched follows.
 */
function furthest(entries: Media[] | undefined, at: ListStatus | "NONE"): Extract<Resolution, { kind: "match" }> | undefined {
  const last = entries?.filter((m) => isSeries(m) && status(m) === at).at(-1);
  if (!entries || !last) return undefined;
  if (at !== "COMPLETED") return { kind: "match", media: last, why: "it's the latest of its seasons on your list with that status" };
  const listed = new Map(entries.flatMap((m) => (m.mediaListEntry ? [[m.id, m.mediaListEntry.status] as const] : [])));
  const seen = new Set<number>();
  for (let m: Media | undefined = last; m && !seen.has(m.id); ) {
    seen.add(m.id);
    if (nextSeasons([m], listed, entries).length) {
      return { kind: "match", media: m, why: m === last ? LATEST_COMPLETED : "it's the latest of it you've completed" };
    }
    const after: number[] = (m.relations?.edges ?? []).filter((e) => e.relationType === "SEQUEL").map((e) => e.node.id);
    m = entries.find((e) => after.includes(e.id) && !seen.has(e.id) && status(e) === "COMPLETED");
  }
  return { kind: "match", media: last, why: LATEST_COMPLETED };
}

const LATEST_COMPLETED = "it's the latest season you've completed";

/** matchScore for an exact title or synonym. */
const EXACT = 4;

/** Below EXACT: an exact match only once normalized, when another title matches as written (see `score`). */
const NORMALIZED_EXACT = EXACT - 0.5;

/** Intents that, without a season named, mean the show titled as asked over listed shows that only contain the words. */
function exactOnly(intent: Intent): boolean {
  return intent === "status" || intent === "rate";
}

/**
 * After finishing a show, an episode update means its next season, but only a sequel that
 * has started airing. Shows not on the list that match no better than the completed one
 * (a show sharing a word, an unaired sequel, the other version of a remake) are dropped,
 * so the update goes to the completed show and the episode rules say what happens (#35).
 */
async function keepCompleted(pool: Scored[], source: AnimeSource, fetched: Media[]): Promise<Scored[]> {
  const ranks = STATUS_RANK.progress;
  const completed = pool.filter((s) => status(s.media) === "COMPLETED");
  if (!completed.length || pool.some((s) => ranks[status(s.media)] < ranks.NONE)) return pool;
  const best = Math.max(...completed.map((s) => s.score));
  const remake = (s: Scored) => completed.some((c) => isRemake(s.media, c.media));
  const rivals = pool.filter((s) => status(s.media) === "NONE" && (s.score <= best || remake(s)));
  // Only an aired rival that isn't another version could be the next season: walk chains just for those.
  if (!rivals.some((s) => hasAired(s.media) && !remake(s))) return pool.filter((s) => !rivals.includes(s));
  // Only the best completed matches vouch for a sequel: a weaker one ("Alpha Side Story" when
  // "Alpha" is exact) can't hand the update to its own sequel.
  const anchors = completed.filter((s) => s.score === best).map((s) => s.media);
  const wanted = rivals.filter((s) => hasAired(s.media) && !remake(s)).map((s) => s.media.id);
  const sequels = await sequelsReached(anchors, wanted, source, fetched);
  return pool.filter((s) => !rivals.includes(s) || sequels.has(s.media.id));
}

/** Formats a sequel chain passes through when checking what follows what: series and movies. */
const CHAIN_FORMATS = new Set([...SERIES_FORMATS, "MOVIE"]);

/** Intents whose pick rests on list status, so a listed spin-off can outrank the show named (see `keepNamedShow`). */
const BY_STATUS = new Set<Intent>(["progress", "status", "show", "rate"]);

/** How many anime `showOf` takes in, and how many requests it may make for their relations. */
const SHOW_LIMIT = 25;
const SHOW_FETCHES = 2;

/**
 * List status chooses a season within one show, not between shows (R1.10). When the pick only
 * has the name in its title and isn't joined by sequels or prequels to the show titled exactly
 * as asked (a spin-off or side story: "KONOSUBA -An Explosion on This Wonderful World!" for
 * "konosuba"), its status settles it only when the named show has nothing left to watch, or when
 * the pick is the one being watched and the request isn't a rating. Otherwise ask. The same goes
 * for a pick that gave way to a show titled with the words (R1.11: "bocchi" for Loner Life in
 * Another World, "Hitoribocchi no Isekai Kouryaku").
 */
async function keepNamedShow(
  query: string,
  q: ParsedQuery,
  intent: Intent,
  r: Extract<Resolution, { kind: "match" }>,
  pool: Scored[],
  source: AnimeSource,
  fetched: Media[],
): Promise<Resolution> {
  if (!BY_STATUS.has(intent)) return r;
  const best = Math.max(...pool.map((s) => s.score));
  const chosen = pool.find((s) => s.media.id === r.media.id);
  if (!chosen || chosen.score === best || (best < NORMALIZED_EXACT && !chosen.yielded)) return r;
  // Settled without a look at relations: the season being watched takes an episode or a status
  // change (R1.4), and a title that is the name plus a season or part is that show's season.
  const watching = status(chosen.media) === "CURRENT" || status(chosen.media) === "REPEATING";
  // A pick that gave way has the name in a synonym, not a title: only its titles count.
  if ((watching && intent !== "rate") || titledAs(chosen.media, q, chosen.yielded)) return r;
  const named = pool.filter((s) => s.score === best).map((s) => s.media);
  // The list carries no relations; one search does, for every anime with the name in its title.
  const lookup = relationLookup(source, [...fetched, ...(await source.search(q.words.join(" ")))]);
  const show = await showOf(named, lookup);
  // A walk cut short can't tell what the named show has left, so the pick stands.
  if (!show || show.some((m) => m.id === chosen.media.id)) return r;
  const listed = new Map((await source.listMedia()).map((m) => [m.id, status(m)]));
  const left = leftToWatch(show, (m) => listed.get(m.id) ?? status(m), intent);
  if (!left) return r;
  return {
    kind: "ambiguous",
    candidates: [left, chosen.media],
    why: chosen.yielded
      ? `"${query}" is in the title of a show with more to watch, and a different show on your list only has it in another name or inside a word.`
      : `"${query}" is the title of a show with more to watch, and a different show on your list has that name in its title.`,
  };
}

/**
 * The named show: `named` and every aired anime joined to it through SEQUEL and PREQUEL edges
 * (its seasons, parts, movies, OVAs and specials, not its spin-offs). Relations come from what
 * this call already fetched, else one request per step of the walk that lacks them. Undefined
 * when the walk would take in more than SHOW_LIMIT anime or SHOW_FETCHES requests. `unaired`
 * collects the IDs of the unaired anime the walk reached and didn't walk past. With `reaching`,
 * only how those anime are joined matters: unaired ones count (a planned season is one of the
 * show's), nothing is fetched once all are reached, and a walk that hits a limit gives what it
 * found and sets `cut`.
 */
async function showOf(
  named: Media[],
  lookup: ReturnType<typeof relationLookup>,
  unaired?: Set<number>,
  reaching?: { ids: number[]; cut: boolean },
): Promise<Media[] | undefined> {
  const seen = new Set(named.map((m) => m.id));
  let frontier = named.map((m) => m.id);
  const show: Media[] = [];
  let fetches = 0;
  while (frontier.length) {
    const missing = frontier.filter((id) => !lookup.known.get(id)?.relations);
    if (missing.length && !reaching?.ids.every((id) => seen.has(id))) {
      if (fetches++ < SHOW_FETCHES) await lookup.load(missing);
      else if (!reaching) return undefined;
      else reaching.cut = true;
    }
    const next: number[] = [];
    for (const id of frontier) {
      const m = lookup.known.get(id);
      if (!m) continue;
      show.push(m);
      for (const e of m.relations?.edges ?? []) {
        if ((e.relationType !== "SEQUEL" && e.relationType !== "PREQUEL") || e.node.type !== "ANIME") continue;
        if (seen.has(e.node.id)) continue;
        seen.add(e.node.id);
        // Nothing past an unaired entry has aired either; status unknown counts as aired.
        if (!reaching && e.node.status !== undefined && !hasAired({ status: e.node.status, startDate: e.node.startDate ?? null })) {
          unaired?.add(e.node.id);
          continue;
        }
        if (seen.size > SHOW_LIMIT) {
          if (!reaching) return undefined;
          reaching.cut = true;
          continue;
        }
        next.push(e.node.id);
      }
    }
    frontier = next;
  }
  return show;
}

/** The entries of one show on the user's list, in the order they aired; `partial` when there may be more that weren't reached. */
export interface ListedShow {
  entries: Media[];
  partial: boolean;
}

/**
 * Every entry of `from`'s show on the user's list, movies included: those joined to it by sequels,
 * looking from it and from each listed title that matches the name or starts alike. A name that the
 * show's first season doesn't have, listed or not, is an arc's ("demon slayer mugen train", a movie
 * and a series; "attack on titan final season"), and means only the entries that do. One request, or up to SHOW_FETCHES more when unlisted seasons lie between them or one of those is another show.
 */
async function listedShow(from: Media[], name: ParsedQuery, source: AnimeSource): Promise<ListedShow> {
  const list = await source.listMedia();
  const own = new Set(from.map((m) => m.id));
  const alike = list.filter((m) => !own.has(m.id) && (matchScore(m, name) > 0 || from.some((f) => sameFranchise([f, m]))));
  const all = [...own, ...alike.map((m) => m.id)];
  const ids = all.slice(0, SHOW_LIMIT);
  const lookup = relationLookup(source, list);
  await lookup.load(ids);
  const reaching = { ids, cut: false };
  const show = new Map((await showOf([from[0]!], lookup, undefined, reaching))?.map((m) => [m.id, m]));
  const entries = list
    .flatMap((m) => {
      const found = show.get(m.id);
      return found ? [{ ...found, mediaListEntry: m.mediaListEntry }] : [];
    })
    .sort((a, b) => dateKey(a) - dateKey(b));
  const first = [...show.values()].filter(isSeries).sort((a, b) => dateKey(a) - dateKey(b))[0];
  const whole = first !== undefined && matchScore(first, name) > 0;
  return { entries: whole ? entries : entries.filter((m) => matchScore(m, name) > 0), partial: all.length > ids.length || (reaching.cut && !ids.every((id) => show.has(id))) };
}

/**
 * For a question about a show whose seasons tie (nothing is changed, so nothing can go to the
 * wrong one): the whole show. Undefined when the tied anime aren't all one show, joined by
 * sequels, or aren't all listed.
 */
export async function listedSeasons(tied: Media[], name: ParsedQuery, source: AnimeSource): Promise<ListedShow | undefined> {
  if (tied.length < 2 || tied.some((m) => !m.mediaListEntry || typeOf(m) !== "ANIME")) return undefined;
  const show = await listedShow(tied, name, source);
  return tied.every((t) => show.entries.some((m) => m.id === t.id)) ? show : undefined;
}

/**
 * The same for a plain name that found one anime, when it's the show's first season or fits that one
 * as well: the name of a show is often that season's title. Undefined for a later season, a movie,
 * or when no other listed title has the name in it: it's that season's own then ("demon slayer
 * entertainment district arc"), or there's nothing else of the show (no request for either).
 */
export async function wholeShow(media: Media, name: ParsedQuery, source: AnimeSource): Promise<ListedShow | undefined> {
  if (!media.mediaListEntry || typeOf(media) !== "ANIME" || !isSeries(media)) return undefined;
  if (!(await source.listMedia()).some((m) => m.id !== media.id && matchScore(m, name) > 0)) return undefined;
  const show = await listedShow([media], name, source);
  // Its first season may have lost only by its format (an ONA to a later TV season).
  const first = show.entries.find(isSeries);
  return first && show.entries.length > 1 && matchScore(first, name) >= matchScore(media, name) ? show : undefined;
}

/**
 * Several planned seasons tie (R1.12). When they're seasons of one show, the next one to watch
 * is the earliest in sequel order, as long as every aired season before it is completed (or being
 * rewatched) on the list (a gap may be a season the user is watching but never logged). Only aired seasons are
 * taken; one that hasn't aired counts when the walk reaches it, and comes after them. Undefined,
 * so the caller asks, when none has aired, the walk can't join them all or reach every season
 * of the show, or the sequel order
 * doesn't put them in one line that agrees with the air dates (a prequel made later). Costs one
 * search (none when the call already made it) and at most SHOW_FETCHES relation fetches.
 */
async function nextPlanned(
  q: ParsedQuery,
  tied: Media[],
  source: AnimeSource,
  fetched: Media[],
  language: TitleLanguage,
): Promise<Extract<Resolution, { kind: "match" }> | undefined> {
  const aired = tied.filter(hasAired);
  if (!aired.length) return undefined;
  // The list carries no relations; one search does, for every anime with the name in its title.
  const lookup = relationLookup(source, [...fetched, ...(await source.search(q.words.join(" ")))]);
  const unaired = new Set<number>();
  const show = await showOf([aired[0]!], lookup, unaired);
  if (!show) return undefined;
  // A member whose relations didn't load (a list copy carries none) could hide a season before it.
  if (show.some((m) => !m.relations)) return undefined;
  const members = new Map(show.map((m) => [m.id, m]));
  if (!tied.every((m) => members.has(m.id) || unaired.has(m.id))) return undefined;
  // What follows what within the show, from the SEQUEL and PREQUEL edges either side carries.
  const sequels = new Map<number, Set<number>>(show.map((m) => [m.id, new Set<number>()]));
  for (const m of show) {
    for (const e of m.relations?.edges ?? []) {
      if ((e.relationType !== "SEQUEL" && e.relationType !== "PREQUEL") || e.node.type !== "ANIME") continue;
      // An anime the walk reached but couldn't load: a season there could be a gap, unseen.
      if (!members.has(e.node.id) && !unaired.has(e.node.id)) return undefined;
      if (!members.has(e.node.id)) continue;
      if (e.relationType === "SEQUEL") sequels.get(m.id)!.add(e.node.id);
      if (e.relationType === "PREQUEL") sequels.get(e.node.id)!.add(m.id);
    }
  }
  const after = (id: number): Set<number> => {
    const reached = new Set<number>();
    const stack = [...(sequels.get(id) ?? [])];
    while (stack.length) {
      const next = stack.pop()!;
      if (reached.has(next)) continue;
      reached.add(next);
      stack.push(...(sequels.get(next) ?? []));
    }
    return reached;
  };
  // One line: of every two, one follows the other and not back (no branch, no loop), and the
  // later one in sequel order didn't air first. The earliest is then the one with no other before it.
  const reach = new Map(aired.map((m) => [m.id, after(m.id)]));
  const follows = (a: Media, b: Media) => reach.get(b.id)!.has(a.id) && !reach.get(a.id)!.has(b.id) && dateKey(a) >= dateKey(b);
  if (!aired.every((a) => aired.every((b) => a === b || follows(a, b) || follows(b, a)))) return undefined;
  const first = aired.find((m) => aired.every((o) => o === m || follows(o, m)));
  if (!first) return undefined;
  const listed = new Map((await source.listMedia()).map((m) => [m.id, status(m)]));
  const before = show.filter((m) => m.id !== first.id && after(m.id).has(first.id) && isSeries(m) && hasAired(m));
  // A season before it that isn't watched (skipped in the list, dropped, or planned but not
  // tied): the user may be watching that one.
  if (before.some((m) => listed.get(m.id) !== "COMPLETED" && listed.get(m.id) !== "REPEATING")) return undefined;
  // The one right before it in sequel order, which isn't always the latest to air.
  const last = before.find((b) => !before.some((o) => o !== b && after(b.id).has(o.id)));
  return {
    kind: "match",
    media: first,
    why: last
      ? `it's on your plan-to-watch list and comes next after ${displayTitle(last.title, language)}`
      : "it's on your plan-to-watch list and comes first in the show",
  };
}

/**
 * What the named show has left to watch, the likeliest for `intent` first: an aired entry of it
 * on the list that isn't completed, else the first aired season that isn't on the list and
 * started after every entry that is (a gap in the list isn't a season left). Undefined when
 * everything that has aired is watched.
 */
function leftToWatch(show: Media[], statusOf: (m: Media) => Status, intent: Intent): Media | undefined {
  const aired = show.filter(hasAired);
  const ranks = STATUS_RANK[intent];
  const listed = aired.filter((m) => statusOf(m) !== "NONE");
  const unfinished = listed.filter((m) => statusOf(m) !== "COMPLETED");
  if (unfinished.length) return unfinished.sort((a, b) => ranks[statusOf(a)] - ranks[statusOf(b)] || dateKey(a) - dateKey(b))[0];
  const after = Math.max(-1, ...listed.map(dateKey));
  return aired.filter((m) => statusOf(m) === "NONE" && isSeries(m) && dateKey(m) > after).sort((a, b) => dateKey(a) - dateKey(b))[0];
}

/**
 * Which of `wanted` follow `from` through SEQUEL edges, movies included (season 1, the movie,
 * season 2). Stops once all are found or after 15 anime, fetching only what isn't known yet.
 * A manga's sequels are the ones of its own format (a manga's next manga, a novel's next novel),
 * not an adaptation.
 */
async function sequelsReached(from: Media[], wanted: number[], source: AnimeSource, fetched: Media[]): Promise<Set<number>> {
  const { known, learn, load } = relationLookup(source, fetched);
  from.forEach(learn);
  const type = typeOf(from[0] ?? {});
  const formats = type === "MANGA" ? new Set(from.map((m) => m.format ?? "")) : CHAIN_FORMATS;
  const wantedSet = new Set(wanted);
  const found = new Set<number>();
  const seen = new Set(from.map((m) => m.id));
  let frontier = [...seen];
  const expand = (id: number, next: number[]) => {
    const edges: RelationEdge[] = known.get(id)?.relations?.edges ?? [];
    for (const e of edges) {
      if (e.relationType !== "SEQUEL" || e.node.type !== type || !formats.has(e.node.format ?? "")) continue;
      if (seen.has(e.node.id)) continue;
      seen.add(e.node.id);
      next.push(e.node.id);
      if (wantedSet.has(e.node.id)) found.add(e.node.id);
    }
  };
  while (frontier.length && found.size < wantedSet.size && seen.size < 15) {
    const next: number[] = [];
    let i = 0;
    while (i < frontier.length && found.size < wantedSet.size && seen.size < 15 && known.get(frontier[i]!)?.relations) {
      expand(frontier[i]!, next);
      i++;
    }
    if (i < frontier.length && found.size < wantedSet.size && seen.size < 15) {
      // Peek later already-known frontier nodes without mutating `seen`/`next`: if they already
      // reach every wanted sequel, return immediately without an unnecessary `getRelated` call.
      const knownFound = new Set(found);
      for (let j = i + 1; j < frontier.length; j++) {
        for (const e of known.get(frontier[j]!)?.relations?.edges ?? []) {
          if (e.relationType !== "SEQUEL" || e.node.type !== type || !formats.has(e.node.format ?? "")) continue;
          if (!seen.has(e.node.id) && wantedSet.has(e.node.id)) knownFound.add(e.node.id);
        }
      }
      if (knownFound.size >= wantedSet.size) return knownFound;
      const missing = frontier.slice(i).filter((id) => !known.get(id)?.relations);
      await load(missing);
      for (; i < frontier.length && found.size < wantedSet.size && seen.size < 15; i++) {
        expand(frontier[i]!, next);
      }
    }
    frontier = next;
  }
  return found;
}

/** A pick, or a question; `planned` holds a tie between plan-to-watch entries that `nextPlanned` may settle. */
type Picked = Resolution & { planned?: Media[] };

/** Intents for which a tie between planned seasons of one show means the next one to watch (see `nextPlanned`). */
const NEXT_PLANNED = new Set<Intent>(["progress", "status", "show"]);

function pick(query: string, intent: Intent, pool: Scored[], movie = false): Picked {
  const ranks = STATUS_RANK[intent];
  if (intent === "add") {
    // "Add Frieren" means season 1, unless a later season matches the words clearly better.
    const roots = pool.filter((s) => isRoot(s.media));
    const bestRoot = Math.max(-1, ...roots.map((s) => s.score));
    const bestOther = Math.max(-1, ...pool.filter((s) => !isRoot(s.media)).map((s) => s.score));
    if (roots.length && bestRoot >= bestOther) pool = roots;
  }
  const useScore = intent !== "rate" && intent !== "remove";
  const key = (s: Scored) => [
    ranks[status(s.media)],
    // A rating ignores the score between listed shows (which one was finished decides), but a
    // show that gave way still ranks after the one it gave way to. Between shows not on the
    // list, nothing else tells them apart: the better match is the one meant. A removal keeps asking.
    useScore || (intent === "rate" && status(s.media) === "NONE") ? -s.score : intent === "rate" ? Number(Boolean(s.yielded)) : 0,
    FORMAT_ORDER[s.media.format ?? ""] ?? 5,
  ];
  const cmp = (a: Scored, b: Scored) => {
    const ka = key(a);
    const kb = key(b);
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i]! - kb[i]!;
    return dateKey(a.media) - dateKey(b.media);
  };
  const sorted = [...pool].sort(cmp);
  const top = sorted[0]!;
  const tied = sorted.filter((s) => key(s).every((v, i) => v === key(top)[i]));
  // Only a full tie (status, match and format) between planned seasons: never a remake, and
  // not between movies, OVAs or music videos.
  const planned =
    NEXT_PLANNED.has(intent) && status(top.media) === "PLANNING" && tied.length > 1 && tied.every((s) => isSeries(s.media))
      ? tied.map((s) => s.media)
      : undefined;

  const remakes = sorted.filter(
    (s) => ranks[status(s.media)] === ranks[status(top.media)] && isRemake(s.media, top.media),
  );
  if (remakes.length) {
    return {
      kind: "ambiguous",
      candidates: [top.media, ...remakes.map((s) => s.media)],
      why: `"${query}" has more than one version.`,
    };
  }

  // Shows that only contain the words, equally likely but for their format, are different
  // shows when they aren't one franchise ("Idol Jihen" and "Idol Ace" for "idol"): the format
  // decides between seasons and a movie of one show, not between shows.
  if ((useScore || (intent === "rate" && status(top.media) === "NONE")) && top.score < NORMALIZED_EXACT) {
    const alike = sorted.filter((s) => ranks[status(s.media)] === ranks[status(top.media)] && s.score === top.score);
    if (alike.length > 1 && !sameFranchise(alike.map((s) => s.media))) {
      return {
        kind: "ambiguous",
        candidates: alike.slice(0, MAX_CANDIDATES).map((s) => s.media),
        why: `"${query}" matches ${alike.length} shows equally well.`,
        tied: alike.map((s) => s.media),
        // Titles that don't start alike may still be seasons of one show; not when formats differ.
        ...(planned && alike.length === tied.length && { planned }),
      };
    }
  }

  if (tied.length === 1) return { kind: "match", media: top.media, why: statusWhy(top.media) };

  // Several equally likely seasons of one franchise, none of them in progress on the list:
  // the earliest is the natural reading ("add Frieren" means season 1; after finishing
  // season 1, "watched episode 2 of Frieren" means season 2).
  // Not a manga and its light novel, which share a title but are different works, nor one of
  // several movies when a question asked about "the movie".
  const oneFormat = new Set(tied.map((s) => s.media.format)).size === 1;
  const whichMovie = movie && top.media.format === "MOVIE" && (intent === "show" || intent === "lookup");
  if ((intent === "add" || status(top.media) === "NONE") && oneFormat && !whichMovie && sameFranchise(tied.map((s) => s.media))) {
    const first = tied[0]!.media;
    const manga = typeOf(first) === "MANGA";
    // Only an episode update means "the next one to watch"; otherwise it's simply the earliest, season 1.
    const why =
      intent === "progress"
        ? manga ? "it's the next part, and not on your list yet" : "it's the next season, and not on your list yet"
        : manga ? "it's the first part" : "it's the first season";
    return { kind: "match", media: first, why };
  }
  if (!oneFormat && tied.every((s) => typeOf(s.media) === "MANGA") && sameFranchise(tied.map((s) => s.media))) {
    return {
      kind: "ambiguous",
      candidates: tied.slice(0, MAX_CANDIDATES).map((s) => s.media),
      why: `"${query}" is the title of more than one work (a manga and a light novel, say).`,
    };
  }

  return {
    kind: "ambiguous",
    candidates: tied.slice(0, MAX_CANDIDATES).map((s) => s.media),
    why: `"${query}" matches ${tied.length} shows equally well.`,
    tied: tied.map((s) => s.media),
    ...(planned && { planned }),
  };
}

/** AniList statuses for something that has started airing. */
export const AIRED = new Set(["RELEASING", "FINISHED", "HIATUS"]);

function hasAired(m: Pick<Media, "status" | "startDate">): boolean {
  return AIRED.has(m.status ?? "") && Boolean(m.startDate?.year);
}

/**
 * The first season to count from, or an ambiguity when equally good first seasons
 * belong to different shows or versions ("Hunter x Hunter" 1999 / 2011).
 */
function pickRoot(pool: Scored[], label: string): { root: Media } | Resolution {
  const roots = rootsOf(pool);
  const root = roots[0]?.media;
  if (!root) return { kind: "none", why: `Couldn't find "${label}" on AniList.` };
  const rivals = roots.filter((s) => s.score === roots[0]!.score).map((s) => s.media);
  const versions = roots.filter((s) => isRemake(s.media, root)).map((s) => s.media);
  if (versions.length) {
    const all = [root, ...versions];
    // If only one version is on the user's list, that's the one they mean.
    const listed = all.filter((m) => m.mediaListEntry);
    if (listed.length === 1) return { root: listed[0]! };
    return { kind: "ambiguous", candidates: all.slice(0, MAX_CANDIDATES), why: `"${label}" has more than one version.` };
  }
  if (!sameFranchise(rivals)) {
    return { kind: "ambiguous", candidates: rivals.slice(0, MAX_CANDIDATES), why: `"${label}" matches more than one show.` };
  }
  return { root };
}

/** First seasons that best match the words, sorted best first. */
function rootsOf(pool: Scored[]): Scored[] {
  return pool
    .filter((s) => isRoot(s.media))
    .sort((a, b) => b.score - a.score || dateKey(a.media) - dateKey(b.media));
}

/**
 * "The new season" (the most recent one that has aired) and "the next season" (the one
 * after the furthest the user has started), found by walking the sequel chain from season 1.
 */
async function resolveRelative(
  query: string,
  q: ParsedQuery,
  pool: Scored[],
  source: AnimeSource,
  fetched: Media[],
  language: TitleLanguage,
): Promise<Resolution> {
  const picked = pickRoot(pool, query);
  if (!("root" in picked)) return picked;
  const { root } = picked;

  const entries = await seasonChain(root, Number.POSITIVE_INFINITY, source, fetched);
  const chain = entries.map((e) => e.media);

  if (q.hint.latest) {
    const aired = chain.filter(hasAired).filter((m) => q.hint.part === undefined || (titlePart(m) ?? 1) === q.hint.part);
    const latest = aired.at(-1);
    if (!latest) return { kind: "none", why: `No season of ${displayTitle(root.title, language)} has aired yet.` };
    return { kind: "match", media: latest, why: "it's the latest season that has aired" };
  }

  // Next: after the furthest season the user has started (anything on the list but plan-to-watch).
  let anchor = -1;
  chain.forEach((m, i) => {
    if (m.mediaListEntry && m.mediaListEntry.status !== "PLANNING") anchor = i;
  });
  const why = anchor >= 0 ? `it's the season after ${displayTitle(chain[anchor]!.title, language)}` : "it's the sequel to the first season";
  const part = q.hint.part;
  if (part === undefined) {
    const next = chain[anchor >= 0 ? anchor + 1 : 1];
    if (!next) {
      const after = anchor >= 0 ? chain[anchor]! : root;
      return { kind: "none", why: `AniList doesn't list a season after ${displayTitle(after.title, language)} yet.` };
    }
    return { kind: "match", media: next, why };
  }
  // "Next season part 2": that part of the season after the one started, or after season 1,
  // never another part or season (#63).
  const from = entries[Math.max(anchor, 0)]!;
  const next = entries.find((e, i) => i > Math.max(anchor, 0) && e.season > from.season);
  if (!next) return { kind: "none", why: `AniList doesn't list a season after ${displayTitle(from.media.title, language)} yet.` };
  const wanted = entries.find((e) => e.season === next.season && e.part === part);
  if (!wanted) {
    return { kind: "none", why: `AniList doesn't list a part ${part} of ${displayTitle(next.media.title, language)}.` };
  }
  return { kind: "match", media: wanted.media, why: part === next.part ? why : `${why}, part ${part}` };
}

interface SeasonEntry {
  media: Media;
  season: number;
  part: number;
}

/**
 * Anime with their relations: what this call already fetched (the list and search results,
 * which carry relations), fetching only the anime it lacks, two sequel steps per request.
 */
function relationLookup(source: AnimeSource, fetched: Media[]) {
  const known = new Map<number, Media>();
  const learn = (m: Media) => {
    const had = known.get(m.id);
    // Keep the copy that has relations, and the list entry from whichever copy has one.
    const keep = had?.relations && !m.relations ? had : m;
    known.set(m.id, { ...keep, mediaListEntry: m.mediaListEntry ?? had?.mediaListEntry ?? null });
  };
  fetched.forEach(learn);
  /** Fetches anime (or manga) with their relations, and their related ones in full, in <=50-ID chunks. */
  const load = async (ids: number[]) => {
    for (let i = 0; i < ids.length; i += MAX_RELATED_BATCH) {
      for (const m of await source.getRelated(ids.slice(i, i + MAX_RELATED_BATCH))) {
        learn(m);
        for (const edge of m.relations?.edges ?? []) {
          const node = edge.node as RelationEdge["node"] & Partial<Media>;
          if (node.relations) learn(node as Media);
        }
      }
    }
  };
  /** The anime with its relations, fetching it (and its related anime, in full) if needed. */
  const full = async (id: number): Promise<Media | undefined> => {
    if (!known.get(id)?.relations) await load([id]);
    return known.get(id)?.relations ? known.get(id) : undefined;
  };
  return { known, learn, full, load };
}

/**
 * Seasons in sequel order from `root`, stopping after the first one past season `upTo`.
 * Walks what this call already fetched (`fetched`: the list and search results, which carry
 * relations) and fetches only the anime it lacks, two sequel steps per request.
 */
async function seasonChain(root: Media, upTo: number, source: AnimeSource, fetched: Media[]): Promise<SeasonEntry[]> {
  const { known, learn, full } = relationLookup(source, fetched);
  learn(root);

  const chain: SeasonEntry[] = [];
  let current: Media | undefined = known.get(root.id);
  let season = titleSeason(root) ?? 1;
  let part = titlePart(root) ?? 1;
  const seen = new Set<number>();
  while (current && !seen.has(current.id) && chain.length < 15) {
    seen.add(current.id);
    chain.push({ media: current, season, part });
    if (season > upTo) break;
    const edges: RelationEdge[] = (await full(current.id))?.relations?.edges ?? [];
    const sequel = edges.find(
      (e) => e.relationType === "SEQUEL" && e.node.type === "ANIME" && SERIES_FORMATS.has(e.node.format ?? ""),
    );
    if (!sequel) break;
    current = known.get(sequel.node.id) ?? (await full(sequel.node.id));
    if (!current) break;
    const ts = titleSeason(current);
    const tp = titlePart(current);
    if (ts !== undefined) {
      season = ts;
      part = tp ?? 1;
    } else if (tp !== undefined && tp >= 2) {
      part = tp;
    } else {
      season += 1;
      part = 1;
    }
  }
  return chain;
}

async function resolveSeason(
  q: ParsedQuery,
  intent: Intent,
  pool: Scored[],
  source: AnimeSource,
  fetched: Media[],
): Promise<Resolution> {
  const wantSeason = q.hint.season ?? 1;
  const fits = (season: number, part: number) =>
    season === wantSeason && (q.hint.part === undefined || part === q.hint.part);

  // 1. A title that states the season ("Sousou no Frieren 2nd Season").
  let matches = pool
    .map((s) => ({ media: s.media, season: titleSeason(s.media) ?? 1, part: titlePart(s.media) ?? 1 }))
    .filter((e) => titleSeason(e.media) !== undefined || wantSeason === 1)
    .filter((e) => fits(e.season, e.part));
  let how = "its title";
  // Seasons from the sequel chain are one show's by construction; titles may name different shows.
  let oneShow = false;

  // 2. Otherwise walk the sequel chain from season 1 ("Shingeki no Kyojin: The Final Season" is season 4).
  if (matches.length === 0 || wantSeason === 1) {
    const picked = pickRoot(pool, q.exact);
    if (!("root" in picked) && picked.kind === "ambiguous") return picked;
    const root = "root" in picked ? picked.root : undefined;
    if (root) {
      const chain = await seasonChain(root, wantSeason, source, fetched);
      const fromChain = chain.filter((e) => fits(e.season, e.part));
      if (fromChain.length) {
        matches = fromChain;
        how = "the sequel order on AniList";
        oneShow = true;
      }
    }
  }

  // 3. A part with no season ("the final season part 2"): titles like "The Final Season Part 2"
  // carry no season number (AniList's fan tags call it season 4), so match the part among the
  // titles that fit the words.
  if (matches.length === 0 && q.hint.season === undefined && q.hint.part !== undefined) {
    const part = q.hint.part;
    const ranks = STATUS_RANK[intent];
    const withPart = pool.filter((s) => titlePart(s.media) === part);
    const bestScore = Math.max(...withPart.map((s) => s.score));
    // Best word match first, then the list status the intent points at; a tie is ambiguous.
    const parts = withPart.filter((s) => s.score === bestScore).map((s) => s.media);
    const bestRank = Math.min(...parts.map((m) => ranks[status(m)]));
    const top = parts.filter((m) => ranks[status(m)] === bestRank);
    if (top.length === 1) {
      const m = top[0]!;
      const why = parts.length === 1 ? "going by its title" : `and ${statusWhy(m)}`;
      return { kind: "match", media: m, why: `it's part ${part}, ${why}` };
    }
    if (top.length > 1) {
      return {
        kind: "ambiguous",
        candidates: top.slice(0, MAX_CANDIDATES),
        why: `"${q.exact}" part ${part} matches ${top.length} shows.`,
      };
    }
  }

  // Name only what was asked: "part 5" alone is not "season 1 part 5".
  const label = [
    q.hint.season !== undefined ? `season ${q.hint.season}` : "",
    q.hint.part !== undefined ? `part ${q.hint.part}` : "",
  ].filter(Boolean).join(" ") || `season ${wantSeason}`;
  // "the part of part 2" and "the first part of part 2" read wrong: a part-only request already names the part.
  const partOnly = q.hint.season === undefined && q.hint.part !== undefined;
  if (matches.length === 0) {
    return { kind: "none", why: `Couldn't find ${label} of "${q.exact}" on AniList.` };
  }
  if (matches.length === 1) {
    return { kind: "match", media: matches[0]!.media, why: `it's ${label}, going by ${how}` };
  }

  // Removing deletes a list entry, so it never guesses between listed parts of one season:
  // "season 1" doesn't say whether Part 1 or Part 2 should go.
  if (intent === "remove") {
    const listed = matches.filter((e) => e.media.mediaListEntry);
    if (listed.length === 1) {
      return { kind: "match", media: listed[0]!.media, why: partOnly ? `it's ${label}, the one on your list` : `it's the part of ${label} on your list` };
    }
    if (listed.length > 1) {
      listed.sort((a, b) => a.part - b.part || dateKey(a.media) - dateKey(b.media));
      return {
        kind: "ambiguous",
        candidates: listed.slice(0, MAX_CANDIDATES).map((e) => e.media),
        why: `${label[0]!.toUpperCase()}${label.slice(1)} of "${q.exact}" matches ${listed.length} entries on your list.`,
      };
    }
  }

  // Several parts of the same season: prefer the one the intent points at, else the first part.
  const ranks = STATUS_RANK[intent];
  matches.sort((a, b) => ranks[status(a.media)] - ranks[status(b.media)] || a.part - b.part || dateKey(a.media) - dateKey(b.media));
  let best = matches[0]!;
  // "Love Live! 2nd Season" and "Love Live! Sunshine!! 2nd Season" are both season 2 of
  // something, not two parts of one season: ask which show (#62), unless only one is
  // titled as asked ("Sword Art Online II", not "Sword Art Online Alternative: ... II").
  if (!oneShow) {
    const likeliest = matches.filter((e) => ranks[status(e.media)] === ranks[status(best.media)]).map((e) => e.media);
    const shows = likeliest.length > 1 ? await showGroups(likeliest, source, fetched) : [];
    const titled = shows.filter((g) => g.some((m) => titledAs(m, q)));
    if (titled.length === 1) best = matches.find((e) => e.media === titled[0]![0])!;
    else if (shows.length > 1) {
      return {
        kind: "ambiguous",
        candidates: shows.slice(0, MAX_CANDIDATES).map((g) => g[0]!),
        why: `${label[0]!.toUpperCase()}${label.slice(1)} of "${q.exact}" matches ${shows.length} shows.`,
      };
    }
  }
  const why =
    status(best.media) === "NONE"
      ? partOnly
        ? `it's ${label}, the earliest that fits`
        : `it's the first part of ${label}`
      : `it's ${label} and ${statusWhy(best.media)}`;
  return { kind: "match", media: best.media, why };
}

/** Relations that keep two anime within one show: its seasons and parts, and side stories of them. */
const SAME_SHOW = new Set(["SEQUEL", "PREQUEL", "SIDE_STORY", "PARENT"]);

/**
 * `items` grouped by show: anime joined, directly or through each other, by `SAME_SHOW` edges
 * (the parts of one season, a season's side story), in the order each group first appears.
 * Each group's anime keep their order in `items`. A remake or spin-off is a different show.
 */
async function showGroups(items: Media[], source: AnimeSource, fetched: Media[]): Promise<Media[][]> {
  const { known, learn, load } = relationLookup(source, fetched);
  items.forEach(learn);
  const missing = [...new Set(items.map((m) => m.id))].filter((id) => !known.get(id)?.relations);
  if (missing.length) await load(missing);
  const ids = new Set(items.map((m) => m.id));
  const linked = new Map<number, Set<number>>(items.map((m) => [m.id, new Set<number>()]));
  for (const m of items) {
    for (const e of known.get(m.id)?.relations?.edges ?? []) {
      if (!SAME_SHOW.has(e.relationType) || !ids.has(e.node.id)) continue;
      linked.get(m.id)!.add(e.node.id);
      linked.get(e.node.id)!.add(m.id);
    }
  }
  const group = new Map<number, number>();
  for (const m of items) {
    if (group.has(m.id)) continue;
    const stack = [m.id];
    while (stack.length) {
      const id = stack.pop()!;
      if (group.has(id)) continue;
      group.set(id, m.id);
      stack.push(...linked.get(id)!);
    }
  }
  const groups = new Map<number, Media[]>();
  for (const m of items) {
    const key = group.get(m.id)!;
    if (groups.has(key)) groups.get(key)!.push(m);
    else groups.set(key, [m]);
  }
  return [...groups.values()];
}

/**
 * A title with the query's words once season and part words are left out ("My Hero Academia
 * Season 2", "Mob Psycho 100 II"). Words, not `exact`, so "the second season of sword art
 * online" compares like "sword art online season 2". `own` leaves out synonyms.
 */
function titledAs(m: Media, q: ParsedQuery, own = false): boolean {
  const asked = q.words.join(" ");
  const entries = own ? titleIndex(m).own : titleIndex(m).all;
  return entries.some(({ name }) => parseQuery(name.replace(/ (?:ii|iii|iv|v|vi)$/, "")).words.join(" ") === asked);
}

/** True when one of the show's titles is, or starts with, this number ("86", "86 Part 2"), not just contains it. */
export function titledWithNumber(m: Media, digits: string): boolean {
  return titleIndex(m).all.some(({ name }) => name === digits || name.startsWith(`${digits} `));
}

/** A candidate as the user would tell it apart: "Attack on Titan (Shingeki no Kyojin) (TV, 2013), on your list: completed". */
export function candidateLabel(m: Media, language: TitleLanguage): string {
  const meta = [m.format, releaseYear(m)].filter(Boolean).join(", ");
  const entry = m.mediaListEntry ? `on your list: ${m.mediaListEntry.status.toLowerCase()}` : "not on your list";
  return `${bothTitles(m.title, language)}${meta ? ` (${meta})` : ""}, ${entry}`;
}

/** Candidates keep a second title: the user may know the show by either name. */
export function describeCandidates(candidates: Media[], language: TitleLanguage): string {
  return candidates.map((m) => `[${m.id}] ${candidateLabel(m, language)}`).join("\n");
}
