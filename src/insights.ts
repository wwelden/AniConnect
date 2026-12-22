import { checkTags } from "./browse";
import { typeOf, type AniListClient, type ListItem, type Media, type MediaType, type Viewer } from "./anilist";
import { describeEntry, displayTitle, statusLabel } from "./logic";
import { aboutLines } from "./whatsnext";

function tastes(entries: ListItem[]) {
  const genres = new Map<string, { count: number; weight: number }>();
  for (const e of entries) {
    if (e.status === "PLANNING") continue;
    // A high rating is stronger evidence than an unrated finish. Penalize drops and low scores.
    const weight = e.status === "DROPPED" ? -2 : e.score ? e.score - 6 : e.status === "COMPLETED" ? 1 : 0.5;
    for (const genre of e.media.genres ?? []) {
      const g = genres.get(genre) ?? { count: 0, weight: 0 };
      genres.set(genre, { count: g.count + 1, weight: g.weight + weight });
    }
  }
  return [...genres]
    .map(([genre, g]) => ({ genre, count: g.count, affinity: g.weight / Math.sqrt(g.count + 2) }))
    .sort((a, b) => b.affinity - a.affinity || a.genre.localeCompare(b.genre));
}

export function report(entries: ListItem[], viewer: Viewer, type: MediaType, year?: number, mode?: "stats" | "taste") {
  const rows = year ? entries.filter((e) => e.completedAt?.year === year) : entries;
  const label = type === "MANGA" ? "manga" : "anime";
  const lines = [
    year
      ? `${year} ${label} recap · ${rows.length} ${rows.length === 1 ? "title" : "titles"} with a finish date that year`
      : `Your ${label} list · ${rows.length} titles`,
  ];
  if (!rows.length) return lines.join("\n");
  if (mode === "taste") {
    const profile = tastes(rows);
    if (!profile.length) return "No genre history yet. Rate or start a title to build your taste profile.";
    lines.push("Genre preferences based on your ratings, list status and drops:");
    for (const { genre, count, affinity } of profile.slice(0, 20)) {
      const sample = rows.filter((e) => e.status !== "PLANNING" && e.media.genres?.includes(genre));
      const ratings = sample.filter((e) => e.score > 0);
      const mean = ratings.length
        ? (ratings.reduce((n, e) => n + e.score, 0) / ratings.length).toFixed(1) + "/10"
        : "unrated";
      lines.push(
        `${genre} · ${affinity > 0 ? "positive" : affinity < 0 ? "negative" : "neutral"} · ${count} sampled, ${ratings.length} rated (${mean}), ${sample.filter((e) => e.status === "DROPPED").length} dropped`,
      );
    }
    return lines.join("\n");
  }
  const counts = new Map<string, number>();
  for (const e of rows) {
    const key = year ? (e.media.format ?? "Unknown format") : statusLabel(e.status, e.media);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  lines.push([...counts].map(([k, n]) => `${k} ${n}`).join(" · "));
  const progress = rows.reduce((n, e) => n + e.progress, 0);
  const minutes = rows.reduce((n, e) => n + e.progress * (e.media.duration ?? 0), 0);
  lines.push(
    `Current progress across these titles: ${progress} ${type === "MANGA" ? "chapters" : "episodes, ~" + (minutes / 60).toFixed(1) + " hours where runtime is known"}.`,
  );
  const rated = rows.filter((e) => e.score > 0).sort((a, b) => b.score - a.score);
  if (rated.length) {
    lines.push(
      `Mean score ${(rated.reduce((n, e) => n + e.score, 0) / rated.length).toFixed(2)}/10 across ${rated.length} ratings.`,
    );
    const bands = [0, 5, 7, 9].map((min, i) => {
      const max = [5, 7, 9, 11][i]!;
      return (
        ["below 5", "5–6.9", "7–8.9", "9–10"][i] + ": " + rated.filter((e) => e.score >= min && e.score < max).length
      );
    });
    lines.push("Rating distribution · " + bands.join(" · "));
    lines.push(
      "Top rated: " +
        rated
          .slice(0, 5)
          .map((e) => `${displayTitle(e.media.title, viewer.titleLanguage)} (${e.score}/10)`)
          .join(", "),
    );
  } else lines.push("No ratings yet.");
  const profile = tastes(rows);
  for (const [name, matches] of [
    ["Strongest genres", profile.filter((g) => g.affinity > 0)],
    ["Lower affinity", profile.filter((g) => g.affinity < 0).reverse()],
  ] as const) {
    if (matches.length)
      lines.push(
        name +
          " (titles): " +
          matches
            .slice(0, 5)
            .map((g) => `${g.genre} (${g.count})`)
            .join(", "),
      );
  }
  return lines.join("\n");
}

export async function compare(client: AniListClient, viewer: Viewer, type: MediaType, username: string) {
  const [mine, theirs] = await Promise.all([client.getMyList(undefined, type), client.comparisonList(username, type)]);
  const common = mine.filter(
    (e) => !e.private && theirs.has(e.media.id) && (viewer.displayAdultContent || !e.media.isAdult),
  );
  const planned = common.filter((e) => e.status === "PLANNING" && theirs.get(e.media.id)!.status === "PLANNING");
  const scored = common.filter((e) => e.score && theirs.get(e.media.id)!.score);
  const gap = (e: ListItem) => Math.abs(e.score - theirs.get(e.media.id)!.score);
  const names = (list: ListItem[]) =>
    list
      .slice(0, 10)
      .map((e) => displayTitle(e.media.title, viewer.titleLanguage))
      .join(", ");
  const lines = [`You and ${username} share ${common.length} visible ${type.toLowerCase()} titles.`];
  if (scored.length) {
    lines.push(
      `Mean rating difference: ${(scored.reduce((n, e) => n + gap(e), 0) / scored.length).toFixed(2)}/10 across ${scored.length} shared ratings.`,
    );
    const liked = scored.filter((e) => Math.min(e.score, theirs.get(e.media.id)!.score) >= 8);
    if (liked.length) lines.push("Both rated 8 or higher: " + names(liked));
  } else lines.push("No shared ratings yet.");
  lines.push(`Both planning (${planned.length}): ${names(planned) || "none"}`);
  return lines.join("\n");
}

export async function picks(
  client: AniListClient,
  viewer: Viewer,
  type: MediaType,
  limit: number,
  genres?: string[],
  exclude?: { genres: string[]; tags: string[] },
) {
  const list = await client.getMyList(undefined, type);
  const profile = tastes(list);
  const known = new Map(list.map((e) => [e.media.id, e.status]));
  const favorite = profile.find((g) => g.affinity > 0 && !exclude?.genres.includes(g.genre));
  const candidates = new Map<number, Media>();
  // At most two pages, independent of library size. Include a broader pool for variety.
  const filters = genres ? [genres] : favorite ? [[favorite.genre], undefined] : [undefined];
  let excludedTags = exclude?.tags.length ? exclude.tags : undefined;
  for (const filter of filters) {
    const knownTags = client.cachedTags();
    if (knownTags && excludedTags) excludedTags = checkTags(excludedTags, knownTags, viewer.displayAdultContent);
    const page = await client.browseAnime(
      {
        type,
        genres: filter,
        sort: "POPULARITY_DESC",
        onList: false,
        excludeGenres: exclude?.genres.length ? exclude.genres : undefined,
        excludeTags: excludedTags,
        isAdult: viewer.displayAdultContent ? undefined : false,
      },
      50,
      1,
      !!excludedTags && !knownTags,
    );
    if (page.tags && excludedTags) excludedTags = checkTags(excludedTags, page.tags, viewer.displayAdultContent);
    for (const m of page.media) {
      if (known.has(m.id) || m.mediaListEntry || m.status === "NOT_YET_RELEASED" || m.status === "CANCELLED") continue;
      if (
        m.relations?.edges.some(
          (e) =>
            e.relationType === "PREQUEL" &&
            e.node.type === type &&
            !["COMPLETED", "REPEATING"].includes(known.get(e.node.id) ?? ""),
        )
      )
        continue;
      candidates.set(m.id, m);
    }
  }
  const ranked = [...candidates.values()]
    .map((m) => {
      const matches = profile.filter((g) => m.genres?.includes(g.genre));
      const score =
        matches.reduce((n, g) => n + g.affinity, 0) / Math.sqrt(m.genres?.length || 1) +
        ((m.averageScore ?? 60) - 60) / 15;
      const reason = matches
        .filter((g) => g.affinity > 0)
        .slice(0, 2)
        .map((g) => g.genre)
        .join(" and ");
      return {
        score,
        line: `${describeEntry(m, null, viewer)} · ${reason ? "matches your taste for " + reason : "popular discovery"}${m.averageScore ? ", AniList " + m.averageScore + "%" : ""}`,
      };
    })
    .sort((a, b) => b.score - a.score);
  if (!ranked.length) return "No new matches in the sampled titles. Try different genres.";
  return [
    favorite
      ? "Picks based on your ratings, progress and drops:"
      : "Popular picks adjusted for available taste history:",
    ...ranked.slice(0, limit).map((r) => r.line),
  ].join("\n");
}

export async function reading(client: AniListClient, viewer: Viewer, show?: Media, all = false) {
  const list = await client.getMyList(undefined, "MANGA");
  const done = list
    .filter((e) => e.status === "COMPLETED")
    .sort((a, b) => (b.completedAt?.year ?? 0) - (a.completedAt?.year ?? 0));
  const fetched = await client.getMany(show ? [show.id] : done.slice(0, 50).map((e) => e.media.id), {
    oneShow: !!show,
  });
  const lines: string[] = [];
  const detail = fetched[0] ?? show;
  if (show && detail) {
    lines.push(describeEntry(detail, detail.mediaListEntry, viewer), ...aboutLines(detail, viewer.displayAdultContent));
    for (const l of detail.externalLinks ?? [])
      if (!l.isDisabled && l.url?.startsWith("https://")) lines.push(`${l.site}: ${l.url}`);
  } else {
    for (const status of ["CURRENT", "REPEATING", "PAUSED", "PLANNING"]) {
      const group = list.filter((e) => e.status === status);
      for (const e of group.slice(0, all ? group.length : 8)) {
        const left = e.media.chapters ? Math.max(0, e.media.chapters - e.progress) : null;
        lines.push(
          describeEntry(e.media, e, viewer) + (left === null ? " · final count unknown" : ` · ${left} chapters left`),
        );
      }
      if (!all && group.length > 8) lines.push(`${group.length - 8} more in ${status}. Pass all: true.`);
    }
    if (done.length > 50) lines.push("Checked sequels for 50 completed titles.");
  }
  const seen = new Set(list.filter((e) => e.status !== "PLANNING").map((e) => e.media.id));
  const ids = new Set(
    fetched.flatMap((m) =>
      (m.relations?.edges ?? [])
        .filter((e) => e.relationType === "SEQUEL" && e.node.type === "MANGA" && !seen.has(e.node.id))
        .map((e) => e.node.id),
    ),
  );
  for (const m of await client.getMany([...ids].slice(0, 50))) {
    if (!m.isAdult || viewer.displayAdultContent) lines.push("Sequel: " + describeEntry(m, m.mediaListEntry, viewer));
  }
  return lines.join("\n") || "No manga in progress or planned, and no unread sequels found.";
}

/** Titles, and rounds of requests, a franchise's order goes through at most. */
const FRANCHISE_TITLES = 50;
const FRANCHISE_ROUNDS = 8;

/**
 * Follow only explicit same-medium continuity. Topologically order it with release dates breaking
 * ties. Each request reads two steps out from the titles at the edge (see getRelated), and a seed
 * that came with its relations is a step already taken, so most franchises take one or two.
 */
export async function franchise(client: AniListClient, viewer: Viewer, seed: Media) {
  const nodes = new Map<number, Media>();
  const pending = new Set<number>();
  const visited = new Set<number>();
  const before = new Map<number, Set<number>>();
  /** The title's own prequels and sequels, of the same medium. */
  const links = (m: Media) =>
    (m.relations?.edges ?? []).filter((e) => e.node.type === typeOf(seed) && (e.relationType === "SEQUEL" || e.relationType === "PREQUEL"));
  /** Adds a title whose relations are known, and queues the ones it leads to. */
  const add = (m: Media) => {
    if (nodes.has(m.id) || nodes.size >= FRANCHISE_TITLES) return;
    pending.delete(m.id);
    visited.add(m.id);
    if (m.isAdult && !viewer.displayAdultContent && !m.mediaListEntry && m.id !== seed.id) return;
    nodes.set(m.id, m);
    for (const { relationType, node } of links(m)) {
      if (!visited.has(node.id)) pending.add(node.id);
      const [first, second] = relationType === "SEQUEL" ? [m.id, node.id] : [node.id, m.id];
      if (!before.has(second)) before.set(second, new Set());
      before.get(second)!.add(first);
    }
  };
  if (seed.relations) add(seed);
  else pending.add(seed.id);
  for (let round = 0; round < FRANCHISE_ROUNDS && pending.size && nodes.size < FRANCHISE_TITLES; round++) {
    const batch = [...pending].slice(0, FRANCHISE_TITLES - nodes.size);
    for (const id of batch) {
      pending.delete(id);
      visited.add(id);
    }
    const fetched = await client.getRelated(batch);
    for (const m of fetched) add(m);
    // Its neighbors come in full too, with relations of their own.
    for (const m of fetched) if (nodes.has(m.id)) for (const { node } of links(m)) add(node as Media);
  }
  const date = (m: Media) =>
    (m.startDate?.year ?? 9999) * 10000 + (m.startDate?.month ?? 0) * 100 + (m.startDate?.day ?? 0);
  const lines = [
    `Suggested ${typeOf(seed) === "MANGA" ? "reading" : "watch"} order from AniList prequels and sequels. Parallel branches use release dates.`,
  ];
  let cycle = false;
  while (nodes.size) {
    const choices = [...nodes.values()].sort((a, b) => date(a) - date(b) || a.id - b.id);
    const next = choices.find((m) => ![...(before.get(m.id) ?? [])].some((id) => nodes.has(id)));
    if (!next) cycle = true;
    const m = next ?? choices[0]!;
    lines.push(
      `${lines.length}. ${describeEntry(m, m.mediaListEntry, viewer)}${m.status === "NOT_YET_RELEASED" ? " (announced)" : ""}`,
    );
    nodes.delete(m.id);
  }
  if (cycle) lines.push("Conflicting links. Used release order to break cycles.");
  if (pending.size) lines.push("Partial order. Reached the traversal limit.");
  if (lines.length === 1) return "No visible titles found.";
  return lines.join("\n");
}
