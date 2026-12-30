/**
 * look_up: who is behind a show (its cast, staff and reviews), and what a person, a character
 * or a studio has been in, set against the user's list.
 */
import type {
  AniListClient,
  CastEdge,
  CharacterDetail,
  Credit,
  Credits,
  Media,
  PersonDetail,
  StudioDetail,
  VoiceLanguage,
  Viewer,
} from "./anilist";
import { typeOf } from "./anilist";
import { describeEntry, displayTitle, normalize } from "./logic";
import { plainSynopsis } from "./whatsnext";

export const LOOKUPS = ["cast", "staff", "reviews", "person", "character", "studio"] as const;
export type Lookup = (typeof LOOKUPS)[number];
/** The lookups about one show; the rest are about a name of their own. */
export type ShowLookup = Extract<Lookup, "cast" | "staff" | "reviews">;
export type NameLookup = Exclude<Lookup, ShowLookup>;

export const CREDIT_SORTS = { popularity: "POPULARITY_DESC", score: "SCORE_DESC", newest: "START_DATE_DESC" } as const;
export type CreditSort = keyof typeof CREDIT_SORTS;

const SORT_LABEL: Record<CreditSort, string> = { popularity: "most popular first", score: "highest rated first", newest: "newest first" };

/** Titles, characters or people listed by default. */
export const LOOKUP_LIMIT = 10;
/** The most AniList gives of anything nested in one page (checked live 2026-12-22). */
export const LOOKUP_MAX = 25;
/** How much of a person's or character's description is shown. */
const BIO_LENGTH = 300;
/** Titles on the user's own list shown before the rest. */
const MINE_SHOWN = 10;

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

function named(p: { id: number; name: { full: string | null; native?: string | null } }): string {
  return `${p.name.full ?? p.name.native ?? "Unnamed"} [${p.id}]`;
}

/** "More: page 2." when AniList has more. */
function morePages(hasNextPage: boolean | null | undefined, page: number): string[] {
  return hasNextPage ? [`More: page ${page + 1}.`] : [];
}

export interface ShowLookupOptions {
  language: VoiceLanguage;
  limit?: number;
  page: number;
}

/** A show's cast, its staff and studios, or what reviewers and scores say about it. */
export async function lookUpShow(client: AniListClient, viewer: Viewer, find: ShowLookup, media: Media, options: ShowLookupOptions): Promise<string> {
  const title = `${displayTitle(media.title, viewer.titleLanguage)} [${media.id}]`;
  const { page } = options;
  const limit = options.limit ?? (find === "reviews" ? 5 : find === "cast" ? LOOKUP_LIMIT : LOOKUP_MAX);
  if (find === "cast") {
    const { edges, hasNextPage } = await client.castOf(media.id, options.language, limit, page);
    if (!edges.length) return page > 1 ? `No more characters for ${title}.` : `AniList lists no characters for ${title}.`;
    const voiced = typeOf(media) === "ANIME";
    const language = capitalize(options.language);
    const line = (e: CastEdge) => {
      const voices = e.voiceActors.map(named).join(", ");
      return `${named(e.node)}, ${(e.role ?? "background").toLowerCase()}${voiced ? `: ${voices || `no ${language} voice listed`}` : ""}`;
    };
    const head = voiced ? `Cast of ${title}, characters with their ${language} voices:` : `Characters in ${title}:`;
    return [head, ...edges.map(line), ...morePages(hasNextPage, page)].join("\n");
  }
  if (find === "staff") {
    const { edges, studios, hasNextPage } = await client.staffOf(media.id, limit, page);
    if (!edges.length && page > 1) return `No more staff for ${title}.`;
    if (!edges.length && !studios.length) return `AniList lists no staff for ${title}.`;
    const studio = (main: boolean) => studios.filter((s) => s.isMain === main).map((s) => `${s.node.name} [${s.node.id}]`).join(", ");
    const lines = [`Staff of ${title}:`];
    if (page === 1 && studio(true)) lines.push(`Animation studio: ${studio(true)}`);
    if (page === 1 && studio(false)) lines.push(`Producers: ${studio(false)}`);
    lines.push(...edges.map((e) => `${e.role ?? "Staff"}: ${named(e.node)}`), ...morePages(hasNextPage, page));
    return lines.join("\n");
  }
  const { reviews, distribution, averageScore, hasNextPage } = await client.reviewsOf(media.id, limit, page);
  const votes = distribution.reduce((n, d) => n + d.amount, 0);
  const lines = [`What AniList users think of ${title}:`];
  if (page === 1) {
    if (averageScore) lines.push(`AniList score ${averageScore}%.`);
    if (votes) {
      const share = (from: number, to: number) => {
        const n = distribution.filter((d) => d.score >= from && d.score <= to).reduce((sum, d) => sum + d.amount, 0);
        return `${Math.round((n / votes) * 100)}%`;
      };
      lines.push(`Of ${votes} scores: ${share(90, 100)} gave 9-10, ${share(70, 89)} 7-8, ${share(50, 69)} 5-6, ${share(0, 49)} below 5.`);
    }
  }
  if (reviews.length) {
    lines.push("Reviews, most upvoted first (their one-line summaries):");
    for (const r of reviews) {
      lines.push(`- ${r.score ?? "?"}/100: ${(r.summary ?? "").replace(/\s+/g, " ").trim() || "no summary"} (${r.rating ?? 0} of ${r.ratingAmount ?? 0} found it helpful)${r.siteUrl ? ` ${r.siteUrl}` : ""}`);
    }
    lines.push(...morePages(hasNextPage, page));
  } else lines.push(page > 1 ? "No more reviews." : "No reviews yet.");
  return lines.join("\n");
}

/** How a name reads with word order, case, accents and AniList's long vowels (Saitou, Yuuki, Oochi) set aside. */
export function looseName(name: string): string {
  return normalize(name)
    .split(" ")
    .map((w) => w.replace(/ou|oo|oh(?![aeiouy])/g, "o").replace(/uu/g, "u"))
    .sort()
    .join(" ");
}

interface Named {
  id: number;
  name: { full: string | null; native?: string | null; alternative?: (string | null)[] | null };
}

function sameName(p: Named, name: string): boolean {
  const want = looseName(name);
  return [p.name.full, p.name.native, ...(p.name.alternative ?? [])].some((n) => n && looseName(n) === want);
}

const LINK = /^(?:https?:\/\/)?(?:www\.)?anilist\.co\/(staff|character|studio)\/(\d+)(?:[/?#]|$)/i;
const LINK_KIND: Record<string, NameLookup> = { staff: "person", character: "character", studio: "studio" };

/** The ID a name gives by itself: a number, digits, or an AniList link of the right kind. */
export function lookupId(find: NameLookup, name: string | number): number | undefined {
  if (typeof name === "number") return name;
  const link = LINK.exec(name.trim());
  if (!link) return /^\d+$/.test(name.trim()) ? Number(name) : undefined;
  const kind = LINK_KIND[link[1]!.toLowerCase()]!;
  if (kind !== find) throw new Error(`That's a ${kind}'s link: call again with find "${kind}".`);
  return Number(link[2]);
}

export interface NameLookupOptions {
  language: VoiceLanguage;
  sort: CreditSort;
  limit?: number;
  page: number;
}

type Detail = PersonDetail | CharacterDetail | StudioDetail;

/** A person, character or studio by name or ID: who they are, what of theirs is on the user's list, and the rest of it. */
export async function lookUpName(client: AniListClient, viewer: Viewer, find: NameLookup, input: string | number, options: NameLookupOptions): Promise<string> {
  // AniList's pages count credits, one per job on a title, so `limit` can only cut titles after reading a whole one.
  const page = { sort: CREDIT_SORTS[options.sort], perPage: LOOKUP_MAX, page: options.page, language: options.language };
  const id = lookupId(find, input);
  const read = (by: { search: string } | { id: number }): Promise<Detail[]> =>
    find === "person" ? client.people(by, page) : find === "character" ? client.characters(by, page) : client.studios(by, page);
  let found = await read(id === undefined ? { search: String(input) } : { id });
  let near: Named[] = [];
  if (!found.length && id === undefined && find !== "studio") {
    // AniList spells long vowels out ("Keiichirou Saitou") and finds nothing for "Keiichiro Saito",
    // but does by either name alone: look at those for the one that only differs in that.
    near = await client.namesLike(find, String(input));
    const same = near.find((n) => sameName(n, String(input)));
    if (same) found = await read({ id: same.id });
  }
  if (!found.length) {
    if (id !== undefined) return `AniList has no ${find} with ID ${id}.`;
    const close = near.slice(0, 5).map(named).join(", ");
    return `AniList has no ${find} named "${input}".${close ? ` Closest: ${close}.` : ""} Check the spelling, or pass the full name.`;
  }
  // AniList's best match, unless another carries exactly this name.
  const best = (id === undefined && found.find((f) => sameName(toNamed(f), String(input)))) || found[0]!;
  const others = found.filter((f) => f !== best).map((f) => named(toNamed(f)));
  const lines = "roles" in best ? personLines(best, viewer, options) : "isAnimationStudio" in best ? studioLines(best, viewer, options) : characterLines(best, viewer, options);
  if (others.length) lines.push(`Also matched "${input}": ${others.join(", ")}. For one of them, call again with its ID as a number.`);
  return lines.join("\n");
}

function toNamed(d: Detail): Named {
  return typeof d.name === "string" ? { id: d.id, name: { full: d.name } } : (d as Named);
}

/** One line per title: a person can have several roles in one, which AniList returns as separate edges. */
function titles(credits: Credit[], viewer: Viewer): { media: Media; as: string[] }[] {
  const byId = new Map<number, { media: Media; as: string[] }>();
  for (const c of credits) {
    if (!c.media || (c.media.isAdult && !viewer.displayAdultContent)) continue;
    const row = byId.get(c.media.id) ?? { media: c.media, as: [] };
    for (const role of c.as) if (role && !row.as.includes(role)) row.as.push(role);
    byId.set(c.media.id, row);
  }
  return [...byId.values()];
}

/** A page of the titles on the user's list, then a page of the rest. */
function creditLines(heading: string, credits: Credits, viewer: Viewer, options: NameLookupOptions): string[] {
  const line = ({ media, as }: { media: Media; as: string[] }) => {
    const score = media.averageScore ? `, AniList score ${media.averageScore}%` : "";
    const announced = media.status === "NOT_YET_RELEASED" ? ", announced" : "";
    return `- ${as.length ? `${as.join(", ")}: ` : ""}${describeEntry(media, media.mediaListEntry, viewer)}${score}${announced}`;
  };
  // Checked against the entry too, so a title is only ever called listed when it is.
  const mine = titles(credits.mine, viewer).filter((t) => t.media.mediaListEntry);
  const rest = titles(credits.all, viewer).filter((t) => !t.media.mediaListEntry);
  const lines: string[] = [];
  if (mine.length) {
    lines.push(`${heading}, on your list:`, ...mine.slice(0, MINE_SHOWN).map(line));
    if (mine.length > MINE_SHOWN) lines.push(`- and more on your list: ${mine.slice(MINE_SHOWN).map((t) => displayTitle(t.media.title, viewer.titleLanguage)).join("; ")}`);
  }
  const limit = options.limit ?? LOOKUP_LIMIT;
  if (rest.length) lines.push(`${heading}${lines.length ? ", the rest" : ""}, ${SORT_LABEL[options.sort]}:`, ...rest.slice(0, limit).map(line));
  const more = rest.length - limit;
  if (more > 0) lines.push(`${more} more here: pass limit ${Math.min(LOOKUP_MAX, rest.length)}${credits.hasNextPage ? `; then page ${options.page + 1}` : ""}.`);
  else lines.push(...morePages(credits.hasNextPage, options.page));
  return lines;
}

const BIO_LINK = String.raw`\[[^\]]*\]\([^)]*\)`;
// Lines of links ("[Twitter](...) | [Website](...)") say nothing about them once the links are gone.
const BIO_LINK_LINES = new RegExp(String.raw`^[ \t]*${BIO_LINK}([ \t]*[|·,/][ \t]*${BIO_LINK})*[ \t]*$`, "gm");

function bio(raw: string | null | undefined): string[] {
  const text = plainSynopsis(raw?.replace(BIO_LINK_LINES, ""), BIO_LENGTH);
  return text ? [`About: ${text}`] : [];
}

function heading(d: Detail, facts: (string | false | null | undefined)[]): string {
  const { id, name } = toNamed(d);
  const native = name.native && name.native !== name.full ? ` (${name.native})` : "";
  const rest = [...facts, d.favourites ? `a favorite of ${d.favourites} users` : "", d.siteUrl].filter(Boolean).join(", ");
  return `${name.full ?? name.native ?? "Unnamed"}${name.full ? native : ""} [${id}]${rest ? `: ${rest}` : ""}`;
}

function personLines(p: PersonDetail, viewer: Viewer, options: NameLookupOptions): string[] {
  const lines = [heading(p, [p.primaryOccupations?.join(", ").toLowerCase()]), ...bio(p.description)];
  const roles = creditLines("Voice roles", p.roles, viewer, options);
  const work = creditLines("Worked on", p.work, viewer, options);
  // What they're known for first: a director who voiced one part is still a director.
  const actor = p.roles.all.length + p.roles.mine.length >= p.work.all.length + p.work.mine.length;
  lines.push(...(actor ? [...roles, ...work] : [...work, ...roles]));
  if (!roles.length && !work.length) lines.push(options.page > 1 ? "No more titles." : "No titles listed.");
  return lines;
}

function characterLines(c: CharacterDetail, viewer: Viewer, options: NameLookupOptions): string[] {
  const lines = [heading(c, []), ...bio(c.description)];
  const voices = [...new Map(c.voiceActors.map((v) => [v.id, v])).values()];
  if (voices.length) lines.push(`${capitalize(options.language)} voice: ${voices.map(named).join(", ")}`);
  const seen = creditLines("Appears in", c.appearances, viewer, options);
  lines.push(...(seen.length ? seen : [options.page > 1 ? "No more titles." : "No titles listed."]));
  return lines;
}

function studioLines(s: StudioDetail, viewer: Viewer, options: NameLookupOptions): string[] {
  const lines = [heading(s, [s.isAnimationStudio ? "animation studio" : "producer"])];
  const made = creditLines(s.isAnimationStudio ? "Animated" : "Produced", s.titles, viewer, options);
  lines.push(...(made.length ? made : [options.page > 1 ? "No more titles." : "No titles listed."]));
  return lines;
}
