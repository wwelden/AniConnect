/**
 * What the user likes, from the ratings, drops and rewatches on their list, and the picks made
 * from it (search_anime's `personalized`, search_my_list's `report: "taste"`).
 *
 * A liking is measured against the user's own average: someone who rates everything 8 doesn't
 * like every genre, only the ones they rate above 8.
 */
import { typeOf, type AniListClient, type ListItem, type Media, type MediaType, type Recommendation, type TagName, type TagRank, type Viewer } from "./anilist";
import { checkTags } from "./browse";
import { describeEntry, displayTitle, normalize } from "./logic";

/** Where the average that picks out loved shows starts before the user's ratings move it: about AniList's, out of 10. */
const PRIOR_MEAN = 7;
/** How many ratings that start counts for. */
const PRIOR_RATINGS = 5;
/** How many neutral titles a genre or tag starts with, so two high ratings don't make a favorite. */
const NEUTRAL_TITLES = 5;
/** A dropped show with no rating, against the average. */
const DROPPED = -2;
/** How relevant (0-100) a tag must be to a show to say something about it. */
const TAG_RANK = 50;
/** Tags about how a show is made or cast rather than what it's about. */
const NOT_TASTE = /^(Technical|Cast-Main Cast|Sexual Content)/;

export interface Affinity {
  name: string;
  /** Titles with it the user has started. */
  count: number;
  rated: number;
  /** Their mean rating out of 10, or null when none is rated. */
  mean: number | null;
  dropped: number;
  /** How far above (or below) the user's average it sits, eased toward 0 when there's little to go on. */
  value: number;
}

export interface Taste {
  /** Most liked first. */
  genres: Affinity[];
  tags: Affinity[];
  rated: number;
  mean: number | null;
}

/**
 * What each title says: how far above the user's average it is; undefined for one not started. For
 * a taste that's their own average, so someone who rates everything alike likes nothing more. With
 * `absolute`, it starts from AniList's, so a few high ratings are still shows they liked.
 */
function evidence(entries: ListItem[], absolute = false): { of: (e: ListItem) => number | undefined; rated: number; mean: number | null } {
  const scores = entries.filter((e) => e.score > 0 && e.status !== "PLANNING").map((e) => e.score);
  const sum = scores.reduce((n, s) => n + s, 0);
  const center = absolute || !scores.length ? (sum + PRIOR_MEAN * PRIOR_RATINGS) / (scores.length + PRIOR_RATINGS) : sum / scores.length;
  // Finishing a show says something for someone who doesn't rate, and next to nothing beside ratings.
  const finish = (0.5 * PRIOR_RATINGS) / (PRIOR_RATINGS + scores.length);
  return {
    rated: scores.length,
    mean: scores.length ? sum / scores.length : null,
    of(e) {
      if (e.status === "PLANNING") return undefined;
      const again = e.repeat || e.status === "REPEATING" ? 0.5 : 0;
      if (e.score > 0) return Math.min(e.score - center + again, e.status === "DROPPED" ? -1 : Number.POSITIVE_INFINITY);
      if (e.status === "DROPPED") return DROPPED;
      return (e.status === "COMPLETED" || e.status === "REPEATING" ? finish : e.status === "CURRENT" ? finish / 2 : 0) + again;
    },
  };
}

/** The user's genres, and with `tags` (each title's, see AniListClient.myTags) the tags they like. */
export function tasteOf(entries: ListItem[], tags?: Map<number, TagRank[]>, known: TagName[] = []): Taste {
  const { of, rated, mean } = evidence(entries);
  const eligible = new Set(known.filter((t) => !t.isAdult && !NOT_TASTE.test(t.category ?? "")).map((t) => t.name));
  type Tally = { count: number; rated: number; sum: number; dropped: number; weight: number; value: number };
  const [genres, liked] = [new Map<string, Tally>(), new Map<string, Tally>()];
  const add = (to: Map<string, Tally>, name: string, e: ListItem, value: number, weight: number) => {
    const t = to.get(name) ?? { count: 0, rated: 0, sum: 0, dropped: 0, weight: 0, value: 0 };
    to.set(name, {
      count: t.count + 1,
      rated: t.rated + (e.score > 0 ? 1 : 0),
      sum: t.sum + e.score,
      dropped: t.dropped + (e.status === "DROPPED" ? 1 : 0),
      weight: t.weight + weight,
      value: t.value + value * weight,
    });
  };
  for (const e of entries) {
    const value = of(e);
    if (value === undefined) continue;
    for (const genre of e.media.genres ?? []) add(genres, genre, e, value, 1);
    for (const tag of tags?.get(e.media.id) ?? []) {
      if ((tag.rank ?? 0) >= TAG_RANK && eligible.has(tag.name)) add(liked, tag.name, e, value, tag.rank! / 100);
    }
  }
  const ranked = (tallies: Map<string, Tally>): Affinity[] =>
    [...tallies]
      .map(([name, t]) => ({
        name,
        count: t.count,
        rated: t.rated,
        mean: t.rated ? t.sum / t.rated : null,
        dropped: t.dropped,
        value: t.value / (t.weight + NEUTRAL_TITLES),
      }))
      .sort((a, b) => b.value - a.value || b.count - a.count || a.name.localeCompare(b.name));
  return { genres: ranked(genres), tags: ranked(liked), rated, mean };
}

/** Closer to the user's average than this is about average. */
const ABOUT_AVERAGE = 0.1;
/** A tag needs this many titles before the report names it. */
const TAG_TITLES = 3;

const signed = (n: number) => `${n > 0 ? "+" : n < 0 ? "-" : ""}${Math.abs(n).toFixed(1)}`;

/** search_my_list's `report: "taste"`. */
export async function tasteReport(client: AniListClient, viewer: Viewer, type: MediaType): Promise<string> {
  const entries = await client.getMyList(undefined, type);
  const started = entries.some((e) => e.status !== "PLANNING");
  if (!started) return "No genre history yet. Rate or start a title to build your taste profile.";
  // Tags add to the answer, so it's given without them when they can't be read.
  const [tags, known] = await Promise.all([client.myTags(type), client.tagList()]).catch(() => [undefined, undefined]);
  const taste = tasteOf(entries, tags, known);
  const label = type === "MANGA" ? "manga" : "anime";
  const lines = [
    taste.mean === null
      ? `Your ${label} taste, from what you finished and dropped, as nothing is rated yet.`
      : `Your ${label} taste, from ${taste.rated} rating${taste.rated === 1 ? "" : "s"} (average ${taste.mean.toFixed(1)}/10), drops and rewatches.`,
    "Genre preferences against your own average, eased toward it where there's little to go on, most liked first:",
  ];
  for (const g of taste.genres) {
    const where = g.value >= ABOUT_AVERAGE ? "above your average" : g.value <= -ABOUT_AVERAGE ? "below your average" : "about your average";
    lines.push(
      `${g.name} · ${where} (${signed(g.value)}) · ${g.count} title${g.count === 1 ? "" : "s"}, ${g.rated} rated${g.mean === null ? "" : ` (${g.mean.toFixed(1)}/10)`}, ${g.dropped} dropped`,
    );
  }
  const common = taste.tags.filter((t) => t.count >= TAG_TITLES);
  const names = (list: Affinity[]) => list.map((t) => `${t.name} (${signed(t.value)}, ${t.count} titles)`).join(", ");
  const most = common.filter((t) => t.value >= ABOUT_AVERAGE).slice(0, 10);
  const least = common.filter((t) => t.value <= -ABOUT_AVERAGE).slice(-6).reverse();
  if (most.length) lines.push(`Tags you like most: ${names(most)}`);
  if (least.length) lines.push(`Tags you like least: ${names(least)}`);
  if (!tags) lines.push("Tags are left out: AniList didn't answer for them. Try again in a minute.");
  return lines.join("\n");
}

/** How many of the user's best-loved shows' recommendations picks draws on: one request. */
const LOVED = 10;
/**
 * How much AniList's score counts beside the user's taste. Checked on 12 public lists with a
 * quarter of each hidden (2026-12-22): it predicts how people rate better than their genres and
 * tags do (rank correlation 0.58 against 0.34), and the two weighed like this reach 0.57.
 */
const SCORE_WEIGHT = 1.5;
/** With this many ratings, the user's taste counts in full; with fewer, in proportion. */
const ENOUGH_RATINGS = 20;

/** Words that start what a title says about which part of a show it is. */
const PART = /^(season|part|cour|final|movie|film|ova|specials?|\d+(st|nd|rd|th)|ii|iii|iv)$/;

/** A show's own titles without their subtitle or season: "Kaguya-sama: Love is War -Ultra Romantic-" is "kaguya sama". */
function showNames(m: Media): string[] {
  return [m.title.romaji, m.title.english].filter((t): t is string => Boolean(t)).map((t) => {
    const words = normalize(t.split(/: | [-–] /)[0]!).split(" ");
    const part = words.findIndex((w, i) => i > 0 && PART.test(w));
    return (part < 0 ? words : words.slice(0, part)).join(" ");
  });
}

const related = (m: Media) =>
  new Set((m.relations?.edges ?? []).filter((e) => e.relationType !== "CHARACTER" && e.relationType !== "OTHER").map((e) => e.node.id));

interface ShowKey {
  id: number;
  related: Set<number>;
  names: string[];
}

function showKey(m: Media): ShowKey {
  return {
    id: m.id,
    related: related(m),
    names: showNames(m).filter(Boolean),
  };
}

function begins(x: string, y: string): boolean {
  return x.includes(" ") && y.startsWith(`${x} `);
}

function sameShowKey(a: ShowKey, b: ShowKey): boolean {
  if (a.related.has(b.id) || b.related.has(a.id)) return true;
  const [small, big] = a.related.size <= b.related.size ? [a.related, b.related] : [b.related, a.related];
  for (const id of small) {
    if (big.has(id)) return true;
  }
  for (const x of a.names) {
    for (const y of b.names) {
      if (x === y || begins(x, y) || begins(y, x)) return true;
    }
  }
  return false;
}

/**
 * Whether two titles are parts of one show, for recommending only one: AniList relates them, to each
 * other or to the same third title, or one's name is the other's or how it begins. Titles that only
 * start alike aren't ("Kimi no Na wa." and "Kimi no Suizou wo Tabetai").
 */
export function sameShow(a: Media, b: Media): boolean {
  return sameShowKey(showKey(a), showKey(b));
}

/** The shows the user likes most, one of each franchise: their best rated, else the last they finished. */
function bestLoved(entries: ListItem[]): { entry: ListItem; weight: number }[] {
  const { of, rated } = evidence(entries, true);
  const finished = (e: ListItem) => (e.completedAt?.year ?? 0) * 10000 + (e.completedAt?.month ?? 0) * 100 + (e.completedAt?.day ?? 0);
  const liked = entries
    .filter((e) => e.status !== "DROPPED" && (of(e) ?? 0) > 0 && (!rated || e.score > 0))
    .map((entry) => ({ entry, weight: of(entry)! }))
    .sort((a, b) => b.weight - a.weight || finished(b.entry) - finished(a.entry) || a.entry.media.id - b.entry.media.id);
  const loved: typeof liked = [];
  const lovedKeys: ShowKey[] = [];
  for (const l of liked) {
    if (loved.length >= LOVED) break;
    const key = showKey(l.entry.media);
    if (!lovedKeys.some((o) => sameShowKey(o, key))) {
      loved.push(l);
      lovedKeys.push(key);
    }
  }
  return loved;
}

/** Each number as how many standard deviations it is from the mean, so different measures can be added up. */
function standardized(values: number[]): number[] {
  const mean = values.reduce((n, v) => n + v, 0) / values.length;
  const sd = Math.sqrt(values.reduce((n, v) => n + (v - mean) ** 2, 0) / values.length);
  return values.map((v) => (sd > 1e-9 ? (v - mean) / sd : 0));
}

/** A show that could be picked, and the user's shows whose fans recommend it. */
interface Candidate {
  media: Media;
  fans: { entry: ListItem; strength: number }[];
}

/**
 * search_anime's `personalized`: shows not on the user's list, from what AniList users recommend
 * after the ones they love and from popular shows of a genre they like, ranked by those
 * recommendations, by how the show fits their taste, and by its AniList score.
 */
export async function picks(
  client: AniListClient,
  viewer: Viewer,
  type: MediaType,
  limit: number,
  genres?: string[],
  exclude?: { genres: string[]; tags: string[] },
): Promise<string> {
  const list = await client.getMyList(undefined, type);
  const started = list.some((e) => e.status !== "PLANNING");
  const loved = bestLoved(list);
  const favorite = tasteOf(list).genres.find((g) => g.value > 0 && !exclude?.genres.includes(g.name));
  const cached = client.cachedTags();
  let excludedTags = exclude?.tags ?? [];
  if (cached) excludedTags = checkTags(excludedTags, cached, viewer.displayAdultContent);
  const [tags, recommended, browsed] = await Promise.all([
    // Both add to the picks, which go on without them if they can't be read.
    started ? client.myTags(type).catch(() => undefined) : undefined,
    loved.length ? client.recommendedAfter(loved.map((l) => l.entry.media.id), type).catch(() => undefined) : undefined,
    client.browseAnime(
      {
        type,
        genres: genres ?? (favorite && [favorite.name]),
        sort: "POPULARITY_DESC",
        onList: false,
        excludeGenres: exclude?.genres.length ? exclude.genres : undefined,
        excludeTags: excludedTags.length ? excludedTags : undefined,
        isAdult: viewer.displayAdultContent ? undefined : false,
      },
      50,
      1,
      { tagList: !cached, tags: true },
    ),
  ]);
  const known = browsed.tags ?? cached ?? [];
  excludedTags = checkTags(excludedTags, known, viewer.displayAdultContent);
  const taste = tasteOf(list, tags, known);

  const listed = new Set(list.map((e) => e.media.id));
  const allowed = (m: Media) =>
    typeOf(m) === type &&
    !listed.has(m.id) &&
    !m.mediaListEntry &&
    (viewer.displayAdultContent || !m.isAdult) &&
    m.status !== "NOT_YET_RELEASED" &&
    m.status !== "CANCELLED" &&
    m.format !== "MUSIC" &&
    m.format !== "SPECIAL" &&
    (!genres || genres.every((g) => m.genres?.includes(g))) &&
    !exclude?.genres.some((g) => m.genres?.includes(g)) &&
    !excludedTags.some((t) => m.tags?.some((tag) => tag.name === t)) &&
    // Something new to start: not a later season (whats_next has those), nor an extra to another
    // show or to one on the list. A crossover (CHARACTER, OTHER) isn't either.
    !m.relations?.edges.some(
      (e) =>
        e.node.type === type &&
        (e.relationType === "PREQUEL" ||
          e.relationType === "PARENT" ||
          (listed.has(e.node.id) && e.relationType !== "CHARACTER" && e.relationType !== "OTHER")),
    );
  const pool = new Map<number, Candidate>();
  const candidate = (m: Media): Candidate | undefined => {
    if (!pool.has(m.id) && allowed(m)) pool.set(m.id, { media: m, fans: [] });
    return pool.get(m.id);
  };
  for (const { entry, weight } of loved) {
    const votes = (recommended?.get(entry.media.id) ?? []).filter((r): r is Recommendation & { rating: number } => (r.rating ?? 0) > 0);
    // Popular shows collect more votes: each show's are taken against its own most voted.
    const most = Math.max(0, ...votes.map((r) => r.rating));
    for (const r of votes) {
      if (r.mediaRecommendation) candidate(r.mediaRecommendation)?.fans.push({ entry, strength: (weight * Math.log1p(r.rating)) / Math.log1p(most) });
    }
  }
  for (const m of browsed.media) candidate(m);
  const candidates = [...pool.values()];
  const missing = [
    loved.length > 0 && !recommended && "what fans of their favorites recommend",
    started && !tags && "their taste in tags",
  ].filter(Boolean);
  const without = (did: string) =>
    missing.length ? [`${did} without ${missing.join(" or ")}: AniList didn't answer for ${missing.length > 1 ? "them" : "that"}. Try again in a minute for better picks.`] : [];
  if (!candidates.length) return ["No new matches in the sampled titles. Try different genres.", ...without("Looked")].join(" ");

  // A show's fit is the average over its genres, not the sum: having many genres isn't a match.
  const genreValue = new Map(taste.genres.map((g) => [g.name, g.value]));
  const tagValue = new Map(taste.tags.map((t) => [t.name, t.value]));
  const fit = (m: Media) => {
    const own = m.genres ?? [];
    const shown = (m.tags ?? []).filter((t) => tagValue.has(t.name) && (t.rank ?? 0) >= TAG_RANK);
    const weight = shown.reduce((n, t) => n + t.rank!, 0);
    return (
      own.reduce((n, g) => n + (genreValue.get(g) ?? 0), 0) / Math.max(1, own.length) +
      (weight ? shown.reduce((n, t) => n + t.rank! * tagValue.get(t.name)!, 0) / weight : 0)
    );
  };
  const scores = candidates.map((c) => c.media.averageScore).filter((s): s is number => s != null);
  const middling = scores.reduce((n, s) => n + s, 0) / Math.max(1, scores.length);
  const byTaste = standardized(candidates.map((c) => fit(c.media)));
  const byFans = standardized(candidates.map((c) => c.fans.reduce((n, f) => n + f.strength, 0)));
  const byScore = standardized(candidates.map((c) => c.media.averageScore ?? middling));
  const confidence = Math.min(1, taste.rated / ENOUGH_RATINGS);
  const ranked = candidates
    .map((c, i) => ({ ...c, score: (0.5 + 0.5 * confidence) * byTaste[i]! + byFans[i]! + SCORE_WEIGHT * byScore[i]! }))
    .sort((a, b) => b.score - a.score || a.media.id - b.media.id);
  // One of each franchise: the first season and its recap movie aren't two picks.
  const shown: typeof ranked = [];
  const shownKeys: ShowKey[] = [];
  for (const r of ranked) {
    if (shown.length >= limit) break;
    const key = showKey(r.media);
    if (!shownKeys.some((o) => sameShowKey(o, key))) {
      shown.push(r);
      shownKeys.push(key);
    }
  }

  const best = Math.max(0, taste.genres[0]?.value ?? 0, taste.tags[0]?.value ?? 0);
  const spoilers = new Set(known.filter((t) => t.isGeneralSpoiler).map((t) => t.name));
  const reason = (c: Candidate) => {
    const from = [...c.fans].sort((a, b) => b.strength - a.strength)[0]?.entry;
    // What it shares with the user's likes, leaving out slight ones and tags that would spoil it.
    const matches = [
      ...(c.media.genres ?? []).map((name) => ({ name, value: genreValue.get(name) ?? 0 })),
      ...(c.media.tags ?? [])
        .filter((t) => (t.rank ?? 0) >= TAG_RANK && !t.isMediaSpoiler && !t.isGeneralSpoiler && !spoilers.has(t.name))
        .map((t) => ({ name: t.name, value: tagValue.get(t.name) ?? 0 })),
    ]
      .filter((m) => m.value > 0 && m.value >= best / 4)
      .sort((a, b) => b.value - a.value)
      .slice(0, 3)
      .map((m) => m.name);
    return (
      [
        from && `recommended by fans of ${displayTitle(from.media.title, viewer.titleLanguage)}${from.score ? ` (you gave it ${from.score}/10)` : ""}`,
        matches.length && `matches your taste for ${matches.length > 1 ? `${matches.slice(0, -1).join(", ")} and ${matches.at(-1)}` : matches[0]}`,
      ]
        .filter(Boolean)
        .join("; ") || "popular discovery"
    );
  };
  const personal = loved.length > 0 || Boolean(favorite);
  return [
    personal ? "Picks based on your ratings, progress and drops, best first:" : "Popular picks, as there's no taste history to go on yet:",
    ...shown.map((c) => `${describeEntry(c.media, null, viewer)} · ${reason(c)}${c.media.averageScore ? `, AniList ${c.media.averageScore}%` : ""}`),
    ...without("Picked"),
  ].join("\n");
}
