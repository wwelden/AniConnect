import { report, compare, franchise, reading } from "./insights";
import { picks, tasteReport } from "./taste";
import { CREDIT_SORTS, LOOKUP_LIMIT, LOOKUP_MAX, LOOKUPS, lookupId, lookUpName, lookUpShow, type CreditSort } from "./lookup";
import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ElicitRequestFormParams, ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import pkg from "../package.json" with { type: "json" };
import {
  maybePrivate,
  AIRING_PAGES,
  AniListClient,
  CALL_WAIT_MS,
  FAVORITES_PAGE,
  LIST_STATUSES,
  RateLimitError,
  SEASONS,
  searchBatch,
  typeOf,
  VOICE_LANGUAGES,
  type Airing,
  type BrowseFilters,
  type CreditPage,
  type FuzzyDate,
  type GetMediaOptions,
  type MediaOptions,
  type ListEntry,
  type ListStatus,
  type Media,
  type MediaTitle,
  type MediaType,
  type NameOrId,
  type Recommendation,
  type TitleLanguage,
  type Viewer,
  withWaitDeadline,
} from "./anilist";
import {
  after,
  checkDateOrder,
  NO_DATE,
  parseFuzzyDate,
  showDate,
  describeEntry,
  describePlanDates,
  displayTitle,
  formatScore,
  matchesTitle,
  normalize,
  planProgress,
  planStatus,
  planUpdate,
  planVolumes,
  statusLabel,
  todayFuzzy,
  total,
  toRawScore,
  unit,
  type EntryPlan,
} from "./logic";
import {
  airingRange,
  checkTags,
  formatAiring,
  leftOut,
  pickRecommendations,
  splitGenres,
  yearRange,
  zoneLabel,
  type AiringWhen,
} from "./browse";
import {
  candidateLabel,
  describeCandidates,
  type ListedShow,
  listedSeasons,
  wholeShow,
  MANGA_WORDS,
  matchScore,
  memo,
  parseQuery,
  resolveAnime,
  titledWithNumber,
  type AnimeSource,
  type Intent,
  type ParsedQuery,
  type Resolution,
} from "./resolve";
import { formatFinished, formatHistory, isPlanAdd, parsePeriod } from "./history";
import { tokenWatch } from "./token";
import type { Metrics } from "./metrics";
import { Journal, snapshot, undoGroups, type EntryChange } from "./undo";
import {
  airedEpisodes,
  buildReport,
  caughtUpProgress,
  checkTimeZone,
  formatReport,
  formatShow,
  moviesBesideSeries,
  nextSeasons,
  upcoming,
  watchTime,
} from "./whatsnext";

const anime = z
  .union([z.string().min(1), z.number().int().positive()])
  .describe(
    'The show (or manga): any title, abbreviation or season ("jjk", "spy x family season 2", "the new Frieren season"), or an AniList ID as a number or its anilist.co link.',
  );

/** On the tools that take a show: which of the user's two AniList lists it's on. */
const mediaType = z
  .enum(["anime", "manga"])
  .optional()
  .describe(
    '"manga" when the user means the manga or light novel (they talk about chapters, volumes or reading it); "anime" when they clearly mean the anime. Default anime.',
  );
type TypeArg = z.infer<typeof mediaType>;

const status = z
  .enum(LIST_STATUSES)
  .describe(
    "CURRENT = watching (reading, for a manga), PLANNING = plan to watch, COMPLETED, DROPPED, PAUSED, REPEATING = rewatching (rereading)",
  );

const isPrivate = z.boolean().describe("true hides the entry from everyone else on AniList; false shows it again");

/** On the tools that can fill in today's date as a start or finish date (#38). */
const userTimeZone = z
  .string()
  .optional()
  .describe('IANA time zone for today\'s date ("America/New_York"). Defaults to the user\'s AniList one.');

/**
 * A tool's arguments, refusing any it doesn't have and naming the ones it does: a misremembered
 * filter ("genre") that was dropped quietly would come back as an answer to another question.
 */
function strict<S extends z.ZodRawShape>(shape: S) {
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? `Unknown argument${issue.keys.length === 1 ? "" : "s"} ${issue.keys.map((k) => `\`${k}\``).join(", ")}. The arguments are: ${Object.keys(shape).join(", ")}.`
        : undefined,
  });
}

/** Tools that take the show by name and change the list. */
export const WRITE_TOOLS = [
  "add_to_list",
  "set_status",
  "rate_anime",
  "set_favorite",
  "mark_episodes_watched",
  "set_progress",
  "remove_from_list",
  "update_shows",
] as const;

/**
 * Guidance several tools share, sent once as the server's instructions instead of being
 * repeated in each tool description (requirement R2.10). It keeps requests to one call (R2.2).
 */
export const INSTRUCTIONS = `AniConnect manages the user's AniList anime list.

The tools that change the list (${WRITE_TOOLS.join(", ")}) take the show as the user named it ("jjk", "spy x family season 2") and pick the right entry and season from the user's list themselves, so don't search first. If a name is ambiguous, nothing changes and the candidates come back: ask the user which one they mean, then call again with its ID.

For several shows in one request, or several changes to one show ("finished Frieren, 9/10"), make one update_shows call instead of one call per change.

The user's AniList favorites (the shows on their profile, kept apart from the list) change with set_favorite, alongside any other change in the same request ("finished Frieren, 10/10, it's a new favorite" is update_shows and set_favorite), and are read with search_my_list and favorites: true.

Casts, voice actors, staff, studios and reviews are in look_up. The user's own custom lists, whether an entry is private, and how many times it was rewatched change with update_shows, and search_my_list filters by them.

To take back a change (the user says "undo that" or that you got it wrong), call undo rather than writing the old values back: it restores the entry exactly, dates and all.

To add many shows (an import from a spreadsheet or another site), use update_shows with addOnly, so shows already on the list are never changed, and call it with dryRun first to check what each name matches. In a call about several shows, names that need a choice come back with their candidates while the rest are saved: ask the user about them together.

The same tools manage the user's AniList manga list. When the user is talking about a manga or light novel (they say manga, chapter, volume, or that they read it), pass type "manga", and chapters and volumes rather than episodes ("I read chapter 74 of Chainsaw Man" is set_progress with chapters 74). Without a type a name means the anime, except that a name only on the user's manga list comes back with both to choose from. Use type "manga" for manga catalog search, reading history, recommendations and reading order too.`;

/** The short form of INSTRUCTIONS on each write tool, for clients that don't show instructions (R2.2). */
const BY_NAME = " Takes the show's name; don't search first.";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function text(body: string): ToolResult {
  return { content: [{ type: "text", text: body }] };
}

/** An entry line, then any sentences about the change (" Start date set to ..."), with a full stop between. */
function entryThen(entry: string, after: string): string {
  return after ? `${entry}.${after}` : entry;
}

/**
 * The tool call being handled, so a form it shows the user goes out with it (see `ask`).
 * Tracked across awaits, since the form is asked for deep inside the call.
 */
const currentCall = new AsyncLocalStorage<string | number | undefined>();

/**
 * Makes the wrapper for every tool handler: it turns thrown errors into tool errors the model
 * can read and recover from, fails before any request once the token has expired, and adds a
 * one-line warning when it expires soon.
 */
function safeFor(client: AniListClient, now: () => number, user: UserState, metrics?: Metrics) {
  let watch = user.watches.get(client);
  if (!watch) user.watches.set(client, (watch = tokenWatch(client.tokenExpiresAt, client.renew ?? undefined)));
  return <A>(name: string, fn: (args: A) => Promise<ToolResult>) =>
    async (args: A, extra?: { requestId?: string | number }): Promise<ToolResult> =>
      currentCall.run(extra?.requestId, async () => {
        const run = async (): Promise<ToolResult> => {
          const token = watch(now());
          if (token && "expired" in token) return { content: [{ type: "text", text: token.expired }], isError: true };
          let result: ToolResult;
          const persist = user.journal.persistent && (name === "undo" || WRITE_TOOLS.some(tool => tool === name));
          try {
            if (persist) await user.journal.ready();
            // However many requests the call makes, its waits for the rate limit end in time.
            result = await withWaitDeadline(now() + CALL_WAIT_MS, () => fn(args));
          } catch (err) {
            result = { content: [{ type: "text", text: (err as Error).message }], isError: true };
          }
          if (persist) {
            try {
              await user.journal.flush();
            } catch {
              result.content.push({ type: "text", text: "Undo history could not be saved to disk. Check the list before retrying any change." });
            }
          }
          if (token) result.content.push({ type: "text", text: token.warning });
          return result;
        };
        return metrics ? metrics.measure(name, run) : run();
      });
}

/**
 * Adult titles stay out of AniList-wide search unless the user's AniList settings allow them:
 * the `isAdult` argument for searchAnime and searchMany (false hides them, undefined returns everything).
 */
function adultFilter(viewer: Viewer): false | undefined {
  return viewer.displayAdultContent ? undefined : false;
}

/**
 * Title searches asked for together go to AniList together: update_shows resolves all its
 * shows at once, and one round trip per `size` searches is quicker than one each (AniList's
 * rate limit counts every search either way).
 * Searches are collected until the work in progress settles (a timer turn), then sent, each
 * request at once and on its own, so one that fails fails only its own searches.
 */
function batched<Q, R>(size: number, run: (queries: Q[]) => Promise<R[]>): (query: Q) => Promise<R> {
  let waiting: { query: Q; resolve: (result: R) => void; reject: (err: unknown) => void }[] = [];
  return (query) =>
    new Promise((resolve, reject) => {
      if (waiting.length === 0) {
        setImmediate(() => {
          const all = waiting;
          waiting = [];
          for (let i = 0; i < all.length; i += size) {
            const batch = all.slice(i, i + size);
            run(batch.map((w) => w.query)).then(
              (results) => batch.forEach((w, j) => w.resolve(results[j]!)),
              (err) => batch.forEach((w) => w.reject(err)),
            );
          }
        });
      }
      waiting.push({ query, resolve, reject });
    });
}

/** The user's anime (or with `type`, manga) list and AniList's search of them, for the resolver. */
export function clientSource(
  client: AniListClient,
  options: MediaOptions = {},
  type: MediaType = "ANIME",
  batch = false,
): AnimeSource {
  const search = batch
    ? batched(searchBatch(options), async (queries: string[]) =>
        client.searchMany(queries, 15, options, adultFilter(await client.getViewer()), type),
      )
    : async (query: string) =>
        client.searchAnime(query, 15, options, adultFilter(await client.getViewer()), type);
  return {
    // Shows already on the list come from here, so they resolve whatever the 18+ setting.
    listMedia: async () =>
      (await client.getMyList(undefined, type)).map(({ media, ...entry }) => ({ ...media, mediaListEntry: entry })),
    search,
    getRelated: (ids) => client.getRelated(ids, options),
    searchHidden: async (query) =>
      adultFilter(await client.getViewer()) === false ? client.searchAnime(query, 15, {}, true, type) : [],
  };
}

/**
 * The type a tool call names: its `type`, MANGA when it counts chapters or volumes, ANIME when it
 * counts episodes. Undefined: not said (anime, with a look at the manga list; see `MANGA_CHECK`).
 */
function namedType(type: TypeArg, units: { episodes?: unknown; chapters?: unknown; volumes?: unknown } = {}): MediaType | undefined {
  const byManga = units.chapters !== undefined || units.volumes !== undefined;
  if (byManga && units.episodes !== undefined) {
    throw new Error("Give episodes (for an anime) or chapters and volumes (for a manga), not both.");
  }
  if (byManga && type === "anime") throw new Error("An anime has episodes, not chapters or volumes: pass episodes, or type \"manga\" for the manga.");
  if (units.episodes !== undefined && type === "manga") throw new Error("A manga counts chapters: pass chapters (and volumes) instead of episodes.");
  if (byManga || type === "manga") return "MANGA";
  return type === "anime" || units.episodes !== undefined ? "ANIME" : undefined;
}

/** "an anime" or "a manga". */
function kindName(type: MediaType): string {
  return type === "MANGA" ? "a manga" : "an anime";
}

/** Refuses a show of the other type than the call named (an anime's ID with chapters, say). */
function checkType(media: Media, type: MediaType | undefined, language: TitleLanguage): void {
  if (!type || typeOf(media) === type) return;
  throw new Error(
    `${displayTitle(media.title, language)} [${media.id}] is ${kindName(typeOf(media))}, not ${kindName(type)}. Pass its name with type "${type.toLowerCase()}" for the ${type.toLowerCase()}, or the ${typeOf(media).toLowerCase()}'s units (${typeOf(media) === "MANGA" ? "chapters" : "episodes"}).`,
  );
}

/** Next step when only adult titles matched and the user's settings hide them. */
const ADULT_HIDDEN =
  "turn on 18+ content in the user's AniList settings, or use the show's AniList ID (the number in its anilist.co URL).";

/**
 * Shows the user a form through their MCP client (elicitation, R2.7). null when the client
 * can't show one or the request failed, so the caller falls back to asking through the assistant.
 */
type Ask = (params: ElicitRequestFormParams) => Promise<ElicitResult | null>;

/**
 * Asks the user to pick one of several equally likely shows. undefined when they couldn't be
 * asked: no form, or one closed without an answer ("cancel"), which is also what clients that
 * can't show forms right now (Claude Code's non-interactive mode) send back.
 */
async function pick(
  ask: Ask,
  why: string,
  candidates: Media[],
  language: TitleLanguage,
): Promise<{ media: Media } | { declined: true } | undefined> {
  const answer = await ask({
    message: `${why} Which one do you mean?`,
    requestedSchema: {
      type: "object",
      properties: {
        anime: {
          type: "string",
          title: "Show",
          oneOf: candidates.map((m) => ({ const: String(m.id), title: candidateLabel(m, language) })),
        },
      },
      required: ["anime"],
    },
  });
  if (!answer || answer.action === "cancel") return undefined;
  if (answer.action === "decline") return { declined: true };
  const media = candidates.find((m) => String(m.id) === answer.content?.anime);
  return media ? { media } : undefined;
}

/**
 * The show a tool call is about. `fresh` when it was just read from AniList by ID rather than
 * taken from the (possibly cached) list; `loose` when its title matched the name only allowing
 * for a typo, so it may not be the show the user meant.
 */
/** `byId`: found by its AniList ID (a number, a link or a digit string), not by name. */
/** `seasons`: the whole show, when the call takes one and the name didn't say which season (see `TargetOptions.seasons`). */
type Found = { media: Media; note: string; fresh?: boolean; loose?: boolean; byId?: boolean; seasons?: Media[] };

/**
 * Whether a show's titles match a name only allowing for a typo, by every reading of the name.
 * 0 (no match) isn't a typo: a later season reached through its sequel chain can have a title of its own.
 */
function typoOnly(media: Media, input: string): boolean {
  let best = 0;
  for (let q: ParsedQuery | undefined = parseQuery(input); q; q = q.literal) best = Math.max(best, matchScore(media, q));
  return best === 1;
}

/** A link names the show by its ID: https://anilist.co/anime/154587/Sousou-no-Frieren (or /manga/). */
const ANILIST_LINK = /^(?:https?:\/\/)?(?:www\.)?anilist\.co\/(anime|manga)\/(\d+)(?:[/?#]|$)/i;

/** Extracts a direct AniList ID from a number or anilist.co link, checking link type against `type`. */
function directMediaId(
  input: string | number,
  type: MediaType | undefined,
  prefix = "",
): { id: number; expected?: MediaType } | undefined {
  if (typeof input === "number") return { id: input, expected: type };
  const link = ANILIST_LINK.exec(input.trim());
  if (!link) return undefined;
  const linked: MediaType = link[1]!.toLowerCase() === "manga" ? "MANGA" : "ANIME";
  if (type && type !== linked) throw new Error(`${prefix}That's ${kindName(linked)} link, and the call asked for ${kindName(type)}.`);
  return { id: Number(link[2]), expected: linked };
}

/** Derives a mediaId -> ListStatus map from shows and their relation nodes (when full listMedia wasn't loaded). */
function listStatusFrom(shows: Pick<Media, "id" | "mediaListEntry" | "relations">[]): Map<number, ListStatus> {
  const statuses = new Map<number, ListStatus>();
  for (const m of shows) {
    if (m.mediaListEntry) statuses.set(m.id, m.mediaListEntry.status);
    for (const e of m.relations?.edges ?? []) {
      if (e.node.mediaListEntry) statuses.set(e.node.id, e.node.mediaListEntry.status);
    }
  }
  return statuses;
}

interface TargetOptions {
  metrics?: Metrics;
  /** Where names are looked up; by default the list and search of `type`. */
  source?: AnimeSource;
  /** Extra fields to request when fetching directly via `getMedia` (by ID, link, or dialog pick). */
  mediaOptions?: GetMediaOptions;
  /** Whether the call changes the list, so errors say nothing was changed. */
  changes?: boolean;
  /** A question about a show, which a manga on the user's list can answer when no anime matches. */
  reads?: boolean;
  /** Tried when `intent` finds nothing, e.g. "remove" (the list alone) then all of AniList. */
  fallback?: Intent;
  /** The call can take every season on the user's list at once, so seasons of one show that tie needn't be asked about. */
  seasons?: boolean;
  /** Asks the user directly to pick between ambiguous shows, when the client can. */
  ask?: Ask;
  /** The type the call named (see namedType). Unset means anime, with a look at the manga list (see `MANGA_CHECK`). */
  type?: MediaType;
}

/**
 * Intents that, given a name with no type, also look at the user's manga list when the anime it
 * matched isn't on their list: an update to something they only read shouldn't add the anime.
 */
const MANGA_CHECK = new Set<Intent>(["progress", "status", "rate", "remove"]);

/** The manga on the user's manga list a name can mean, if any. */
async function onMangaList(
  client: AniListClient,
  query: string,
  language: TitleLanguage,
  source: AnimeSource = clientSource(client, {}, "MANGA"),
): Promise<Media[]> {
  const r = await resolveAnime(query, "remove", source, language);
  return r.kind === "match" ? [r.media] : r.kind === "ambiguous" ? r.candidates : [];
}

/** Progress past a show's last episode (a manga's last chapter), refused for `media`. */
class PastLast extends Error {
  constructor(
    message: string,
    readonly media: Media,
  ) {
    super(message);
  }
}

/** The PastLast an error is or wraps, if any. */
function pastLast(err: unknown): PastLast | undefined {
  if (err instanceof PastLast) return err;
  return err instanceof Error && err.cause instanceof PastLast ? err.cause : undefined;
}

/**
 * For a name with no type, refused for going past an anime's last episode: the manga of that name
 * on the user's manga list, which the user may have meant ("" when none is, or the lookup fails,
 * since the refusal stands either way).
 */
async function mangaHint(
  client: AniListClient,
  query: string,
  err: PastLast,
  language: TitleLanguage,
  /** The call gave `episodes`, which a manga call refuses: the retry needs them as chapters. */
  episodes: boolean,
  source?: AnimeSource,
) {
  if (typeOf(err.media) !== "ANIME") return "";
  const manga = (await onMangaList(client, query, language, source).catch(() => [])).filter((m) => m.mediaListEntry);
  if (!manga.length) return "";
  const shown = manga
    .map((m) => `${displayTitle(m.title, language)} [${m.id}] (${statusLabel(m.mediaListEntry!.status, m)}, ${unit(m, 1)} ${m.mediaListEntry!.progress ?? 0})`)
    .join("; ");
  const units = episodes ? " and the count as chapters rather than episodes" : "";
  return ` "${query}" is also on your manga list: ${shown}. If the user meant the manga, call again with type "manga"${units}.`;
}

/**
 * The type a name says by itself, with no type in the call: "chainsaw man manga", "the mushoku
 * tensei light novel", "berserk volume 5" mean the manga. Not a link, which says it by its path.
 */
export function typeInName(input: string | number): MediaType | undefined {
  if (typeof input !== "string" || ANILIST_LINK.test(input.trim())) return undefined;
  return MANGA_WORDS.test(normalize(input)) ? "MANGA" : undefined;
}

/** Finds the show a tool call is about, or throws a message that tells the assistant what to do. */
async function target(client: AniListClient, input: string | number, intent: Intent, options: TargetOptions = {}): Promise<Found> {
  const { changes = true, fallback, ask } = options;
  const type = options.type ?? typeInName(input);
  const source = options.source ?? clientSource(client, {}, type);
  const prefix = changes ? "Nothing was changed. " : "";
  const resolve = async (query: string, src: AnimeSource, language: TitleLanguage) => {
    const r = await resolveAnime(query, intent, src, language);
    return r.kind === "none" && fallback ? resolveAnime(query, fallback, src, language) : r;
  };
  /** A show by its ID, which says by itself whether it's an anime or a manga. */
  const byId = async (id: number, expected = type): Promise<Found> => {
    const [media, viewer] = await Promise.all([
      client.getMedia(id, options.mediaOptions),
      expected ? client.getViewer() : undefined,
    ]);
    if (expected) {
      try {
        checkType(media, expected, viewer!.titleLanguage);
      } catch (err) {
        throw new Error(`${prefix}${(err as Error).message}`);
      }
    }
    return { media, note: "", fresh: true, byId: true };
  };
  if (typeof input === "number") return byId(input);
  const direct = directMediaId(input, type, prefix);
  if (direct) return byId(direct.id, direct.expected);
  const { titleLanguage } = await client.getViewer();
  const digits = /^\d+$/.test(input.trim()) ? input.trim() : undefined;
  let r: Resolution;
  if (digits) {
    // All digits: a show titled with that number ("86", "86 Part 2") wins; otherwise it's an
    // AniList ID passed as a string. The resolver only sees titled shows, so one that merely
    // contains the number ("Mob Psycho 100" for "100") can't stand in for a search.
    const titled = (shows: Media[]) => shows.filter((m) => titledWithNumber(m, digits));
    const titledSource: AnimeSource = {
      ...source,
      listMedia: async () => titled(await source.listMedia()),
      search: async (query) => titled(await source.search(query)),
    };
    r = await resolve(input, titledSource, titleLanguage);
    if (r.kind === "none") return byId(Number(digits));
    if (r.kind === "match") {
      return {
        media: r.media,
        note: `Matched "${input}" to ${displayTitle(r.media.title, titleLanguage)} by title: ${r.why}. To mean AniList ID ${digits}, pass it as a number.\n`,
      };
    }
    // Ambiguous: falls through to ask, listing only the titled shows.
  } else {
    r = await resolve(input, source, titleLanguage);
    // No type named, and the anime matched isn't on the user's list (or none matched): the user may
    // mean a manga they're reading. One request, for the manga list, and only then.
    const anime = r.kind === "match" ? [r.media] : r.kind === "ambiguous" ? r.candidates : [];
    if (!type && (MANGA_CHECK.has(intent) || (options.reads && r.kind === "none")) && anime.every((m) => !m.mediaListEntry)) {
      const manga = await onMangaList(client, input, titleLanguage);
      if (manga.length && anime.length) {
        r = {
          kind: "ambiguous",
          candidates: [...anime, ...manga],
          why: `"${input}" is on your manga list, and the anime it matches isn't on your anime list.`,
        };
      } else if (manga.length === 1) {
        // Removing looks at the list alone, so an anime off the list may share the name.
        const missed = intent === "remove" ? "no anime on your list matches" : "no anime matched";
        return {
          media: manga[0]!,
          note: `Matched "${input}" to ${displayTitle(manga[0]!.title, titleLanguage)}, a manga on your list: ${missed}.\n`,
        };
      } else if (manga.length) {
        r = { kind: "ambiguous", candidates: manga, why: `"${input}" matches several manga on your list and no anime.` };
      }
    }
  }
  const whole = ({ entries: seasons, partial }: ListedShow): Found => {
    const titles = seasons.map((m) => displayTitle(m.title, titleLanguage)).join("; ");
    const which = partial ? `${seasons.length} entries of it on your list (it's a long one, so there may be more)` : `the ${seasons.length} entries of it on your list`;
    return { media: seasons.at(-1)!, seasons, note: `Matched "${input}" to ${which}: ${titles}.\n` };
  };
  if (r.kind === "match") {
    const seasons = options.seasons && r.plain ? await wholeShow(r.media, r.plain, source) : undefined;
    if (seasons) return whole(seasons);
    return {
      media: r.media,
      note: `Matched "${input}" to ${displayTitle(r.media.title, titleLanguage)}: ${r.why}.\n`,
      loose: typoOnly(r.media, input),
    };
  }
  if (r.kind === "ambiguous") {
    const seasons = options.seasons && r.tied && r.plain ? await listedSeasons(r.tied, r.plain, source) : undefined;
    if (seasons) return whole(seasons);
    options.metrics?.ambiguity();
    const picked = ask && (await pick(ask, r.why, r.candidates, titleLanguage));
    if (picked && "media" in picked) {
      // The dialog can stay open for minutes, and the list may be refetched meanwhile, so the
      // cache's age says nothing about this show: a write reads it again.
      const media = changes ? await client.getMedia(picked.media.id, options.mediaOptions) : picked.media;
      return { media, note: `The user picked ${displayTitle(media.title, titleLanguage)} from the matches for "${input}".\n`, fresh: changes };
    }
    if (picked) {
      throw new Error(`${prefix}${r.why} The user was shown the matches and didn't pick one, so don't ask them again unless they bring it up.`);
    }
    throw new Error(
      `${prefix}${r.why} Ask the user which one they mean, then call again with its ID as a number:\n${describeCandidates(r.candidates, titleLanguage)}`,
    );
  }
  // The user may turn the setting on after reading this, so read it again next time.
  if (r.hidden) client.forgetViewer();
  const next = r.hidden
    ? `To use one, ${ADULT_HIDDEN}`
    : "Pass just the show's name, or try search_anime with a different spelling.";
  throw new Error(`${prefix}${r.why} ${next}`);
}

/** AniList's genres (GenreCollection), less the adult-only one. */
const GENRES = [
  "Action", "Adventure", "Comedy", "Drama", "Ecchi", "Fantasy", "Horror", "Mahou Shoujo", "Mecha", "Music",
  "Mystery", "Psychological", "Romance", "Sci-Fi", "Slice of Life", "Sports", "Supernatural", "Thriller",
] as const;
const FORMATS = ["TV", "TV_SHORT", "MOVIE", "SPECIAL", "OVA", "ONA", "MUSIC"] as const;
/** A manga list's formats: MANGA takes in manhwa and manhua, NOVEL is a light novel. */
const MANGA_FORMATS = ["MANGA", "NOVEL", "ONE_SHOT"] as const;
const AIRING_STATUSES = ["RELEASING", "NOT_YET_RELEASED", "FINISHED", "HIATUS", "CANCELLED"] as const;
const AIRING_LABEL: Record<(typeof AIRING_STATUSES)[number], string> = {
  RELEASING: "airing now",
  NOT_YET_RELEASED: "not yet aired",
  FINISHED: "finished airing",
  HIATUS: "on hiatus",
  CANCELLED: "cancelled",
};
/** Most results search_anime lists at once (per day with `airing`). */
const MAX_RESULTS = 25;
/**
 * Episodes the airing calendar lists by default: 15 for one day, 8 a day for longer ranges. A
 * week held 129 (not adult) on 2026-11-22: about 13,000 characters in full, 9,500 at 15 a day.
 */
const AIRING_ONE_DAY = 15;
const AIRING_PER_DAY = 8;
/** How relevant (0-100) a tag must be to a show to count: Isekai is 50 on the FMA movie, 91 on Mushoku Tensei III. */
const MIN_TAG_RANK = 60;
const SORTS: Record<"relevance" | "popularity" | "score" | "newest" | "trending", { sort: BrowseFilters["sort"]; label: string }> = {
  relevance: { sort: "SEARCH_MATCH", label: "best match first" },
  popularity: { sort: "POPULARITY_DESC", label: "most popular first" },
  score: { sort: "SCORE_DESC", label: "highest rated first" },
  newest: { sort: "START_DATE_DESC", label: "newest first" },
  trending: { sort: "TRENDING_DESC", label: "trending on AniList now first" },
};

function capitalize(word: string): string {
  return word.charAt(0) + word.slice(1).toLowerCase();
}

/** Notes when a search result is the next part of a show the user has completed. */
function continues(media: Media, language: TitleLanguage): string {
  if (media.mediaListEntry && media.mediaListEntry.status !== "PLANNING") return "";
  const done = media.relations?.edges.find(
    (e) =>
      e.relationType === "PREQUEL" &&
      e.node.type === typeOf(media) &&
      (e.node.mediaListEntry?.status === "COMPLETED" || e.node.mediaListEntry?.status === "REPEATING"),
  );
  return done?.node.title ? `. Continues ${displayTitle(done.node.title, language)}, which you completed` : "";
}

/**
 * Most updates update_shows saves in one call: AniList allows 30 requests a minute, and each
 * name searched and each show saved is one. A dry run saves nothing, so it checks more names at
 * once; the ones past the limit come back to try again.
 */
const UPDATE_LIMIT = 10;
const DRY_RUN_LIMIT = 50;

/** Longest private note AniConnect writes; AniList's own limit is far higher. */
const NOTE_LIMIT = 2000;

/** A note for results, on one line and cut short if long. */
function quoteNote(note: string): string {
  const line = note.replace(/\s*\n\s*/g, " / ");
  return `"${line.length > 300 ? `${line.slice(0, 300)}…` : line}"`;
}

/** The user's custom lists an entry is on. */
function customListsOf(entry: Pick<ListEntry, "customLists"> | null | undefined): string[] {
  return (entry?.customLists ?? []).filter((l) => l.enabled).map((l) => l.name);
}

/** One of the user's custom lists by name, in AniList's spelling, or an error naming the ones they have. */
function customListName(viewer: Viewer, type: MediaType, name: string): string {
  const lists = viewer.customLists[type];
  const loose = normalize(name);
  const kind = type.toLowerCase();
  for (const same of [(l: string) => l === name, (l: string) => l.toLowerCase() === name.toLowerCase(), (l: string) => loose !== "" && normalize(l) === loose]) {
    const found = lists.filter(same);
    if (found.length === 1) return found[0]!;
    if (found.length) throw new Error(`"${name}" could be any of the user's custom ${kind} lists ${found.join(", ")}: pass the name exactly as it's written there.`);
  }
  throw new UnknownCustomList(
    lists.length
      ? `No custom ${kind} list "${name}" on AniList. The user's are: ${lists.join(", ")}.`
      : `The user has no custom ${kind} lists on AniList. They're made in AniList's settings (Lists), which AniConnect can't do.`,
  );
}

/** Said when AniList saves an entry without the change of who can see it. */
function privacyKept(saved: { private?: boolean | null }): string {
  if (saved.private == null) return "AniList didn't say who can see it now: check it on anilist.co";
  return saved.private ? "AniList didn't make it visible: it's still private" : "AniList didn't make it private: other people can still see it";
}

/** A custom list the user doesn't have, as far as the settings read say. */
class UnknownCustomList extends Error {}

/** One show's change, for the undo journal. */
function change(media: Pick<Media, "id" | "title">, before: Partial<ListEntry> | null, after: Partial<ListEntry> | null): EntryChange {
  return { mediaId: media.id, title: media.title, before: snapshot(before), after: snapshot(after) };
}

/** Activity feed pages (50 updates each) watch_history reads: "last month" for someone logging every episode. */
const HISTORY_PAGES = 3;
/**
 * The most pages it reads when plan-to-watch adds (a list import) fill the feed: each 50 adds
 * read buy one more page, so an import doesn't push the watching out. At most 3 more requests.
 */
const HISTORY_MAX_PAGES = 6;

function dateNum(d: { year: number | null; month: number | null; day: number | null } | null | undefined): number {
  return d?.year ? d.year * 10000 + (d.month ?? 0) * 100 + (d.day ?? 0) : 0;
}

export interface ServerOptions {
  /** Current time in ms; injectable so tests and evals get stable air times. */
  now?: () => number;
  /** State to share between servers for the same user (the hosted server's sessions). */
  user?: UserState;
  /** Set by the hosted server, whose clock's time zone says nothing about the user's (#38). */
  hosted?: boolean;
  metrics?: Metrics;
}

/**
 * What all of one user's servers share: the undo history, the per-show write turns, the undo
 * queue, and when the token warning was last shown. The stdio server has one user; the hosted
 * server makes one per signed-in user, shared by their conversations.
 */
export class UserState {
  constructor(readonly journal = new Journal()) {}
  /** Each show's latest write, which the next one waits for. */
  readonly turns = new Map<number, Promise<unknown>>();
  /** Counts saves; a write notes it when it reads the entry. */
  saves = 0;
  /** The count when each show was last saved. */
  readonly lastSave = new Map<number, number>();
  undoing: Promise<unknown> = Promise.resolve();
  /**
   * Removals shown but not yet confirmed, by show: the entry as it was shown, and until when a
   * call with `confirmed: true` may remove it. Here rather than per conversation, so a hosted
   * client that reconnects in between can still confirm.
   */
  readonly pendingRemovals = new Map<number, { entry: string; expires: number }>();
  /** Expiry warnings, one per client: on the hosted server, each sign-in's token expires on its own. */
  readonly watches = new WeakMap<AniListClient, ReturnType<typeof tokenWatch>>();
}

/** After dates filled in as today on the hosted server when the user's time zone is unknown (#38). */
const UTC_NOTE =
  " Today's date was taken in UTC, as the user's time zone is unknown: if theirs differs, fix the dates with update_shows and pass timeZone.";

/** After times and days read in UTC on the hosted server when the user's time zone is unknown. */
const UTC_READ_NOTE =
  "Times and days are in UTC, as the user's time zone is unknown (none is set on AniList): to see them in theirs, call again with timeZone.";

/** How many recently finished shows to check for sequels (one AniList request). */
const SEQUEL_CHECK_LIMIT = 50;

/** Most pages of favorites search_my_list reads (FAVORITES_PAGE each, a request each). */
const FAVORITE_PAGES = 8;

/** How long the user has to answer a form before the tool goes on without them. */
const ASK_TIMEOUT_MS = 10 * 60_000;

const REMOVE_DESCRIPTION =
  "Delete an anime (or manga) from the user's list, including its progress, score, dates and notes.";

/** How long after a removal is shown it can be confirmed with `confirmed: true`. */
const CONFIRM_REMOVAL_MS = 10 * 60_000;

/**
 * Static Zod input schemas hoisted to module scope so hosted session creation (`createServer()`)
 * reuses the compiled schema trees instead of rebuilding all 14 on every MCP `initialize`.
 */
const dateArg = z
  .string()
  .regex(/^(\d{4}(-\d{1,2}(-\d{1,2})?)?|clear)$/, 'YYYY-MM-DD, YYYY-MM, YYYY or "clear"')
  .describe('YYYY-MM-DD, or YYYY-MM or YYYY when the user only gives the month or year; "clear" removes it');

const updateItemSchema = strict({
  anime,
  type: mediaType,
  status: status.optional(),
  episodes: z
    .union([z.number().int().min(0), z.literal("latest")])
    .optional()
    .describe('Total episodes watched so far ("on episode 7" -> 7), or "latest" when the user is caught up'),
  chapters: z
    .union([z.number().int().min(0), z.literal("latest")])
    .optional()
    .describe('For a manga: total chapters read so far ("read chapter 74" -> 74), or "latest" for every chapter of a finished manga'),
  volumes: z.number().int().min(0).optional().describe("For a manga: total volumes read so far"),
  watched: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Episodes watched (chapters read, for a manga) since the last update, counted up from current progress ("two more" -> 2)'),
  score: z.number().min(0).max(10).optional().describe("Score out of 10; 0 removes the rating"),
  startedAt: dateArg.optional().describe("When the user started watching, if they say (\"I started it last March\")"),
  completedAt: dateArg.optional().describe("When the user finished it, if they say (\"I actually finished it in 2023\")"),
  notes: z.string().max(NOTE_LIMIT).optional().describe('Replaces the private note on the entry; "" removes it'),
  addNote: z
    .string()
    .min(1)
    .max(NOTE_LIMIT)
    .optional()
    .describe("Added to the end of the private note, on a new line, keeping what's there"),
  private: isPrivate.optional(),
  addToLists: z.array(z.string().trim().min(1)).min(1).optional().describe("Names of the user's own custom lists on AniList to put the show on"),
  removeFromLists: z.array(z.string().trim().min(1)).min(1).optional().describe("Custom lists to take it off; it stays on the list itself"),
  rewatches: z.number().int().min(0).max(1000).optional().describe("How many times in all the user has rewatched (reread) it, not counting the first time"),
});
type Update = z.infer<typeof updateItemSchema>;

const SCHEMAS = {
  search_anime: strict({
    type: mediaType,
    personalized: z.boolean().optional().describe("Recommend new titles based on my taste. Takes type, genres, exclude and limit."),
    maxChapters: z.number().int().min(1).max(50000).optional(),
    query: z.string().min(1).optional().describe("Title to search for, in English, romaji or Japanese"),
    season: z
      .enum(SEASONS)
      .optional()
      .describe(
        "Anime season; needs `year`. WINTER is January-March, SPRING April-June, SUMMER July-September, FALL October-December, so in November \"this winter\" is WINTER of next year.",
      ),
    year: z.number().int().min(1940).max(2100).optional().describe("Year the show aired (with `season`, the season's year)"),
    yearFrom: z.number().int().min(1940).max(2100).optional().describe("Started this year or later"),
    yearTo: z.number().int().min(1940).max(2100).optional().describe("Started this year or earlier"),
    genres: z.array(z.enum(GENRES)).min(1).optional().describe("Shows with all of these genres (Isekai and such are tags)"),
    tags: z.array(z.string().min(1)).min(1).optional().describe('AniList tags, all required ("Isekai", "Iyashikei")'),
    exclude: z.array(z.string().min(1)).min(1).optional().describe("Genres or tags to leave out"),
    formats: z.array(z.enum([...FORMATS, ...MANGA_FORMATS])).min(1).optional().describe("Shows in any of these formats"),
    airingStatus: z
      .enum(AIRING_STATUSES)
      .optional()
      .describe("RELEASING = airing now, NOT_YET_RELEASED = announced, FINISHED, HIATUS, CANCELLED"),
    maxEpisodes: z.number().int().min(1).max(5000).optional().describe("At most this many episodes"),
    notOnMyList: z.boolean().optional().describe("Leave out shows on the user's list"),
    sort: z
      .enum(["popularity", "score", "newest", "trending"])
      .optional()
      .describe(
        "Order of results. newest = latest start date, announced shows included; trending = what AniList users are watching and talking about now. Default: best title match with `query`, else popularity",
      ),
    airing: z
      .union([z.enum(["today", "tomorrow", "week"]), z.number().int().min(1).max(7)])
      .optional()
      .describe("Episodes airing today, tomorrow, this week or in the next N days; takes genres and formats"),
    timeZone: z.string().optional().describe("IANA time zone for `airing`; defaults to the user's AniList one"),
    similarTo: z
      .union([z.string().min(1), z.number().int().positive()])
      .optional()
      .describe("A show's name or ID: AniList users' recommendations after it, minus shows the user completed or dropped"),
    limit: z.number().int().min(1).max(MAX_RESULTS).optional().describe("Default 5 for a title, 10 when browsing, 8 a day with `airing` (15 for one day)"),
    page: z.number().int().min(1).max(100).optional().describe("For results past `limit`"),
  }),
  search_my_list: strict({
    type: z.enum(["anime", "manga"]).optional().describe('"manga" for the user\'s manga list; default anime'),
    report: z.enum(["stats", "taste"]).optional(),
    recapYear: z.number().int().min(1900).max(2100).optional().describe("Summarize titles by the year you finished them"),
    compareWith: z.string().trim().min(1).max(100).optional().describe("Compare with this user, read-only: their AniList username, or the name the user gave (tried as one)"),
    query: z.string().optional().describe("Words that must all appear in the title"),
    status: status.optional(),
    unrated: z.boolean().optional().describe("Only shows without a score (Completed or Rewatching unless `status` is given)"),
    minScore: z.number().min(0).max(10).optional().describe("Lowest score of the user's, out of 10"),
    maxScore: z.number().min(0).max(10).optional().describe("Highest, out of 10"),
    genres: z.array(z.enum(GENRES)).min(1).optional().describe("Only shows with all of these genres (Isekai and such are tags)"),
    tags: z.array(z.string().min(1)).min(1).optional().describe('AniList tags, all required ("Isekai", "Iyashikei")'),
    exclude: z.array(z.string().min(1)).min(1).optional().describe("Genres or tags to leave out"),
    customList: z.string().trim().min(1).optional().describe("Only shows on this custom list of the user's"),
    private: z.boolean().optional().describe("true: only entries hidden from other people; false: only the rest"),
    formats: z.array(z.enum([...FORMATS, ...MANGA_FORMATS])).min(1).optional(),
    yearFrom: z.number().int().min(1940).max(2100).optional().describe("Released this year or later"),
    yearTo: z.number().int().min(1940).max(2100).optional().describe("Released this year or earlier"),
    sort: z
      .enum(["title", "score", "finished", "started", "progress", "rewatches", "anilistScore", "length"])
      .optional()
      .describe("score: highest first; finished, started: latest first; progress: most episodes (chapters) first; rewatches: most rewatched (reread) first; anilistScore: best on AniList first; length: shortest first"),
    favorites: z
      .boolean()
      .optional()
      .describe("The user's AniList favorites instead (the shows on their profile, on the list or not), in their order; takes only type, limit and offset"),
    limit: z.number().int().min(1).max(200).default(50),
    offset: z.number().int().min(0).default(0),
  }),
  whats_next: strict({
    type: mediaType,
    order: z.boolean().optional().describe("Follow the franchise prequel and sequel chain for this title"),
    anime: anime.optional(),
    timeZone: z
      .string()
      .optional()
      .describe('IANA time zone for air times, e.g. "America/New_York". Defaults to the user\'s AniList time zone.'),
    all: z.boolean().optional().describe("List every show; by default long sections are cut short"),
  }),
  watch_history: strict({
    type: mediaType,
    following: z.boolean().optional().describe("Recent public list updates from people I follow, instead of my own history"),
    period: z
      .string()
      .optional()
      .describe(
        'Time range in the user\'s words or as dates: "today", "last night", "this weekend", "last friday", "3 days ago", "this week", "last week", "last month", "March", "March 5th", "March 2025", "last 30 days", "since June", "the day before yesterday", "2026-03-01 to 2026-03-15", "March 1 - 15", "2026-11-01 to now", "all time". Weeks start on Monday. Defaults to the last 7 days, or all time when `anime` is given.',
      ),
    anime: anime.optional(),
    finished: z
      .boolean()
      .optional()
      .describe("Only the shows finished in the range, from the finish dates on the list and the feed; answers long ranges in one call."),
    timeZone: z
      .string()
      .optional()
      .describe('IANA time zone for dates and times, e.g. "America/New_York". Defaults to the user\'s AniList time zone.'),
  }),
  look_up: strict({
    find: z.enum(LOOKUPS),
    name: z
      .union([z.string().trim().min(1), z.number().int().positive()])
      .describe("The show for cast, staff and reviews, as in the other tools; else the full name of the person, character or studio (\"Kyoto Animation\", not \"KyoAni\"). Or its AniList ID as a number, or its link"),
    type: mediaType,
    language: z.enum(VOICE_LANGUAGES).optional().describe("Of the voice actors (the dub), for cast and character. Default JAPANESE"),
    sort: z
      .enum(Object.keys(CREDIT_SORTS) as [CreditSort, ...CreditSort[]])
      .optional()
      .describe("Order of a person's, character's or studio's titles; newest includes announced ones. Default popularity"),
    limit: z.number().int().min(1).max(LOOKUP_MAX).optional().describe(`Default ${LOOKUP_LIMIT}; 5 for reviews, ${LOOKUP_MAX} for staff`),
    page: z.number().int().min(1).max(100).optional().describe("For results past `limit`"),
  }),
  add_to_list: strict({
    anime,
    type: mediaType,
    status: status.default("PLANNING"),
    private: isPrivate.optional(),
    timeZone: userTimeZone,
  }),
  set_status: strict({ anime, type: mediaType, status, timeZone: userTimeZone }),
  rate_anime: strict({
    anime,
    type: mediaType,
    score: z.number().min(0).max(10).describe("Score out of 10. 0 removes the rating."),
  }),
  set_favorite: strict({
    anime,
    type: mediaType,
    favorite: z.boolean().default(true).describe("false to take the show out of the favorites"),
  }),
  mark_episodes_watched: strict({
    anime,
    type: mediaType,
    count: z.number().int().min(1).default(1).describe("How many more episodes were watched (chapters read, for a manga)"),
    timeZone: userTimeZone,
  }),
  set_progress: strict({
    anime,
    type: mediaType,
    episodes: z
      .union([z.number().int().min(0), z.literal("latest")])
      .optional()
      .describe('Total episodes watched so far, or "latest" for every episode that has aired (the user is caught up)'),
    chapters: z
      .union([z.number().int().min(0), z.literal("latest")])
      .optional()
      .describe('For a manga: total chapters read so far, or "latest" for every chapter of a finished manga'),
    volumes: z.number().int().min(0).optional().describe("For a manga: total volumes read so far"),
    timeZone: userTimeZone,
  }),
  update_shows: strict({
    updates: z
      .array(updateItemSchema)
      .min(1)
      .max(DRY_RUN_LIMIT)
      .describe(`One per show: up to ${UPDATE_LIMIT}, or ${DRY_RUN_LIMIT} with dryRun (AniList allows about 25 new names a minute; any past that come back to try again)`),
    addOnly: z
      .boolean()
      .optional()
      .describe(
        "Only add shows that aren't on the list yet (plan to watch unless a status, episodes or dates say otherwise); shows already on it are left unchanged. Use when adding or importing shows.",
      ),
    dryRun: z
      .boolean()
      .optional()
      .describe("Save nothing: say which show each name matches and what would change, so the matches can be checked first"),
    timeZone: userTimeZone,
  }),
  remove_from_list: strict({
    anime,
    type: mediaType,
    confirmed: z
      .boolean()
      .optional()
      .describe("true on the second call, to remove the entry the first call showed"),
  }),
  undo: strict({
    count: z
      .number()
      .int()
      .min(1)
      .max(10)
      .default(1)
      .describe("How many changes to undo; each earlier tool call that changed the list is one"),
  }),
} as const;

export function createServer(client: AniListClient, options: ServerOptions = {}): McpServer {
  const now = options.now ?? Date.now;
  const user = options.user ?? new UserState();
  const { metrics } = options;
  const safe = safeFor(client, now, user, metrics);
  client.now = now;
  // The user's date in their AniList time zone (or the one the call gave); without one, the
  // server's local date, which is theirs on their own machine. The hosted server takes UTC.
  const today = (viewer: Viewer) => todayFuzzy(new Date(now()), viewer.timeZone ?? (options.hosted ? "UTC" : undefined));
  const zoneUnknown = (viewer: Viewer) => Boolean(options.hosted && !viewer.timeZone);
  /**
   * The zone for times and days the tools read out: the call's, else the user's AniList one,
   * else the server's, which is theirs on their own machine. The hosted server takes UTC and
   * says so (`note`), since its clock's zone says nothing about the user's.
   */
  const readZone = async (timeZone: string | undefined) => {
    if (timeZone) return { zone: checkTimeZone(timeZone), note: "" };
    const viewer = await client.getViewer();
    if (viewer.timeZone) return { zone: checkTimeZone(viewer.timeZone), note: "" };
    if (options.hosted) return { zone: "UTC", note: `\n${UTC_READ_NOTE}` };
    return { zone: Intl.DateTimeFormat().resolvedOptions().timeZone, note: "" };
  };
  /** The latest date the user can mean: with no zone known, the date where it's already tomorrow (UTC+14). */
  const latest = (viewer: Viewer) => (zoneUnknown(viewer) ? todayFuzzy(new Date(now()), "+14:00") : today(viewer));
  /** The viewer, with the time zone the call gave in place of the AniList one. */
  const viewerIn = (timeZone: string | undefined): Promise<Viewer> => {
    const zone = timeZone ? checkTimeZone(timeZone) : undefined;
    return client.getViewer().then((viewer) => (zone ? { ...viewer, timeZone: zone } : viewer));
  };
  /** The dates a plan filled in, saying when "today" was taken in UTC for want of the user's zone. */
  const planDates = (plan: EntryPlan, viewer: Viewer) =>
    `${describePlanDates(plan)}${zoneUnknown(viewer) && (plan.startedAt || plan.completedAt) ? UTC_NOTE : ""}`;
  /**
   * With no zone known, a start date can be a day past today in UTC: a finish date filled in as
   * today moves up to `start`, the one it will be saved with, rather than coming before it.
   */
  const finishFromStart = (viewer: Viewer, plan: EntryPlan, start: FuzzyDate | null | undefined) => {
    if (zoneUnknown(viewer) && start && plan.completedAt && after(start, plan.completedAt)) plan.completedAt = start;
  };
  const server = new McpServer({ name: "aniconnect", version: pkg.version }, { instructions: INSTRUCTIONS });
  /** What this server changed, so it can be undone (R3.1). */
  const { journal, turns, lastSave } = user;

  /** Whether the client can show the user a form (MCP elicitation, R2.7). */
  const canAsk = () => {
    const elicitation = server.server.getClientCapabilities()?.elicitation;
    // An empty capability object means forms, from before URL elicitation existed.
    return Boolean(elicitation && (elicitation.form || !elicitation.url));
  };
  // One form at a time, so update_shows doesn't open several at once.
  let asking: Promise<unknown> = Promise.resolve();
  const ask: Ask = (params) => {
    if (!canAsk()) return Promise.resolve(null);
    // People take a while to choose: allow longer than the usual request timeout. Sent with the
    // tool call: over HTTP, a form not tied to a call goes on the client's separate GET stream,
    // and a client that holds none never gets it while the call waits for an answer.
    const relatedRequestId = currentCall.getStore();
    const answer = asking.then(() =>
      server.server.elicitInput(params, { timeout: ASK_TIMEOUT_MS, relatedRequestId }).catch(() => null),
    );
    asking = answer;
    return answer;
  };
  /** `target` with the user's form at hand for ambiguous names. */
  const find = (input: string | number, intent: Intent, options: Omit<TargetOptions, "ask" | "metrics"> = {}) =>
    target(client, input, intent, { ...options, ask, metrics });

  /** `customListName`, reading the user's settings again for a name they don't have: it may be a list just made. */
  const ownCustomList = async (viewer: Viewer, type: MediaType, name: string, reread = rereadViewer()): Promise<string> => {
    try {
      return customListName(viewer, type, name);
    } catch (err) {
      if (!(err instanceof UnknownCustomList)) throw err;
      return customListName(await reread(), type, name);
    }
  };

  /** Reads the user's settings again, once however often it's called, so a batch naming a list they don't have costs one request. */
  const rereadViewer = () => {
    let fresh: Promise<Viewer> | undefined;
    return () => {
      if (!fresh) {
        client.forgetViewer();
        fresh = client.getViewer();
      }
      return fresh;
    };
  };

  /** Refuses arguments a search_anime mode doesn't take, rather than ignoring them. */
  const onlyWith = (args: Record<string, unknown>, allowed: string[], mode: string) => {
    const extra = Object.keys(args).filter((k) => args[k] !== undefined && !allowed.includes(k));
    if (extra.length) {
      throw new Error(`${mode} takes only ${allowed.slice(1).map((k) => `\`${k}\``).join(", ")}; call again without ${extra.map((k) => `\`${k}\``).join(", ")}.`);
    }
  };

  /** search_my_list's `favorites`: the user's AniList favorites of one type, in the order they set. */
  const listFavorites = async (type: MediaType, limit: number, offset: number) => {
    const max = FAVORITE_PAGES * FAVORITES_PAGE;
    if (offset >= max) throw new Error(`AniConnect reads the first ${max} favorites; pass an offset below ${max}.`);
    const startPage = Math.floor(offset / FAVORITES_PAGE) + 1;
    const endPage = Math.min(FAVORITE_PAGES, Math.ceil((offset + limit) / FAVORITES_PAGE));
    let [viewer, { media, hasNextPage, total }] = await Promise.all([
      client.getViewer(),
      client.getFavorites(type, endPage, startPage, { display: true }),
    ]);
    const noun = type === "MANGA" ? "manga" : "anime";
    if (startPage > 1 && media.length === 0) {
      // Live AniList reports `(page - 1) * 25` on empty pages past the end; read from page 1 for the exact count.
      ({ hasNextPage, total } = await client.getFavorites(type, startPage - 1, 1, { display: true }));
    }
    if (total === 0 && !hasNextPage) return text(`${viewer.name} has no favorite ${noun} on AniList.`);
    // Live AniList reports a placeholder `pageInfo.total = 300` while `hasNextPage` is true; only state a count once the last page is reached.
    const head = hasNextPage
      ? `Favorite ${noun} on ${viewer.name}'s AniList profile, in their order`
      : `${total} favorite ${noun} on ${viewer.name}'s AniList profile, in their order`;
    const localOffset = offset - (startPage - 1) * FAVORITES_PAGE;
    const shown = media.slice(localOffset, localOffset + limit);
    if (shown.length === 0) return text(`${head}; offset ${offset} is past the end, so use one below ${total}.`);
    const end = offset + shown.length;
    // Past the first `max`, an offset can't reach them.
    const hasMore = hasNextPage || end < total;
    const more = hasMore && end < max ? `; offset ${end} for more` : "";
    const page = offset > 0 || hasMore ? ` (showing ${offset + 1}-${end}${more})` : "";
    const cut = hasMore && end === max ? `\nAniConnect reads only the first ${max}.` : "";
    const lines = shown.map((m, i) => `${offset + i + 1}. ${describeEntry(m, m.mediaListEntry, viewer)}`);
    return text(`${head}${page}:\n${lines.join("\n")}${cut}`);
  };

  /** A plain name suitable for matching among favorites; undefined for an ID, link, digits, or a name with season/part/movie hints. */
  const plainFavoriteQuery = (input: string | number): ParsedQuery | undefined => {
    if (typeof input !== "string" || ANILIST_LINK.test(input.trim()) || /^\d+$/.test(input.trim())) return undefined;
    const q = parseQuery(input);
    const { hint } = q;
    if (hint.season !== undefined || hint.part !== undefined || hint.latest || hint.next || hint.movie) return undefined;
    return q;
  };

  const oneFavorite = (input: string | number, matches: Media[] | undefined, language: TitleLanguage): Found | undefined =>
    matches?.length === 1
      ? { media: matches[0]!, note: `Matched "${input}" to ${displayTitle(matches[0]!.title, language)}, one of your favorites.\n` }
      : undefined;

  /**
   * For taking a show out of the favorites by plain name: the one favorite it matches among the
   * type named, or with none named, among both anime and manga favorites (#107) fetched in a single
   * `Viewer` query. When each has a match, the user picks (or is asked).
   */
  const amongBothFavorites = async (
    input: string | number,
    q: ParsedQuery,
    type: MediaType | undefined,
    language: TitleLanguage,
    fetched: { anime?: Media[]; manga?: Media[] },
  ): Promise<Found | undefined> => {
    const anime = fetched.anime?.filter((m) => matchScore(m, q) >= 2);
    const manga = fetched.manga?.filter((m) => matchScore(m, q) >= 2);
    if (type) return oneFavorite(input, type === "MANGA" ? manga : anime, language);
    if (!anime?.length || !manga?.length) return oneFavorite(input, anime?.length ? anime : manga, language);
    const candidates = [...anime, ...manga];
    const why = `"${input}" matches both your favorite anime and your favorite manga.`;
    const picked = ask && (await pick(ask, why, candidates, language));
    if (picked && "media" in picked) {
      return { media: picked.media, note: `The user picked ${displayTitle(picked.media.title, language)} from the matches for "${input}".\n` };
    }
    if (picked) throw new Error(`Nothing was changed. ${why} The user was shown the matches and didn't pick one, so don't ask them again unless they bring it up.`);
    throw new Error(`Nothing was changed. ${why} Ask the user which one they mean, then call again with its ID as a number:\n${describeCandidates(candidates, language)}`);
  };

  /** search_anime's `airing`: AniList's schedule for whole days in the user's zone (R4.6). */
  const airingCalendar = async (args: { airing: AiringWhen; timeZone?: string; genres?: string[]; formats?: string[]; limit?: number }) => {
    onlyWith(args, ["airing", "genres", "formats", "limit", "timeZone", "type"], "`airing`");
    let viewer: Viewer;
    let zone: string;
    let note: string;
    let range: ReturnType<typeof airingRange>;
    let schedule: { airings: Airing[]; truncated: boolean };
    if (args.timeZone) {
      zone = checkTimeZone(args.timeZone);
      note = "";
      range = airingRange(args.airing, now(), zone);
      [viewer, schedule] = await Promise.all([client.getViewer(), client.airingBetween(range.from, range.to)]);
    } else {
      ({ zone, note } = await readZone(undefined));
      viewer = await client.getViewer();
      range = airingRange(args.airing, now(), zone);
      schedule = await client.airingBetween(range.from, range.to);
    }
    const { airings, truncated } = schedule;
    // The schedule takes no adult, genre or format argument, so these filter here.
    const kept = airings.filter(
      (a) =>
        (viewer.displayAdultContent || !a.media.isAdult) &&
        (!args.genres || args.genres.every((g) => a.media.genres?.includes(g))) &&
        (!args.formats || (a.media.format !== null && args.formats.includes(a.media.format))),
    );
    const filter = [args.genres?.join(" and "), args.formats?.join(" or ")].filter(Boolean).join(", ");
    const cut = truncated
      ? `\nAniList's schedule has more episodes in this range; only the first ${AIRING_PAGES * 50} were read, so ask for fewer days to see the rest.`
      : "";
    if (kept.length === 0) return text(`Nothing on AniList's schedule airs ${range.label}${filter ? ` (${filter})` : ""}.${cut}${note}`);
    const head = `Episodes airing ${range.label}${filter ? `, ${filter}` : ""}, times in ${zoneLabel(zone)}, from AniList's schedule (it can change):`;
    const perDay = args.limit ?? (range.days === 1 ? AIRING_ONE_DAY : AIRING_PER_DAY);
    const lines = formatAiring(kept, { zone, limit: perDay, maxLimit: MAX_RESULTS, viewer });
    return text(`${[head, ...lines].join("\n")}${cut}${note}`);
  };

  /** search_anime's `similarTo`: AniList users' recommendations for one show, against the user's list. */
  const recommendations = async (args: {
    type?: TypeArg;
    maxChapters?: number;
    similarTo: string | number;
    genres?: string[];
    formats?: string[];
    year?: number;
    yearFrom?: number;
    yearTo?: number;
    maxEpisodes?: number;
    limit?: number;
  }) => {
    onlyWith(args, ["similarTo", "genres", "formats", "year", "yearFrom", "yearTo", "maxEpisodes", "maxChapters", "type", "limit"], "`similarTo`");
    // Like adding: the first season unless one is named, whatever the user's status on the others,
    // since that's where AniList users leave most recommendations.
    const named = namedType(args.type) ?? typeInName(args.similarTo);
    const direct = directMediaId(args.similarTo, named);
    let viewer: Viewer;
    let media: { id: number; type?: string | null; title: MediaTitle };
    let note = "";
    let relatedIds: number[];
    let recommendations: Recommendation[];
    let type: MediaType;
    if (direct) {
      let fetched: Awaited<ReturnType<AniListClient["getRecommendations"]>>;
      [viewer, fetched] = await Promise.all([client.getViewer(), client.getRecommendations(direct.id)]);
      checkType(fetched.media as Media, direct.expected, viewer.titleLanguage);
      ({ media, relatedIds, recommendations } = fetched);
      type = typeOf(media);
      namedType(type === "MANGA" ? "manga" : "anime", { episodes: args.maxEpisodes, chapters: args.maxChapters });
    } else {
      viewer = await client.getViewer();
      const found = await find(args.similarTo, "add", { type: named, source: memo(clientSource(client, {}, named)), changes: false, reads: true });
      ({ media, note } = found);
      type = typeOf(media);
      namedType(type === "MANGA" ? "manga" : "anime", { episodes: args.maxEpisodes, chapters: args.maxChapters });
      ({ relatedIds, recommendations } = await client.getRecommendations(media.id, type));
    }
    // AniList's recommendations take no filters, so the call's apply here.
    const yearOf = (m: Media) => m.seasonYear ?? m.startDate?.year ?? null;
    const matches = (m: Media & { genres: string[] | null }) =>
      (!args.genres || args.genres.every((g) => m.genres?.includes(g))) &&
      (!args.formats || (m.format !== null && args.formats.includes(m.format))) &&
      (!args.year || yearOf(m) === args.year) &&
      (!args.yearFrom || (yearOf(m) ?? 0) >= args.yearFrom) &&
      (!args.yearTo || (yearOf(m) ?? Number.POSITIVE_INFINITY) <= args.yearTo) &&
      (!args.maxChapters || (m.chapters != null && m.chapters <= args.maxChapters)) &&
      (!args.maxEpisodes || (m.episodes !== null && m.episodes <= args.maxEpisodes));
    const picked = pickRecommendations({ id: media.id, relatedIds, type }, recommendations, viewer.displayAdultContent, matches);
    const title = displayTitle(media.title, viewer.titleLanguage);
    const range = yearRange(args.yearFrom, args.yearTo);
    const filter = [
      args.genres?.join(" and "),
      args.formats?.join(" or "),
      args.year ? String(args.year) : range,
      args.maxChapters && `${args.maxChapters} chapters or fewer`,
      args.maxEpisodes && `${args.maxEpisodes} episodes or fewer`,
    ]
      .filter(Boolean)
      .join(", ");
    const out = leftOut(picked, filter);
    if (picked.total === 0) {
      // Recommendations with no net votes, lost ones and hidden adult titles don't count.
      const none = recommendations.length ? " with more votes for than against" : "";
      return text(`${note}AniList users haven't recommended anything for ${title}${none}.`);
    }
    if (picked.shown.length === 0) {
      return text(`${note}AniList users recommend ${picked.total} ${type === "MANGA" ? "title" : "show"}${picked.total === 1 ? "" : "s"} for ${title}, and none is left: ${out}.`);
    }
    const shown = picked.shown.slice(0, args.limit ?? 10);
    const lines = shown.map(({ media: m, rating, others }) => {
      const score = m.averageScore ? `, AniList score ${m.averageScore}%` : "";
      const seasons = others ? ` (with ${others} other ${type === "MANGA" ? "part" : "season"}${others === 1 ? "" : "s"})` : "";
      return `${describeEntry(m, m.mediaListEntry, viewer)}${score}, recommended by ${rating}${seasons}${continues(m, viewer.titleLanguage)}`;
    });
    const more = picked.shown.length - shown.length;
    if (more) lines.push(`${more} more: pass a higher limit.`);
    const head = `AniList users' recommendations for ${title}${filter ? `, ${filter}` : ""}, most recommended first${out ? ` (left out: ${out})` : ""}:`;
    return text(`${note}${[head, ...lines].join("\n")}`);
  };

  server.registerTool(
    "search_anime",
    {
      title: "Search AniList",
      description:
        "Search anime or manga by title (type: manga). Use personalized for picks based on ratings and list history, optionally with genres. Browse by season, year, genre, tag, format and airing status (\"what's airing this season?\", \"best-rated isekai from 2023\"). For a title lookup pass just `query`. `airing` lists the episode schedule (\"what airs today?\"); `similarTo`, what AniList users recommend after a show. Returns IDs, AniList scores, whether each show is on the user's list, and which continue one the user completed.",
      inputSchema: SCHEMAS.search_anime,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safe("search_anime", async (args) => {
      const { airing, similarTo } = args;
      const kind = namedType(args.type, { chapters: args.maxChapters, episodes: args.maxEpisodes }) ??
        (similarTo !== undefined ? typeInName(similarTo) : undefined) ?? "ANIME";
      const manga = kind === "MANGA";
      if (manga && (airing || args.season)) throw new Error("Episode schedules and seasons are anime only. Use a publication year for manga.");
      if (args.formats?.some(f => (MANGA_FORMATS as readonly string[]).includes(f) !== manga))
        throw new Error("Choose formats matching the requested type. Use type manga for MANGA, ONE_SHOT or NOVEL.");
      if (args.personalized) {
        // Picks are never on the user's list, so asking for that too changes nothing.
        onlyWith({ ...args, notOnMyList: undefined }, ["personalized", "type", "genres", "exclude", "limit"], "Personalized search");
        return text(await picks(client, await client.getViewer(), kind, args.limit ?? 10, args.genres, splitGenres(args.exclude, GENRES)));
      }
      if (airing !== undefined) return airingCalendar({ ...args, airing });
      if (similarTo !== undefined) return recommendations({ ...args, similarTo, type: args.type ?? (manga ? "manga" : undefined) });
      const { query, season, year, formats, airingStatus, maxEpisodes, notOnMyList, sort, limit, page = 1 } = args;
      // A year inside the range given with it (models send year 2024 with 2024-2024) is that year.
      if (year && ((args.yearFrom && args.yearFrom > year) || (args.yearTo && args.yearTo < year))) {
        throw new Error(`\`year\` ${year} is outside \`yearFrom\`-\`yearTo\`: pass one or the other.`);
      }
      const yearFrom = year ? (manga ? year : undefined) : args.yearFrom;
      const yearTo = year ? (manga ? year : undefined) : args.yearTo;
      const browsing = Boolean(
        season || year || yearFrom || yearTo || args.genres || args.tags || args.exclude || formats || airingStatus || args.maxChapters || maxEpisodes || notOnMyList || sort,
      );
      if (!query && !browsing) throw new Error("Pass a title in `query`, or at least one filter.");
      // "This season" depends on today's date, which only the assistant knows: never guess the year.
      if (season && !year) throw new Error(`Pass \`year\` with \`season\` (${season} of which year?).`);
      // A genre given as a tag is searched as the genre; tags AniList doesn't have come back with the closest ones.
      const wanted = splitGenres(args.tags, GENRES);
      const genres = [...new Set([...(args.genres ?? []), ...wanted.genres])];
      const excluded = splitGenres(args.exclude, GENRES);
      const order = sort ? SORTS[sort] : query ? SORTS.relevance : SORTS.popularity;
      const range = yearRange(yearFrom, yearTo);

      const viewer = await client.getViewer();
      const adult = adultFilter(viewer);
      let tags = wanted.tags;
      let excludeTags = excluded.tags;
      // Tags are checked against AniList's tag list: the cached one, else one fetched with the results.
      const withTags = tags.length > 0 || excludeTags.length > 0;
      const known = withTags ? client.cachedTags() : undefined;
      if (known) {
        tags = checkTags(tags, known, viewer.displayAdultContent);
        excludeTags = checkTags(excludeTags, known, viewer.displayAdultContent);
      }
      const filter = () =>
        [
          query && `"${query}"`,
          season ? `${capitalize(season)} ${year}` : year ? String(year) : range,
          genres.length ? genres.map((g) => (wanted.genres.includes(g) ? `${g} (a genre, so searched as one)` : g)).join(" and ") : "",
          tags.length ? `tagged ${tags.join(" and ")}` : "",
          args.exclude && `without ${[...excluded.genres, ...excludeTags].join(", ")}`,
          formats?.join(" or "),
          airingStatus && AIRING_LABEL[airingStatus],
          args.maxChapters && `${args.maxChapters} chapters or fewer`,
          maxEpisodes && `${maxEpisodes} episodes or fewer (shows with no episode count left out)`,
          notOnMyList && "not on your list",
        ]
          .filter(Boolean)
          .join(", ");
      const browse = (isAdult: boolean | undefined) =>
        client.browseAnime(
          {
            search: query,
            season,
            type: kind,
            chaptersBelow: args.maxChapters ? args.maxChapters + 1 : undefined,
            seasonYear: manga ? undefined : year,
            genres: genres.length ? genres : undefined,
            formats,
            status: airingStatus,
            sort: order.sort,
            isAdult,
            tags: tags.length ? tags : undefined,
            // AniList's floor gates exclusions too, so with any, a low-ranked excluded tag would slip past.
            minimumTagRank: tags.length && !excludeTags.length ? MIN_TAG_RANK : undefined,
            excludeGenres: excluded.genres.length ? excluded.genres : undefined,
            excludeTags: excludeTags.length ? excludeTags : undefined,
            onList: notOnMyList ? false : undefined,
            // Both bounds are exclusive, and a start date known only to the year is stored as YYYY0000.
            startAfter: yearFrom ? yearFrom * 10000 - 1 : undefined,
            startBefore: yearTo ? (yearTo + 1) * 10000 : undefined,
            episodesBelow: maxEpisodes ? maxEpisodes + 1 : undefined,
          },
          limit ?? (browsing ? 10 : 5),
          page,
          { tagList: withTags && !client.cachedTags() },
        );
      const found = await browse(adult);
      if (found.tags) {
        tags = checkTags(tags, found.tags, viewer.displayAdultContent);
        excludeTags = checkTags(excludeTags, found.tags, viewer.displayAdultContent);
      }
      const results = found.media;
      const label = filter() || `All ${kind.toLowerCase()}`;
      if (results.length === 0) {
        // When nothing else matches, adult titles on the user's list still show.
        const hidden = adult === false && page === 1 ? (await browse(true)).media : [];
        const listed = hidden.filter((m) => m.mediaListEntry);
        const lines = listed.map((m) => describeEntry(m, m.mediaListEntry, viewer));
        if (hidden.length > listed.length) {
          client.forgetViewer();
          lines.push(
            `${listed.length ? "Other" : "Only"} adult (18+) titles match ${label}; they're hidden because 18+ content is off in the user's AniList settings. To see them, ${ADULT_HIDDEN}`,
          );
        }
        if (lines.length) return text(lines.join("\n"));
        return text(page > 1 ? `No more results for ${label} past page ${page - 1}.` : `No ${kind.toLowerCase()} found for ${label}.`);
      }
      const lines = results.map((m) => {
        const line = describeEntry(m, m.mediaListEntry, viewer);
        const score = m.averageScore ? `, AniList score ${m.averageScore}%` : "";
        return `${line}${score}${continues(m, viewer.titleLanguage)}`;
      });
      if (found.hasNextPage) lines.push(`More results: page ${page + 1}.`);
      // Title searches keep their header-less shape; browsing says what was searched.
      const head = `${label}, ${order.label}${page > 1 ? ` (page ${page})` : ""}:`;
      return text((browsing ? [head, ...lines] : lines).join("\n"));
    }),
  );

  server.registerTool(
    "search_my_list",
    {
      title: "Search my list",
      description:
        "Use report for stats and taste, recapYear for a yearly recap or compareWith for shared ratings and plans. Answer questions about the user's own AniList anime list as it is now (what they're watching, whether something is on it, how often they rewatched it, their private notes on a show), or with type \"manga\", their manga list (what they're reading); for when things happened, use watch_history. Filter by title words, list status, score, genre, tag, format (movies: MOVIE), release year, custom list or private entries; leave query empty to list everything in a status. Sort plan-to-watch by AniList score or length to pick from it. With favorites: true, the user's AniList favorites instead (\"what are my favorite anime?\"), in their own order.",
      inputSchema: SCHEMAS.search_my_list,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safe("search_my_list", async (args) => {
      const { type, query, status, unrated, minScore, maxScore, genres, tags, exclude, customList, formats, yearFrom, yearTo, sort, favorites, limit, offset } = args;
      const kind: MediaType = type === "manga" ? "MANGA" : "ANIME";
      if (args.report || args.recapYear || args.compareWith) {
        const mode = args.compareWith ? "compareWith" : args.recapYear ? "recapYear" : "report";
        onlyWith({ ...args, limit: limit === 50 ? undefined : limit, offset: offset || undefined }, [mode, "type"], mode);
        if (args.compareWith) return text(await compare(client, await client.getViewer(), kind, args.compareWith));
        if (args.report === "taste") return text(await tasteReport(client, await client.getViewer(), kind));
        const [viewer, entries] = await Promise.all([client.getViewer(), client.getMyList(undefined, kind)]);
        return text(report(entries, viewer, kind, args.recapYear));
      }
      if (favorites) {
        onlyWith({ ...args, limit: undefined, offset: undefined }, ["favorites", "type"], "`favorites`");
        return listFavorites(kind, limit, offset);
      }
      const manga = kind === "MANGA";
      const label = (s: ListStatus) => statusLabel(s, { type: kind });
      if (unrated && (minScore !== undefined || maxScore !== undefined)) {
        throw new Error("Pass either `unrated` or a score range (`minScore`, `maxScore`), not both.");
      }
      // As in search_anime: a genre given as a tag is the genre, and tags AniList doesn't have come back with the closest.
      const wanted = splitGenres(tags, GENRES);
      const unwanted = splitGenres(exclude, GENRES);
      const allGenres = [...new Set<string>([...(genres ?? []), ...wanted.genres])];
      const tagged = wanted.tags.length > 0 || unwanted.tags.length > 0;
      let viewer: Viewer;
      let onCustomList: string | undefined;
      let withTags: string[] = [];
      let withoutTags: string[] = [];
      let rawEntries: Awaited<ReturnType<AniListClient["getMyList"]>>;
      let tagsOf: Map<number, { name: string; rank: number | null }[]> | undefined;
      if (tagged) {
        let knownTags;
        [viewer, knownTags] = await Promise.all([client.getViewer(), client.tagList()]);
        if (customList !== undefined) onCustomList = await ownCustomList(viewer, kind, customList);
        withTags = checkTags(wanted.tags, knownTags, viewer.displayAdultContent);
        withoutTags = checkTags(unwanted.tags, knownTags, viewer.displayAdultContent);
        [rawEntries, tagsOf] = await Promise.all([client.getMyList(status, kind), client.myTags(kind)]);
      } else if (customList === undefined) {
        [viewer, rawEntries] = await Promise.all([client.getViewer(), client.getMyList(status, kind)]);
      } else {
        viewer = await client.getViewer();
        onCustomList = await ownCustomList(viewer, kind, customList);
        rawEntries = await client.getMyList(status, kind);
      }
      const hasTag = (e: { media: Media }, tag: string, rank: number) =>
        Boolean(tagsOf?.get(e.media.id)?.some((t) => t.name === tag && (t.rank ?? 0) >= rank));
      // Every planned show is unrated, so "unrated" means the ones watched, unless a status says otherwise.
      const unratedStatuses: ListStatus[] = ["COMPLETED", "REPEATING"];
      const year = (m: Media) => m.seasonYear ?? m.startDate?.year ?? null;
      // Scores are compared out of 10 (POINT_10_DECIMAL), whatever the user's own format; unrated is 0.
      const entries = rawEntries.filter(
        (e) =>
          (!query || matchesTitle(e.media, query)) &&
          (!unrated || (e.score === 0 && (status !== undefined || unratedStatuses.includes(e.status)))) &&
          (minScore === undefined || (e.score > 0 && e.score >= minScore)) &&
          (maxScore === undefined || (e.score > 0 && e.score <= maxScore)) &&
          allGenres.every((g) => e.media.genres?.includes(g)) &&
          !unwanted.genres.some((g) => e.media.genres?.includes(g)) &&
          withTags.every((t) => hasTag(e, t, MIN_TAG_RANK)) &&
          // Any rank, as when search_anime leaves tags out.
          !withoutTags.some((t) => hasTag(e, t, 0)) &&
          (onCustomList === undefined || customListsOf(e).includes(onCustomList)) &&
          (args.private === undefined || (args.private ? Boolean(e.private) : !maybePrivate(e))) &&
          (!formats || (e.media.format !== null && (formats as string[]).includes(e.media.format))) &&
          (yearFrom === undefined || (year(e.media) ?? 0) >= yearFrom) &&
          (yearTo === undefined || (year(e.media) ?? Number.POSITIVE_INFINITY) <= yearTo),
      );
      const scored =
        minScore !== undefined || maxScore !== undefined ? `scored ${minScore ?? 0}-${maxScore ?? 10} out of 10` : "";
      const years = yearRange(yearFrom, yearTo);
      const released = years && `released ${years}`;
      const filter = [
        query && `"${query}"`,
        unrated && "unrated",
        status ? label(status) : unrated && unratedStatuses.map(label).join(" or "),
        scored,
        allGenres.join(" and "),
        withTags.length ? `tagged ${withTags.join(" and ")}` : "",
        exclude && `without ${[...unwanted.genres, ...withoutTags].join(", ")}`,
        formats?.join(" or "),
        released,
        onCustomList && `custom list "${onCustomList}"`,
        args.private !== undefined && (args.private ? "private entries" : "entries that aren't private"),
      ]
        .filter(Boolean)
        .join(", ");
      const listName = `${viewer.name}'s ${manga ? "manga " : ""}list`;
      if (entries.length === 0) {
        return text(`Nothing on ${listName}${filter ? ` matching ${filter}` : ""}.`);
      }
      type Entry = (typeof entries)[number];
      const title = (e: Entry) => displayTitle(e.media.title, viewer.titleLanguage);
      // Largest first; unrated and undated entries (0) go last. Ties fall back to title, then
      // ID, so pages cut from the same list never overlap. Date sorts show the date on each line.
      const dated = (date: FuzzyDate, done: string, noun: string) =>
        date?.year ? `, ${done} ${showDate(date)}` : `, no ${noun} date`;
      const orders = {
        title: { label: "", key: () => 0, show: () => "" },
        score: { label: "highest score first", key: (e: Entry) => e.score, show: () => "" },
        finished: {
          label: "latest finish first",
          key: (e: Entry) => dateNum(e.completedAt),
          show: (e: Entry) => dated(e.completedAt, "finished", "finish"),
        },
        started: {
          label: "latest start first",
          key: (e: Entry) => dateNum(e.startedAt),
          show: (e: Entry) => dated(e.startedAt, "started", "start"),
        },
        progress: { label: `most ${manga ? "chapters" : "episodes"} first`, key: (e: Entry) => e.progress, show: () => "" },
        rewatches: { label: `most ${manga ? "reread" : "rewatched"} first`, key: (e: Entry) => e.repeat ?? 0, show: () => "" },
        anilistScore: {
          label: "best AniList score first",
          key: (e: Entry) => e.media.averageScore ?? 0,
          show: (e: Entry) => (e.media.averageScore ? `, AniList score ${e.media.averageScore}%` : ", no AniList score"),
        },
        // Shortest first, so the key is negated; an unknown length goes last. A manga's length is its chapters.
        length: manga
          ? {
              label: "shortest first",
              key: (e: Entry) => (e.media.chapters ? -e.media.chapters : Number.NEGATIVE_INFINITY),
              show: (e: Entry) => (e.media.chapters ? `, ${e.media.chapters} chapters` : ", length unknown"),
            }
          : {
              label: "shortest first",
              key: (e: Entry) => (e.media.episodes && e.media.duration ? -e.media.episodes * e.media.duration : Number.NEGATIVE_INFINITY),
              show: (e: Entry) =>
                e.media.episodes && e.media.duration ? watchTime(e.media.episodes, e.media.duration) : ", length unknown",
            },
      };
      const order = orders[sort ?? "title"];
      // Two unknown lengths subtract to NaN, which falls through to the title like a tie.
      entries.sort(
        (a, b) => order.key(b) - order.key(a) || title(a).localeCompare(title(b)) || a.media.id - b.media.id,
      );
      const shown = entries.slice(offset, offset + limit);
      const lines = shown.map(
        (e) => `${describeEntry(e.media, e, viewer)}${order.show(e)}${customListsOf(e).length ? `, on custom list${customListsOf(e).length === 1 ? "" : "s"} ${customListsOf(e).join(", ")}` : ""}${e.notes ? `. Note: ${quoteNote(e.notes)}` : ""}`,
      );
      const end = offset + shown.length;
      const head = `${entries.length} match${entries.length === 1 ? "" : "es"} on ${listName}${filter ? ` for ${filter}` : ""}${order.label ? `, ${order.label}` : ""}`;
      if (shown.length === 0) return text(`${head}; offset ${offset} is past the end, so use one below ${entries.length}.`);
      const page =
        offset > 0 || end < entries.length
          ? ` (showing ${offset + 1}-${end}${end < entries.length ? `; offset ${end} for more` : ""})`
          : "";
      const header = `${head}${page}:`;
      return text([header, ...lines].join("\n"));
    }),
  );

  server.registerTool(
    "whats_next",
    {
      title: "What to watch or read next",
      description:
        "What the user can watch next: aired episodes they haven't seen for each show they're watching and how long they take, when the next episodes air, shows on hold with episodes left, and the next season of shows they've finished. Pass `anime` to ask about one show (\"what's Frieren about?\", \"when's the next Apothecary Diaries episode?\", \"is there more Frieren?\", \"where can I watch it?\"); that answer also gives its synopsis, genres, studio and the sites streaming it. Use type manga for reading progress, details and sequels. Use order with a title for franchise watch or reading order.",
      inputSchema: SCHEMAS.whats_next,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safe("whats_next", async ({ anime, timeZone, all, type, order }) => {
      if (order && anime === undefined) throw new Error("Pass a title in anime for franchise order.");
      const kind = namedType(type) ?? (anime !== undefined ? typeInName(anime) : undefined);
      if (anime === undefined && kind === "MANGA") {
        const [viewer] = await Promise.all([client.getViewer(), client.getMyList(undefined, "MANGA")]);
        return text(await reading(client, viewer, undefined, all));
      }
      if (order && anime !== undefined) {
        // The order is the same whichever season is named, so a plain name is its first ("add"), never a question.
        // Keep media already fetched during title resolution so franchise() reuses them instead of re-fetching.
        const known = new Map<number, Media>();
        const remember = (items: Media[]) => {
          for (const m of items) if (m.relations) known.set(m.id, m);
          return items;
        };
        const base = clientSource(client, {}, kind);
        const source = memo({
          ...base,
          search: async (q) => remember(await base.search(q)),
          getRelated: async (ids) => {
            const items = await base.getRelated(ids);
            remember(items);
            for (const m of items) {
              for (const e of m.relations?.edges ?? []) {
                if ("relations" in e.node && (e.node as Media).relations) known.set(e.node.id, e.node as Media);
              }
            }
            return items;
          },
        });
        const [viewer, { media, note }] = await Promise.all([
          client.getViewer(),
          find(anime, "add", { source, changes: false, reads: true, type: kind, mediaOptions: { relations: true } }),
        ]);
        return text(note + (await franchise(client, viewer, media, known)));
      }
      const at = now();
      if (timeZone) checkTimeZone(timeZone);
      if (anime !== undefined) {
        let loadedList: Media[] | undefined;
        const base = clientSource(client, { oneShow: true }, kind);
        const source = memo({
          ...base,
          listMedia: async () => (loadedList = await base.listMedia()),
        });
        // "show" ranks everything on the list above the rest of AniList, so a finished
        // show is described (with its next season) rather than a similarly named one.
        // Direct ID/link lookups fetch oneShow + relations (with mediaListEntry status) in 1 request, skipping listMedia.
        const [{ zone, note: zoneNote }, viewer, { media, note }] = await Promise.all([
          readZone(timeZone),
          client.getViewer(),
          find(anime, "show", { source, changes: false, reads: true, type: kind, mediaOptions: { oneShow: true, relations: true } }),
        ]);
        if (typeOf(media) === "MANGA") return text(note + (await reading(client, viewer, media)));
        const show =
          media.relations && media.externalLinks !== undefined
            ? media
            : await client.getMedia(media.id, { oneShow: true, relations: true });
        const movieIds = moviesBesideSeries([show]);
        const movies = movieIds.length ? ((await client.getRelations(movieIds, { listStatus: !loadedList })) as Media[]) : [];
        const listStatus = loadedList
          ? new Map(loadedList.map((m) => [m.id, m.mediaListEntry!.status]))
          : listStatusFrom([show, ...movies]);
        const sequels = nextSeasons([show], listStatus, movies);
        // The zone note only matters when an air time is printed: formatShow prints one for the next episode alone.
        const timed = Boolean(upcoming(show, at));
        return text(`${note}${formatShow(show, sequels, listStatus, at, zone, viewer.titleLanguage, viewer.displayAdultContent)}${timed ? zoneNote : ""}`);
      }

      const [{ zone, note: zoneNote }, viewer, myList] = await Promise.all([
        readZone(timeZone),
        client.getViewer(),
        client.getMyList(undefined, kind ?? "ANIME"),
      ]);
      const list = myList.map(({ media, ...entry }) => ({ ...media, mediaListEntry: entry }));
      const listStatus = new Map(list.map((m) => [m.id, m.mediaListEntry!.status]));

      const finished = list
        .filter((m) => m.mediaListEntry!.status === "COMPLETED")
        .sort((a, b) => dateNum(b.mediaListEntry!.completedAt) - dateNum(a.mediaListEntry!.completedAt))
        .slice(0, SEQUEL_CHECK_LIMIT);
      const relMap = new Map((await client.getRelations(finished.map((m) => m.id))).map((r) => [r.id, r.relations]));
      const withRelations = finished.map((m) => ({ ...m, relations: relMap.get(m.id) }));
      // Usually no request: only shows with both a series and a movie sequel need one.
      const movieIds = moviesBesideSeries(withRelations);
      const movies = movieIds.length ? ((await client.getRelations(movieIds)) as Media[]) : [];
      const sequels = nextSeasons(withRelations, listStatus, movies);
      return text(formatReport(buildReport(list, sequels, at), at, zone, viewer.titleLanguage, { all, zoneNote }));
    }),
  );

  server.registerTool(
    "watch_history",
    {
      title: "Watch and reading history",
      description:
        "What the user watched and when, from their AniList activity feed: episodes logged, shows finished, started, dropped or put on hold, newest first, in a time range (\"what did I watch this week?\"). Pass `finished: true` for the shows finished in it (\"what did I finish this year?\"), and `anime` for one show's history (\"when did I finish Frieren?\"). Use type manga for reading history and chapter updates. Use following for recent activity from people you follow.",
      inputSchema: SCHEMAS.watch_history,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safe("watch_history", async ({ period, anime, finished, timeZone, type, following }) => {
      if (following && finished) throw new Error("Use finished only with your own history.");
      const { zone, note: zoneNote } = await readZone(timeZone);
      const at = now();
      const range = parsePeriod(period ?? (anime === undefined ? "last 7 days" : "all time"), at, zone);
      // Most history is for shows on the list, so try the list alone first ("remove" searches the
      // rest of AniList only for a title with a mark the listed one lacks, R1.13): one request (R5.2). A show removed from the list still
      // has history in the feed, so a name the list doesn't have is looked up on AniList.
      const show =
        anime === undefined ? undefined : await find(anime, "remove", { changes: false, reads: true, fallback: "lookup", seasons: true, type: namedType(type) });
      const shows = show && (show.seasons ?? [show.media]);
      const kind = show ? typeOf(show.media) : namedType(type) ?? "ANIME";
      // Up to HISTORY_PAGES feed pages (HISTORY_MAX_PAGES after a list import), and for
      // finished shows the (usually cached) list, whose finish dates cover any range: a few
      // requests (R5.2).
      const [{ titleLanguage }, { activities, hasNextPage }, list] = await Promise.all([
        client.getViewer(),
        client.getMyActivity({
          following,
          type: kind,
          from: range.start > 0 ? Math.floor(range.start / 1000) : undefined,
          to: Math.ceil(range.end / 1000),
          mediaIds: shows?.map((m) => m.id),
          pages: following ? 1 : HISTORY_PAGES,
          maxPages: following ? 1 : HISTORY_MAX_PAGES,
          light: isPlanAdd,
        }),
        finished ? client.getMyList(undefined, kind) : [],
      ]);
      const options = {
        following,
        manga: kind === "MANGA",
        range,
        now: at,
        timeZone: zone,
        show: show && (show.seasons ? `all ${show.seasons.length} entries of "${anime}"` : displayTitle(show.media.title, titleLanguage)),
        truncated: hasNextPage,
        language: titleLanguage,
        zoneNote,
      };
      const body = finished
        ? formatFinished(shows ? list.filter((e) => shows.some((m) => m.id === e.media.id)) : list, activities, options)
        : formatHistory(activities, options);
      return text(`${show?.note ?? ""}${body}`);
    }),
  );

  server.registerTool(
    "look_up",
    {
      title: "Look up cast, people and studios",
      description:
        "Who made a show and who's in it, or what someone has done. find \"cast\" (characters and their voice actors), \"staff\" (director, writer, composer, studio) or \"reviews\" (what AniList users think) take a show's name; \"person\" (a voice actor, director, author, ...), \"character\" and \"studio\" take that name, and list their titles with the ones on the user's list first (\"what else has Frieren's voice actor been in?\" is character Frieren, then the voice actor's ID as person).",
      inputSchema: SCHEMAS.look_up,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safe("look_up", async ({ find: what, name, type, language, sort, limit, page = 1 }) => {
      const byShow = what === "cast" || what === "staff" || what === "reviews";
      const voiced = what === "cast" || what === "character";
      // Told rather than ignored, so an answer isn't taken for one it doesn't give.
      if (language && !voiced) throw new Error("`language` is for the voices in cast and character; call again without it.");
      if (byShow && sort) throw new Error(`\`sort\` is for a person's, character's or studio's titles; call again without it for ${what}.`);
      if (!byShow && type) throw new Error(`\`type\` is for a show's cast, staff and reviews; call again without it for a ${what}.`);
      const withClientOverrides = (
        overrides: Partial<Pick<AniListClient, "people" | "characters" | "studios" | "castOf" | "staffOf" | "reviewsOf">>,
      ): AniListClient =>
        new Proxy(client, {
          get(target, prop) {
            if (Object.prototype.hasOwnProperty.call(overrides, prop)) return overrides[prop as keyof typeof overrides];
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      const options = { language: language ?? "JAPANESE", limit, page } as const;
      if (!byShow) {
        const nameOpts = { ...options, sort: sort ?? "popularity" };
        const id = lookupId(what, name);
        const pageArgs: CreditPage = { sort: CREDIT_SORTS[nameOpts.sort], perPage: LOOKUP_MAX, page: nameOpts.page, language: nameOpts.language };
        const firstBy: NameOrId = id === undefined ? { search: String(name) } : { id };
        const firstReq =
          what === "person" ? client.people(firstBy, pageArgs) : what === "character" ? client.characters(firstBy, pageArgs) : client.studios(firstBy, pageArgs);
        const [viewer, first] = await Promise.all([client.getViewer(), firstReq]);
        let used = false;
        const reuse = <T>(orig: (by: NameOrId, p: CreditPage) => Promise<T>) => (by: NameOrId, p: CreditPage) => {
          if (!used) {
            used = true;
            return Promise.resolve(first as T);
          }
          return orig.call(client, by, p);
        };
        const prefetched = withClientOverrides({
          people: reuse(client.people),
          characters: reuse(client.characters),
          studios: reuse(client.studios),
        });
        return text(await lookUpName(prefetched, viewer, what, name, nameOpts));
      }
      const kind = namedType(type) ?? typeInName(name);
      const direct = directMediaId(name, kind);
      if (direct) {
        const perPage = limit ?? (what === "reviews" ? 5 : what === "cast" ? LOOKUP_LIMIT : LOOKUP_MAX);
        const req =
          what === "cast"
            ? client.castOf(direct.id, options.language, perPage, page)
            : what === "staff"
              ? client.staffOf(direct.id, perPage, page)
              : client.reviewsOf(direct.id, perPage, page);
        const [viewer, fetched] = await Promise.all([client.getViewer(), req]);
        checkType(fetched.media as Media, direct.expected, viewer.titleLanguage);
        const cached = withClientOverrides({
          castOf: async () => fetched as Awaited<ReturnType<AniListClient["castOf"]>>,
          staffOf: async () => fetched as Awaited<ReturnType<AniListClient["staffOf"]>>,
          reviewsOf: async () => fetched as Awaited<ReturnType<AniListClient["reviewsOf"]>>,
        });
        return text(await lookUpShow(cached, viewer, what, fetched.media as Media, options));
      }
      const viewer = await client.getViewer();
      // The first season unless one is named, as in similarTo: whichever it is, it's never a question worth asking.
      const { media, note } = await find(name, "add", { type: kind, source: memo(clientSource(client, {}, kind)), changes: false, reads: true });
      return text(note + (await lookUpShow(client, viewer, what, media, options)));
    }),
  );

  // Writes read the entry, plan from it, save, and record it for undo, so two at once for the
  // same show would both start from the same entry (#28: a lost episode; with undo, a "before"
  // that drops the other write). Writes take turns per show, and one that read the entry
  // before another's save finished reads it again once it has its turn.

  /** Runs `fn` on its show's turn; `stale` says another write to the show finished after `readAt`. */
  const inTurn = async <T>(id: number, readAt: number, fn: (stale: boolean) => Promise<T>): Promise<T> => {
    const turn = (turns.get(id) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        try {
          return await fn((lastSave.get(id) ?? 0) > readAt);
        } finally {
          lastSave.set(id, ++user.saves);
        }
      });
    turns.set(id, turn);
    try {
      return await turn;
    } finally {
      if (turns.get(id) === turn) turns.delete(id);
    }
  };

  // A cached list can miss even a very recent external edit. Reuse only a direct
  // read from this call, and only if no other write to this show intervened.
  const onTurn = <T>(
    found: Found,
    readAt: number,
    fn: (media: Media) => Promise<T>,
    read = (id: number) => client.getMedia(id),
  ): Promise<T> =>
    inTurn(found.media.id, readAt, async (stale) => fn(stale || !found.fresh ? await read(found.media.id) : found.media));

  /** Refuses an episode count (a manga's chapter count) past a show's last, naming the show. */
  const checkEpisodes = (media: Media, progress: number | undefined, language: TitleLanguage) => {
    const last = total(media);
    if (progress === undefined || last == null || progress <= last) return;
    throw new PastLast(`${displayTitle(media.title, language)} has ${last} ${unit(media, last)}, so ${progress} is past the last one.`, media);
  };

  /**
   * A name that matched only allowing for a typo may not be the show the user meant, so moving a
   * completed show back to watching on one waits for its ID. A name that matches, an ID, or a
   * rewatch (status REPEATING) writes at once.
   */
  const checkRewind = (
    found: Found,
    media: Media,
    plan: { status?: ListStatus; progress?: number; progressVolumes?: number },
    language: TitleLanguage,
  ) => {
    if (!found.loose || media.mediaListEntry?.status !== "COMPLETED" || plan.status !== "CURRENT") return;
    const manga = typeOf(media) === "MANGA";
    // Volumes alone (a manga's) say which volume, not which chapter.
    const where = plan.progress === undefined ? `volume ${plan.progressVolumes}` : `${unit(media, 1)} ${plan.progress}`;
    throw new Error(
      `${displayTitle(media.title, language)} is completed, and ${where} would move it back to ${statusLabel("CURRENT", media)}. The name matched it only allowing for a typo: check it's the ${manga ? "manga" : "show"} the user meant, and if so, call again with its ID (${media.id}). For a ${manga ? "reread" : "rewatch"}, set the status to REPEATING.`,
    );
  };

  server.registerTool(
    "add_to_list",
    {
      title: "Add to list",
      description:
        "Add an anime (or a manga, with type) to the user's list (plan to watch by default). If it is already on the list, nothing changes; use set_status to move it." + BY_NAME,
      inputSchema: SCHEMAS.add_to_list,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    safe("add_to_list", async ({ anime, type, status, private: hide, timeZone }) => {
      const readAt = user.saves;
      const [viewer, resolved] = await Promise.all([viewerIn(timeZone), find(anime, "add", { type: namedType(type) })]);
      const { note } = resolved;
      return onTurn(resolved, readAt, async (media) => {
        if (media.mediaListEntry) {
          return text(
            `${note}Already on your list, unchanged: ${describeEntry(media, media.mediaListEntry, viewer)}${hide && !media.mediaListEntry.private ? ". To make it private, call update_shows with private: true." : ""}`,
          );
        }
        const plan = planStatus(media, null, status, today(viewer));
        const saved = await client.saveEntry({ mediaId: media.id, ...plan, private: hide });
        journal.record("add_to_list", [change(media, null, saved)]);
        return text(
          `${note}Added: ${entryThen(describeEntry(saved.media, saved, viewer), `${planDates(plan, viewer)}${completedNote(media, status, saved.progress)}${hide !== undefined && hide !== saved.private ? ` ${privacyKept(saved)}.` : ""}`)}`,
        );
      });
    }),
  );

  server.registerTool(
    "set_status",
    {
      title: "Set list status",
      description:
        "Change an anime's (or manga's) status on the user's list (watching, completed, dropped, ...). Adds it to the list if it isn't there yet. COMPLETED also sets progress to the last episode or chapter (when the count is known), so use it when the user finished a show or season or watched its finale." + BY_NAME,
      inputSchema: SCHEMAS.set_status,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    safe("set_status", async ({ anime, type, status, timeZone }) => {
      const readAt = user.saves;
      const [viewer, resolved] = await Promise.all([viewerIn(timeZone), find(anime, "status", { type: namedType(type) })]);
      const { note } = resolved;
      return onTurn(resolved, readAt, async (media) => {
        const entry = media.mediaListEntry;
        const plan = planStatus(media, entry, status, today(viewer));
        finishFromStart(viewer, plan, plan.startedAt ?? entry?.startedAt);
        const saved = await client.saveEntry({ mediaId: media.id, ...plan });
        journal.record("set_status", [change(media, entry, saved)]);
        const before = entry ? statusLabel(entry.status, media) : "not on list";
        const word = unit(media, 1);
        const again = typeOf(media) === "MANGA" ? "reread" : "rewatch";
        const reset =
          plan.progress === 0 && entry ? ` ${word[0]!.toUpperCase()}${word.slice(1)} count reset from ${entry.progress} to 0 for the ${again}.` : "";
        return text(
          `${note}${before} -> ${statusLabel(status as ListStatus, media)}: ${entryThen(describeEntry(saved.media, saved, viewer), `${reset}${planDates(plan, viewer)}${completedNote(media, status, saved.progress)}`)}`,
        );
      });
    }),
  );

  server.registerTool(
    "rate_anime",
    {
      title: "Rate anime",
      description:
        "Rate an anime (or manga) on the user's list. The score is always out of 10 (decimals like 7.5 allowed; 0 clears the rating), and AniList shows it in the user's own scoring format. Adds the show to the list if needed." + BY_NAME,
      inputSchema: SCHEMAS.rate_anime,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    safe("rate_anime", async ({ anime, type, score }) => {
      const scoreRaw = toRawScore(score);
      const readAt = user.saves;
      const [viewer, resolved] = await Promise.all([client.getViewer(), find(anime, "rate", { type: namedType(type) })]);
      const { note } = resolved;
      return onTurn(resolved, readAt, async (media) => {
        if (score === 0 && !media.mediaListEntry) {
          return text(`${note}${displayTitle(media.title, viewer.titleLanguage)} isn't on your list, so there's no rating to clear.`);
        }
        const saved = await client.saveEntry({ mediaId: media.id, scoreRaw });
        journal.record("rate_anime", [change(media, media.mediaListEntry, saved)]);
        const title = displayTitle(saved.media.title, viewer.titleLanguage);
        const rated = formatScore(saved.displayScore, viewer.scoreFormat);
        // Rating a show that isn't on the list adds it, in whatever status AniList gives it.
        return text(
          media.mediaListEntry
            ? `${note}Rated ${title}: ${rated}`
            : `${note}Added ${title} to your list as ${statusLabel(saved.status, saved.media)} and rated it ${rated}.`,
        );
      });
    }),
  );

  server.registerTool(
    "set_favorite",
    {
      title: "Set favorite",
      description:
        "Add an anime (or a manga, with type) to the user's AniList favorites, the shows on their profile, or with favorite: false take it out. Favorites are apart from the list: this doesn't add the show to the list or change its entry." +
        BY_NAME,
      inputSchema: SCHEMAS.set_favorite,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    safe("set_favorite", async ({ anime, type, favorite }) => {
      const readAt = user.saves;
      const named = namedType(type) ?? typeInName(anime);
      // Named like a rating (the season the user watched, else AniList's best match); taken out,
      // first as the one favorite the name matches, since only a favorite can be taken out.
      const favQuery = !favorite ? plainFavoriteQuery(anime) : undefined;
      let viewer: Viewer;
      let resolved: Found;
      if (favQuery) {
        const favReq = named
          ? client.getFavorites(named, FAVORITE_PAGES).then((r) => (named === "MANGA" ? { manga: r.media } : { anime: r.media }))
          : client.getBothFavorites(FAVORITE_PAGES);
        let fetched;
        [viewer, fetched] = await Promise.all([client.getViewer(), favReq]);
        resolved =
          (await amongBothFavorites(anime, favQuery, named, viewer.titleLanguage, fetched)) ??
          (await find(anime, "rate", { type: named, mediaOptions: { favoriteState: true } }));
      } else {
        [viewer, resolved] = await Promise.all([
          client.getViewer(),
          find(anime, "rate", { type: named, mediaOptions: { favoriteState: true } }),
        ]);
      }
      const { media, note } = resolved;
      const kind = typeOf(media);
      const title = displayTitle(media.title, viewer.titleLanguage);
      const noun = kind === "MANGA" ? "manga" : "anime";
      // On the show's turn, so two calls about it can't both toggle from the same state.
      return inTurn(media.id, readAt, async (stale) => {
        // AniList only toggles a favorite, so read whether it is one now, reusing a direct
        // getMedia read from this call only when no write to this show intervened.
        const state =
          !stale && resolved.fresh && media.isFavourite !== undefined && media.isFavouriteBlocked !== undefined
            ? { isFavorite: media.isFavourite, blocked: media.isFavouriteBlocked }
            : (await client.favoriteStates([media.id])).get(media.id);
        if (!state) throw new Error(`Nothing was changed. AniList didn't return ${title} [${media.id}].`);
        if (state.isFavorite === favorite) {
          return text(`${note}${title} is ${favorite ? "already" : "not"} one of your favorite ${noun}, so nothing changed.`);
        }
        if (favorite && state.blocked) throw new Error(`Nothing was changed. AniList doesn't let ${title} be a favorite.`);
        await client.toggleFavorite(media.id, kind);
        journal.record("set_favorite", [{ mediaId: media.id, type: kind, title: media.title, favorite: { before: state.isFavorite, after: favorite } }]);
        return text(`${note}${favorite ? `Added ${title} to` : `Took ${title} out of`} your favorite ${noun} on AniList.`);
      });
    }),
  );

  /** Gives the new episode (a manga's chapter) count from the current one, optionally with a note for the result. */
  type ProgressStep = (current: number, media: Media, language: TitleLanguage) => number | { episodes: number; note: string };

  /**
   * Changes a show's progress: its episode or chapter count with `next`, a manga's volume count
   * with `volumes`, or both.
   */
  const applyProgress = async (
    tool: string,
    input: string | number,
    timeZone: string | undefined,
    type: MediaType | undefined,
    next: ProgressStep | undefined,
    volumes?: number,
    /** The call passed `type` itself, rather than it being worked out from the units. */
    typed = type !== undefined,
    /** The call counted in `episodes` (set_progress), which a retry as a manga must give as chapters. */
    episodes = false,
  ) => {
    const readAt = user.saves;
    const [viewer, resolved] = await Promise.all([viewerIn(timeZone), find(input, "progress", { type })]);
    try {
      return await onTurn(resolved, readAt, (media) => saveProgress(tool, viewer, resolved, media, next, volumes));
    } catch (err) {
      // A name with no type, past an anime's end, may mean the manga the user is reading, even
      // with episodes given: chapters are easily passed as episodes.
      const past = pastLast(err);
      if (!past || typed || resolved.byId || typeof input !== "string") throw err;
      const hint = await mangaHint(client, input, past, viewer.titleLanguage, episodes);
      throw hint ? new Error(`${(err as Error).message}${hint}`) : err;
    }
  };

  /**
   * "latest": every episode that has aired, or every chapter of a manga AniList has a count for
   * (it counts a manga's chapters only once it has finished).
   */
  const caughtUp = (media: Media, current: number, language: TitleLanguage) => {
    if (typeOf(media) !== "MANGA") return caughtUpProgress(media, current, now(), language);
    if (media.chapters) return { episodes: media.chapters, note: " That's every chapter." };
    throw new Error(
      `Nothing was changed. AniList doesn't count the chapters of ${displayTitle(media.title, language)} until it has finished, so it can't tell which is the latest. Ask the user which chapter they're on, then call again with that number.`,
    );
  };

  /** Says when progress runs past what has aired. Saved anyway: AniList's schedule can lag, and some people watch early releases. */
  const airedNote = (media: Media, progress: number) => {
    // A manga has no airing schedule, and its chapter count is checked before saving.
    if (typeOf(media) === "MANGA") return "";
    // A show that hasn't premiered has aired nothing, even before AniList lists a schedule.
    const aired = airedEpisodes(media, now()) ?? (media.status === "NOT_YET_RELEASED" ? 0 : null);
    if (aired == null || progress <= aired) return "";
    return aired === 0
      ? " Note: AniList says it hasn't started airing yet."
      : ` Note: AniList says only ${aired} episode${aired === 1 ? " has" : "s have"} aired so far.`;
  };

  /** For a show set Completed: says when that's more episodes than have aired (#40). */
  const completedNote = (media: Media, status: ListStatus, progress: number) =>
    status !== "COMPLETED"
      ? ""
      : // Completing an unreleased show is worth flagging even when its episode count is unknown and progress stays 0.
        airedNote(media, media.status === "NOT_YET_RELEASED" ? Math.max(progress, 1) : progress);

  const saveProgress = async (
    tool: string,
    viewer: Viewer,
    resolved: Found,
    media: Media,
    next: ProgressStep | undefined,
    volumes: number | undefined,
  ) => {
    const { note } = resolved;
    const entry = media.mediaListEntry;
    const before = entry?.progress ?? 0;
    let plan: EntryPlan;
    let stepNote = "";
    try {
      if (next) {
        const step = next(before, media, viewer.titleLanguage);
        let episodes: number;
        ({ episodes, note: stepNote } = typeof step === "number" ? { episodes: step, note: "" } : step);
        checkEpisodes(media, episodes, viewer.titleLanguage);
        plan = planProgress(media, entry, episodes, today(viewer));
        checkRewind(resolved, media, plan, viewer.titleLanguage);
        // Volumes alongside chapters only set the count: the chapters settle the status.
        if (volumes !== undefined) plan.progressVolumes = planVolumes(media, entry, volumes, today(viewer)).progressVolumes;
      } else {
        plan = planVolumes(media, entry, volumes ?? 0, today(viewer));
        // Volumes alone can move a completed manga back to reading too.
        checkRewind(resolved, media, plan, viewer.titleLanguage);
      }
    } catch (err) {
      // Said with the show it matched, so the assistant can tell when it isn't the one meant.
      throw new Error(`Nothing was changed. ${note}${(err as Error).message.replace(/^Nothing was changed\. /, "")}`, { cause: err });
    }
    finishFromStart(viewer, plan, plan.startedAt ?? entry?.startedAt);
    const saved = await client.saveEntry({ mediaId: media.id, ...plan });
    journal.record(tool, [change(media, entry, saved)]);
    const statusNote = !entry
      ? ` Added to your list as ${statusLabel(saved.status, media)}.`
      : plan.status
        ? ` Status is now ${statusLabel(plan.status, media)} (was ${statusLabel(entry.status, media)}).`
        : "";
    const counts = [
      next && `${unit(media, 1)} ${before} -> ${saved.progress}`,
      volumes !== undefined && `volume ${entry?.progressVolumes ?? 0} -> ${saved.progressVolumes ?? 0}`,
    ]
      .filter(Boolean)
      .join(", ");
    return text(
      `${note}${displayTitle(saved.media.title, viewer.titleLanguage)}: ${counts}.${statusNote}${stepNote}${planDates(plan, viewer)}${airedNote(media, saved.progress)}\n${describeEntry(saved.media, saved, viewer)}`,
    );
  };

  server.registerTool(
    "mark_episodes_watched",
    {
      title: "Mark episodes watched",
      description:
        "Mark the next episode(s) of an anime as watched (or with type \"manga\", the next chapter(s) of a manga as read), counting up from the user's current progress. Finishing the last episode marks the show completed; watching something planned, paused or dropped moves it to watching. If the user finished the show or watched its finale, call set_status with COMPLETED instead." + BY_NAME,
      inputSchema: SCHEMAS.mark_episodes_watched,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    safe("mark_episodes_watched", async ({ anime, type, count, timeZone }) =>
      applyProgress("mark_episodes_watched", anime, timeZone, namedType(type), (current) => current + count),
    ),
  );

  server.registerTool(
    "set_progress",
    {
      title: "Set episode progress",
      description:
        "Set exactly how many episodes of an anime the user has watched (e.g. 'I'm on episode 7' -> 7), or \"latest\" when they say they're caught up, so you don't need to look up how many have aired. For a manga, set chapters and/or volumes instead ('I read chapter 74' -> chapters 74). Same completion rules as mark_episodes_watched." + BY_NAME,
      inputSchema: SCHEMAS.set_progress,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    safe("set_progress", async ({ anime, type, episodes, chapters, volumes, timeZone }) => {
      const kind = namedType(type, { episodes, chapters, volumes });
      const count = episodes ?? chapters;
      if (count === undefined && volumes === undefined) {
        throw new Error("Nothing was changed. Pass episodes (for an anime), or chapters or volumes (for a manga).");
      }
      const next: ProgressStep | undefined =
        count === undefined ? undefined : (current, media, language) => (count === "latest" ? caughtUp(media, current, language) : count);
      return applyProgress("set_progress", anime, timeZone, kind, next, volumes, type !== undefined, episodes !== undefined);
    }),
  );

  /** The custom lists an item names, in AniList's spelling. */
  const itemLists = async (viewer: Viewer, type: MediaType, u: Update, reread: () => Promise<Viewer>): Promise<{ add: string[]; remove: string[] }> => {
    const [add, remove] = await Promise.all(
      [u.addToLists, u.removeFromLists].map((names) => Promise.all((names ?? []).map((n) => ownCustomList(viewer, type, n, reread)))),
    );
    const both = add!.find((l) => remove!.includes(l));
    if (both) throw new Error(`"${both}" is in both addToLists and removeFromLists.`);
    return { add: [...new Set(add)], remove: [...new Set(remove)] };
  };
  type ItemLists = Awaited<ReturnType<typeof itemLists>>;

  /** What one update_shows item would write, worked out from the show's entry as it is now. */
  const planItem = (viewer: Viewer, found: Found, media: Media, u: Update, lists: ItemLists) => {
    const entry = media.mediaListEntry;
    // Clearing a score, note or date on a show that isn't on the list would only add it.
    const clearsOnly =
      u.status === undefined && u.episodes === undefined && u.watched === undefined && u.addNote === undefined && u.volumes === undefined &&
      (u.score ?? 0) === 0 && (u.notes ?? "") === "" && (u.startedAt ?? "clear") === "clear" && (u.completedAt ?? "clear") === "clear" &&
      !u.private && !lists.add.length && !u.rewatches;
    if (!entry && clearsOnly) {
      throw new Error(`${displayTitle(media.title, viewer.titleLanguage)} isn't on your list, so there's nothing to clear.`);
    }
    const current = entry?.progress ?? 0;
    const day = today(viewer);
    const setsLists = lists.add.length > 0 || lists.remove.length > 0;
    // Said with no status, for a show not on the list: one rewatched was finished some time ago,
    // so its dates stay unset; one only put on a custom list or hidden is planned, unless a date
    // the user gave says they finished or started it.
    const unsaid = u.status === undefined && u.episodes === undefined && u.watched === undefined && u.volumes === undefined;
    const bare = !entry && unsaid;
    // The same for one still planned: a show rewatched twice isn't.
    const plannedOnly = entry?.status === "PLANNING" && unsaid;
    const given = (date?: string) => date !== undefined && date !== "clear";
    const byDates: ListStatus = given(u.completedAt) ? "COMPLETED" : given(u.startedAt) ? "CURRENT" : "PLANNING";
    const implied: ListStatus | undefined =
      (bare || plannedOnly) && u.rewatches ? "COMPLETED" : bare && (setsLists || u.private) && (u.score === undefined || byDates !== "PLANNING") ? byDates : undefined;
    if (u.rewatches && media.status === "NOT_YET_RELEASED") {
      throw new Error(`${displayTitle(media.title, viewer.titleLanguage)} hasn't aired yet, so it can't have been rewatched. If the user means an earlier season, name it.`);
    }
    let progress: number | undefined;
    let stepNote = "";
    if (u.watched !== undefined) {
      // Starting a rewatch resets the count to 0, so the episodes watched count up from there.
      const resets = u.status === "REPEATING" && planStatus(media, entry, u.status, day).progress === 0;
      progress = (resets ? 0 : current) + u.watched;
    } else if (u.episodes === "latest") {
      ({ episodes: progress, note: stepNote } = caughtUp(media, current, viewer.titleLanguage));
    } else progress = u.episodes;
    checkEpisodes(media, progress, viewer.titleLanguage);
    const plan = planUpdate(media, entry, { progress, status: u.status ?? implied }, day);
    if (implied) {
      delete plan.startedAt;
      delete plan.completedAt;
    }
    if (u.rewatches !== undefined) plan.repeat = u.rewatches;
    if (u.volumes !== undefined) {
      const volumes = planVolumes(media, entry, u.volumes, day);
      // Alone, volumes move a planned manga to reading, as chapters would; otherwise the chapters and status settle it.
      if (progress === undefined && u.status === undefined) Object.assign(plan, volumes);
      else plan.progressVolumes = u.volumes;
    }
    if (u.status === undefined) checkRewind(found, media, plan, viewer.titleLanguage);
    // Dates the user gave replace the ones a status change would fill in, and existing ones too.
    const readDate = (text: string) => (text === "clear" ? NO_DATE : parseFuzzyDate(text, day, latest(viewer)));
    const dates = {
      ...(u.startedAt !== undefined && { startedAt: readDate(u.startedAt) }),
      ...(u.completedAt !== undefined && { completedAt: readDate(u.completedAt) }),
    };
    // "Finished it on the 2nd" with Completed: today would be a start date after the finish, so leave it unset.
    if (dates.completedAt && plan.startedAt && after(plan.startedAt, dates.completedAt)) delete plan.startedAt;
    finishFromStart(viewer, plan, dates.startedAt ?? plan.startedAt ?? entry?.startedAt);
    if (u.startedAt !== undefined || u.completedAt !== undefined) {
      checkDateOrder(
        dates.startedAt ?? plan.startedAt ?? entry?.startedAt,
        dates.completedAt ?? plan.completedAt ?? entry?.completedAt,
      );
    }
    const scoreRaw = u.score === undefined ? undefined : toRawScore(u.score);
    const oldNote = entry?.notes ?? "";
    const notes = u.addNote !== undefined ? (oldNote ? `${oldNote}\n${u.addNote}` : u.addNote) : u.notes;
    if (notes !== undefined && notes.length > NOTE_LIMIT) throw new Error(`The note would be over ${NOTE_LIMIT} characters.`);
    const onLists = customListsOf(entry);
    const customLists = setsLists ? [...new Set([...onLists, ...lists.add])].filter((l) => !lists.remove.includes(l)) : undefined;
    // Hidden from the status lists and off its last custom list, it would be on no list at all.
    const unhide = Boolean(customLists && !customLists.length && entry?.hiddenFromStatusLists);
    // Dates and a rewatch count the user gave are said with the change; only what was filled in is worth a note.
    const filled = { ...plan, ...(u.rewatches !== undefined && { repeat: undefined }), ...(u.startedAt !== undefined && { startedAt: undefined }), ...(u.completedAt !== undefined && { completedAt: undefined }) };
    return { media, entry, current, progress, stepNote, plan, dates, scoreRaw, notes, oldNote, filled, lists, customLists, unhide };
  };
  type ItemPlan = ReturnType<typeof planItem>;

  /** What an update changes, from the entry before and the entry after it (saved, or as it would be). */
  const describeChange = (
    viewer: Viewer,
    u: Update,
    p: ItemPlan,
    next: {
      status?: ListStatus;
      progress: number;
      progressVolumes?: number | null;
      score: string;
      /** The score before, when `score` isn't in the user's own format. */
      scoreBefore?: string;
      startedAt?: FuzzyDate | null;
      completedAt?: FuzzyDate | null;
      notes?: string | null;
      repeat?: number;
      private?: boolean | null;
      customLists?: ListEntry["customLists"];
    },
  ) => {
    const { media, entry, current } = p;
    const quoted = (names: string[]) => names.map((l) => `"${l}"`).join(", ");
    // From what AniList answered, not what was asked for: it drops a list it doesn't know.
    const on = customListsOf(next);
    const kept = (names: string[], there: boolean) => names.filter((l) => on.includes(l) === there);
    const { add, remove } = p.lists;
    const failed = [...kept(add, false), ...kept(remove, true)];
    return [
      entry?.status !== next.status &&
        `${entry ? statusLabel(entry.status, media) : "not on list"} -> ${next.status ? statusLabel(next.status, media) : "on list"}`,
      (p.progress !== undefined || current !== next.progress) && `${unit(media, 1)} ${current} -> ${next.progress}`,
      (u.volumes !== undefined || (p.plan.progressVolumes ?? entry?.progressVolumes ?? 0) !== (entry?.progressVolumes ?? 0)) &&
        `volume ${entry?.progressVolumes ?? 0} -> ${next.progressVolumes ?? 0}`,
      u.score !== undefined && `score ${next.scoreBefore ?? formatScore(entry?.displayScore ?? 0, viewer.scoreFormat)} -> ${next.score}`,
      u.startedAt !== undefined && `start date ${showDate(entry?.startedAt)} -> ${showDate(next.startedAt)}`,
      u.completedAt !== undefined && `finish date ${showDate(entry?.completedAt)} -> ${showDate(next.completedAt)}`,
      u.rewatches !== undefined && `${typeOf(media) === "MANGA" ? "rereads" : "rewatches"} ${entry?.repeat ?? 0} -> ${next.repeat ?? 0}`,
      u.private !== undefined &&
        (u.private !== next.private
          ? privacyKept(next)
          : Boolean(entry?.private) === Boolean(next.private) ? (next.private ? "already private" : "already not private") : next.private ? "now private" : "no longer private"),
      kept(add, true).length > 0 && `on custom list ${quoted(kept(add, true))}`,
      kept(remove, false).length > 0 && `off custom list ${quoted(kept(remove, false))}`,
      p.unhide && `shown under ${statusLabel(next.status ?? entry!.status, media)} again, as it was hidden there and is on no other list`,
      failed.length > 0 && `AniList didn't change custom list ${quoted(failed)}`,
      p.notes !== undefined && (next.notes ? `note is now ${quoteNote(next.notes)}` : p.oldNote ? "note removed" : "no note"),
    ]
      .filter(Boolean)
      .join(", ");
  };

  /** One update_shows item, on its show's turn: a line for the result and the change for undo. */
  const saveUpdate = async (viewer: Viewer, resolved: Found, media: Media, u: Update, lists: ItemLists) => {
    const p = planItem(viewer, resolved, media, u, lists);
    const saved = await client.saveEntry({
      mediaId: media.id,
      ...p.plan,
      ...p.dates,
      scoreRaw: p.scoreRaw,
      notes: p.notes,
      private: u.private,
      customLists: p.customLists,
      hiddenFromStatusLists: p.unhide ? false : undefined,
    });
    const parts = describeChange(viewer, u, p, { ...saved, score: formatScore(saved.displayScore, viewer.scoreFormat) });
    const title = displayTitle(saved.media.title, viewer.titleLanguage);
    return {
      line: `${resolved.note}${title}: ${parts || "no change"}.${p.stepNote}${describePlanDates(p.filled)}${airedNote(media, saved.progress)}\n${describeEntry(saved.media, saved, viewer)}`,
      change: change(media, p.entry, saved),
      filled: Boolean(p.filled.startedAt || p.filled.completedAt),
    };
  };

  /** One update_shows item in a dry run: what it would change, saving nothing. */
  const previewUpdate = (viewer: Viewer, resolved: Found, u: Update, lists: ItemLists) => {
    const { media } = resolved;
    const p = planItem(viewer, resolved, media, u, lists);
    const progress = p.plan.progress ?? p.current;
    const parts = describeChange(viewer, u, p, {
      status: p.plan.status ?? p.entry?.status,
      progress,
      progressVolumes: p.plan.progressVolumes ?? p.entry?.progressVolumes,
      // Out of 10 on both sides: AniList puts it in the user's format only once saved.
      score: u.score ? `${u.score}/10` : "unrated",
      scoreBefore: p.entry?.score ? `${p.entry.score}/10` : "unrated",
      startedAt: p.dates.startedAt ?? p.plan.startedAt ?? p.entry?.startedAt,
      completedAt: p.dates.completedAt ?? p.plan.completedAt ?? p.entry?.completedAt,
      notes: p.notes ?? p.oldNote,
      repeat: p.plan.repeat ?? p.entry?.repeat,
      private: u.private ?? p.entry?.private,
      customLists: (p.customLists ?? []).map((name) => ({ name, enabled: true })),
    });
    const title = displayTitle(media.title, viewer.titleLanguage);
    return `${resolved.note}${title}: ${parts || "no change"}.${p.stepNote}${describePlanDates(p.filled)}${airedNote(media, progress)}\n${describeEntry(media, p.entry, viewer)}`;
  };

  server.registerTool(
    "update_shows",
    {
      title: "Update shows",
      description:
        "Make several list changes in one call: to several shows (\"watched eps 3-5 of JJK and the Dandadan finale\") or several things about one show (\"finished Frieren, 9/10\"). Also the only way to set or correct start and finish dates (\"I actually finished it last March\"), to write the user's private notes on a show, to put shows on their custom lists or take them off, to make an entry private, and to set how often they rewatched one. Each update names a show plus any of status, episodes (chapters and volumes, for a manga), watched, score, dates, notes, private, addToLists, removeFromLists and rewatches, with the same rules as set_status, set_progress, mark_episodes_watched and rate_anime. Updates that are ambiguous or fail are listed with the reason, and the rest are still saved. For adding many shows (an import), pass addOnly, and dryRun first to check what each name matches." +
        BY_NAME,
      inputSchema: SCHEMAS.update_shows,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    safe("update_shows", async ({ updates, addOnly, dryRun, timeZone }) => {
      if (!dryRun && updates.length > UPDATE_LIMIT) {
        throw new Error(
          `Up to ${UPDATE_LIMIT} updates are saved per call (${DRY_RUN_LIMIT} with dryRun, which saves nothing); split them across calls.`,
        );
      }
      const readAt = user.saves;
      const viewer = await viewerIn(timeZone);
      const batch = updates.length > 1;
      const sources: Record<MediaType, AnimeSource> = {
        ANIME: memo(clientSource(client, {}, "ANIME", batch)),
        MANGA: memo(clientSource(client, {}, "MANGA", batch)),
      };
      // A form for one show only: in a batch, the names that need a choice come back together
      // for the assistant to ask about at once, rather than each stopping the call to ask.
      const askUser = updates.length === 1 && !dryRun ? ask : undefined;
      // A link is its ID; one of the other type than the update names stays as it is, for target to refuse.
      updates = updates.map((u) => {
        const link = typeof u.anime === "string" ? ANILIST_LINK.exec(u.anime.trim()) : null;
        const linked = link?.[1]!.toLowerCase();
        return link && (!u.type || u.type === linked) ? { ...u, anime: Number(link[2]), type: linked as TypeArg } : u;
      });
      // Shows given by ID, fetched together: one request rather than one each.
      const ids = [...new Set(updates.map((u) => u.anime).filter((a): a is number => typeof a === "number"))];
      // If that fails, each show is looked up on its own and reports its own error.
      const fetched = ids.length > 1 ? await client.getMany(ids).catch(() => []) : [];
      const byId = new Map(fetched.map((m) => [m.id, m]));
      // Shows read again before saving (see `onTurn`), fetched together too when batching.
      // If that fails, each show is read on its own, so one failed request doesn't fail them all.
      const reread = batch
        ? batched(50, async (ids: number[]) => {
            const shows = new Map((await client.getMany(ids).catch(() => [])).map((m) => [m.id, m]));
            return ids.map((id) => shows.get(id));
          })
        : undefined;
      const read = async (id: number) => (reread ? await reread(id) : undefined) ?? client.getMedia(id);
      const settings = rereadViewer();
      // In the order they were saved, so undo can take them back newest first.
      const changes: EntryChange[] = [];
      type ItemResult = { line: string; change?: EntryChange; filled?: boolean; kept?: boolean; ok?: boolean; limited?: { label: string; waitMs: number } };
      const results = await Promise.all(
        updates.map(async (u): Promise<ItemResult> => {
          const label = typeof u.anime === "number" ? `ID ${u.anime}` : `"${u.anime}"`;
          const name = u.anime;
          const typed = u.type !== undefined;
          // Before chapters are folded into episodes below.
          const gaveEpisodes = u.episodes !== undefined;
          let foundById = typeof name !== "string";
          try {
            // A name that says manga ("chainsaw man manga") is looked up on the manga side too.
            const kind = namedType(u.type, u) ?? typeInName(u.anime);
            // A manga's chapters count as its episodes do from here on.
            if (u.chapters !== undefined) u = { ...u, episodes: u.chapters };
            if (u.episodes !== undefined && u.watched !== undefined) {
              throw new Error(`Give ${kind === "MANGA" ? "chapters" : "episodes"} or watched, not both.`);
            }
            const counts = u.episodes !== undefined || u.watched !== undefined || u.volumes !== undefined;
            // A show added with no status or episodes: completed if it has a finish date, watching
            // if it has a start date, else plan to watch, as with add_to_list.
            // One already rewatched is completed (see planItem).
            if (addOnly && u.status === undefined && !counts && !u.rewatches) {
              u = { ...u, status: u.completedAt ? "COMPLETED" : u.startedAt ? "CURRENT" : "PLANNING" };
            }
            if (u.notes !== undefined && u.addNote !== undefined) throw new Error("Give notes or addNote, not both.");
            const dated = u.startedAt !== undefined || u.completedAt !== undefined;
            const noted = u.notes !== undefined || u.addNote !== undefined;
            const filed = u.private !== undefined || u.addToLists !== undefined || u.removeFromLists !== undefined || u.rewatches !== undefined;
            if (!counts && !dated && !noted && !filed && u.status === undefined && u.score === undefined) {
              throw new Error("Nothing to change: give status, episodes, watched, score, a date, a note, private, a custom list or rewatches.");
            }
            // Adding means season 1 and all of AniList, like add_to_list. A rewatch is of a show
            // already on the list, never the next season (#35). A rewatch count, like a rating, is of
            // one watched, not the season still planned; so are private and custom lists, with a note or not.
            // A count of 0 says nothing of the kind, and may only be filled in.
            const intent: Intent = addOnly
              ? "add"
              : u.rewatches
                ? "rate"
                : counts && u.status !== "REPEATING"
                  ? "progress"
                  : u.status || (!filed && (dated || noted))
                    ? "status"
                    : "rate";
            const known = typeof u.anime === "number" ? byId.get(u.anime) : undefined;
            if (known) checkType(known, kind, viewer.titleLanguage);
            const resolved: Found = known
              ? { media: known, note: "", fresh: true }
              : await target(client, u.anime, intent, { metrics, source: sources[kind ?? "ANIME"], changes: false, ask: askUser, type: kind });
            foundById ||= Boolean(resolved.byId);
            const lists = await itemLists(viewer, typeOf(resolved.media), u, settings);
            const kept = (media: Media) => ({
              line: `${resolved.note}Already on your list, unchanged: ${describeEntry(media, media.mediaListEntry, viewer)}`,
              kept: true,
            });
            if (dryRun) {
              if (addOnly && resolved.media.mediaListEntry) return kept(resolved.media);
              return { line: previewUpdate(viewer, resolved, u, lists), ok: true };
            }
            return await onTurn(
              resolved,
              readAt,
              async (media) => {
                if (addOnly && media.mediaListEntry) return kept(media);
                const result = await saveUpdate(viewer, resolved, media, u, lists);
                changes.push(result.change);
                return { ...result, ok: true };
              },
              read,
            );
          } catch (err) {
            // Said once for all of them below, with when to try them again.
            if (err instanceof RateLimitError) return { line: "", limited: { label, waitMs: err.waitMs } };
            const past = pastLast(err);
            // As with set_progress: a name with no type, past an anime's end, may mean the manga.
            const hint =
              past && !typed && !foundById && typeof name === "string"
                ? await mangaHint(client, name, past, viewer.titleLanguage, gaveEpisodes, sources.MANGA)
                : "";
            const message = (err as Error).message.replace(/^Nothing was changed\. /, "") + hint;
            // A write AniList may have saved before failing isn't known to be unchanged.
            return { line: `${/may or may not have been saved/.test(message) ? "Not confirmed" : "Not changed"}: ${label}: ${message}` };
          }
        }),
      );
      // Said once for the whole batch, not on every line.
      const utc = zoneUnknown(viewer) && results.some((r) => r.filled) ? `\n${UTC_NOTE.trim()}` : "";
      // A long import has more names than AniList answers in a minute: the ones left are named together.
      const limited = results.flatMap((r) => r.limited ?? []);
      const later = limited.length
        ? [
            `Not ${dryRun ? "checked" : "changed"}, as AniList's rate limit is used up for now: ${limited.map((l) => l.label).join(", ")}. Call again with just ${limited.length === 1 ? "this one" : `these ${limited.length}`} in ${Math.ceil(Math.max(...limited.map((l) => l.waitMs)) / 1000)} seconds.`,
          ]
        : [];
      const body = [...results.filter((r) => !r.limited).map((r) => r.line), ...later].join("\n") + utc;
      const done = results.filter((r) => r.ok).length;
      const kept = results.filter((r) => r.kept).length;
      const failed = results.length - done - kept - limited.length;
      const keptNote = kept ? `; ${kept} already on your list, left unchanged` : "";
      if (dryRun) {
        const header = `Dry run, nothing was saved: ${done} of ${results.length} updates would be saved${keptNote}${failed ? `; ${failed} can't be` : ""}${limited.length ? `; ${limited.length} not checked yet` : ""}.`;
        const next = done
          ? `\nTo save exactly these matches, call again without dryRun${addOnly ? " but still with addOnly" : ""}, passing the ID (the number in brackets) of each show that would be saved.`
          : "";
        return text(`${header}\n${body}${next}`);
      }
      journal.record("update_shows", changes);
      if (done === 0 && failed + limited.length > 0) return { ...text(body), isError: true };
      return text(failed || kept || limited.length ? `Saved ${done} of ${results.length} updates${keptNote}.\n${body}` : body);
    }),
  );

  const { pendingRemovals } = user;
  const removalState = (entry: ListEntry) => JSON.stringify([entry.id, snapshot(entry)]);
  const removeTool = server.registerTool(
    "remove_from_list",
    {
      title: "Remove from list",
      description: `${REMOVE_DESCRIPTION} The first call only shows the entry; call again with confirmed: true to remove it.${BY_NAME}`,
      inputSchema: SCHEMAS.remove_from_list,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    safe("remove_from_list", async ({ anime, type, confirmed }) => {
      const readAt = user.saves;
      const [viewer, resolved] = await Promise.all([
        client.getViewer(),
        find(anime, "remove", { type: namedType(type) }),
      ]);
      const { note } = resolved;
      return onTurn(resolved, readAt, async (media) => {
        const title = displayTitle(media.title, viewer.titleLanguage);
        const entry = media.mediaListEntry;
        const shown = pendingRemovals.get(media.id);
        pendingRemovals.delete(media.id); // a confirmation is used once
        if (!entry) return text(`${title} isn't on your list.`);
        // A deletion goes ahead only once the entry has been put in front of the user or the
        // assistant: in a dialog, or by an earlier call, unchanged since and not long ago.
        const state = removalState(entry);
        const line = describeEntry(media, entry, viewer).replace(/^\[\d+\] /, "");
        if (!(confirmed && shown && shown.entry === state && now() < shown.expires)) {
          const answer = canAsk()
            ? await ask({
                message: `Remove ${title} from your AniList list? ${line}. Its progress, score, dates and notes go with it.`,
                requestedSchema: {
                  type: "object",
                  properties: { confirm: { type: "boolean", title: `Remove ${title}`, default: true } },
                  required: [],
                },
              })
            : null;
          if (answer?.action === "decline" || (answer?.action === "accept" && answer.content?.confirm === false)) {
            return text(`${note}Not removed: the user chose to keep ${title}.`);
          }
          // No dialog, or one closed without an answer (some clients can't show one, and
          // claude -p closes every one): the assistant confirms with a second call.
          if (answer?.action !== "accept") {
            for (const [id, p] of pendingRemovals) if (p.expires <= now()) pendingRemovals.delete(id);
            pendingRemovals.set(media.id, { entry: state, expires: now() + CONFIRM_REMOVAL_MS });
            const changed =
              confirmed && shown && shown.entry !== state ? "It changed since it was last shown, so it wasn't removed. " : "";
            return text(
              `${note}Not removed yet. ${changed}${line}; removing it deletes its progress, score, dates and notes. If this is the show the user asked to remove, call again with confirmed: true; if you're not sure, ask them first.`,
            );
          }
          // The dialog authorized only the entry the user saw, even if they answered immediately.
          const current = (await client.getMedia(media.id)).mediaListEntry;
          if (!current) return text(`${note}${title} isn't on your list any more.`);
          if (removalState(current) !== state) {
            return text(`${note}Not removed: ${title} changed while the dialog was open. Call remove_from_list again to confirm the updated entry.`);
          }
        }
        const deleted = await client.deleteEntry(entry.id);
        if (deleted) journal.record("remove_from_list", [change(media, entry, null)]);
        return text(`${note}${deleted ? `Removed ${title} from your list.` : `AniList did not delete ${title}.`}`);
      });
    }),
  );
  // Clients that show forms confirm deletions themselves: no need for the assistant to ask too.
  server.server.oninitialized = () => {
    if (canAsk()) {
      removeTool.update({
        description: `${REMOVE_DESCRIPTION} The user confirms in a dialog the tool shows them, so don't ask them first.${BY_NAME}`,
      });
    }
  };

  server.registerTool(
    "undo",
    {
      title: "Undo",
      description:
        "Undo the latest change(s) AniConnect made to the user's list, newest first, restoring each show exactly as it was: a removed show comes back with its progress, score, dates and notes, a newly added one is removed again, and a favorite added or taken out goes back. Shows changed since on anilist.co are left alone. AniList's activity feed keeps its posts about the undone change.",
      inputSchema: SCHEMAS.undo,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    safe("undo", async ({ count }) => {
      // One undo at a time, so a second one starts from the list the first left behind.
      const run = user.undoing.then(() => undoLatest(count));
      user.undoing = run.catch(() => {});
      return run;
    }),
  );

  const undoLatest = async (count: number) => {
    if (journal.size === 0 && journal.persistent) return text("Nothing to undo in the saved history.");
    if (journal.size === 0) return text("Nothing to undo: AniConnect hasn't changed the list since it started.");
    const viewer = await client.getViewer();
    // Writes that finish after this, while the undo reads the entries, make it read that show again.
    const readAt = user.saves;
    const groups = journal.latest(count);
    const body = await undoGroups(client, journal, groups, viewer, (id, fn) => inTurn(id, readAt, fn));
    const what =
      groups.length === 1 ? `the last change (${groups[0]!.tool})` : `the last ${groups.length} changes (${groups.map((g) => g.tool).join(", ")})`;
    const short = groups.length < count ? ` Only ${groups.length} could be undone; that's every available change.` : "";
    return text(`Undid ${what}:${short}\n${body}`);
  };

  return server;
}
