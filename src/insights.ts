import { maybePrivate, typeOf, type AniListClient, type ListItem, type Media, type MediaType, type Viewer } from "./anilist";
import { describeEntry, displayTitle, releaseYear, statusLabel, total } from "./logic";
import { tasteOf } from "./taste";
import { aboutLines } from "./whatsnext";

export function report(entries: ListItem[], viewer: Viewer, type: MediaType, year?: number) {
  const rows = year ? entries.filter((e) => e.completedAt?.year === year) : entries;
  const label = type === "MANGA" ? "manga" : "anime";
  const lines = [
    year
      ? `${year} ${label} recap · ${rows.length} ${rows.length === 1 ? "title" : "titles"} with a finish date that year`
      : `Your ${label} list · ${rows.length} titles`,
  ];
  if (!rows.length) return lines.join("\n");
  const counts = new Map<string, number>();
  for (const e of rows) {
    const key = year ? (e.media.format ?? "Unknown format") : statusLabel(e.status, e.media);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  lines.push([...counts].map(([k, n]) => `${k} ${n}`).join(" · "));
  // A recap counts each title once: AniList doesn't say when it was rewatched.
  const again = (e: ListItem) => (year ? 0 : rewatched(e));
  const units = rows.reduce((n, e) => n + e.progress + again(e), 0);
  // While a rewatch is under way, the entry's own progress is the repeat, and the first run is in `again`.
  const repeats = rows.reduce((n, e) => n + (e.status === "REPEATING" && !year ? again(e) - (total(e.media) ?? 0) + e.progress : again(e)), 0);
  const minutes = rows.reduce((n, e) => n + (e.progress + again(e)) * (e.media.duration ?? 0), 0);
  lines.push(
    type === "MANGA"
      ? `Read: ${units} chapters${repeats ? `, ${repeats} of them rereads` : ""}.`
      : `Watched: ${units} episodes${repeats ? `, ${repeats} of them rewatches` : ""}, ~${(minutes / 60).toFixed(1)} hours where runtime is known.`,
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
  const { genres } = tasteOf(rows);
  for (const [name, matches] of [
    ["Strongest genres", genres.filter((g) => g.value > 0)],
    ["Lower affinity", genres.filter((g) => g.value < 0).reverse()],
  ] as const) {
    if (matches.length)
      lines.push(
        name +
          " (titles): " +
          matches
            .slice(0, 5)
            .map((g) => `${g.name} (${g.count})`)
            .join(", "),
      );
  }
  return lines.join("\n");
}

/**
 * Episodes (a manga's chapters) seen besides the entry's own progress: a full run for each
 * rewatch, and while one is under way, for the first time through too.
 */
function rewatched(e: ListItem): number {
  const runs = (e.repeat ?? 0) + (e.status === "REPEATING" ? 1 : 0);
  return runs * (total(e.media) ?? (e.status === "COMPLETED" ? e.progress : 0));
}

/** Ratings two people share before how alike they are is worth a number. */
const ENOUGH_SHARED = 5;
/** Points out of 10 between two ratings that make a disagreement. */
const DISAGREEMENT = 2;
/** What someone gives a title they'd recommend. */
const LOVED_SCORE = 8;

/** How far two people's ratings rise and fall together, -1 to 1; undefined when either rates everything alike. */
function correlation(pairs: [number, number][]): number | undefined {
  const mean = (i: 0 | 1) => pairs.reduce((n, p) => n + p[i], 0) / pairs.length;
  const [a, b] = [mean(0), mean(1)];
  const sum = (f: (p: [number, number]) => number) => pairs.reduce((n, p) => n + f(p), 0);
  const spread = Math.sqrt(sum((p) => (p[0] - a) ** 2) * sum((p) => (p[1] - b) ** 2));
  return spread > 1e-9 ? sum((p) => (p[0] - a) * (p[1] - b)) / spread : undefined;
}

function alike(r: number): string {
  if (r >= 0.6) return "you like the same things";
  if (r >= 0.3) return "you mostly agree";
  if (r > -0.2) return "what one of you likes says little about the other";
  return "you tend to like opposite things";
}

export async function compare(client: AniListClient, viewer: Viewer, type: MediaType, username: string) {
  const [mine, theirs] = await Promise.all([client.getMyList(undefined, type), client.comparisonList(username, type)]);
  const common = mine.filter(
    (e) => !maybePrivate(e) && theirs.has(e.media.id) && (viewer.displayAdultContent || !e.media.isAdult),
  );
  const planned = common.filter((e) => e.status === "PLANNING" && theirs.get(e.media.id)!.status === "PLANNING");
  const scored = common.filter((e) => e.score && theirs.get(e.media.id)!.score);
  const gap = (e: ListItem) => Math.abs(e.score - theirs.get(e.media.id)!.score);
  const shared = (e: ListItem) => theirs.get(e.media.id)!;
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
    const r = scored.length >= ENOUGH_SHARED ? correlation(scored.map((e) => [e.score, shared(e).score])) : undefined;
    if (r !== undefined) lines.push(`How alike: ${alike(r)} (your ratings correlate ${r.toFixed(2)}, where 1 is in step and 0 unrelated).`);
    const liked = scored
      .filter((e) => Math.min(e.score, shared(e).score) >= LOVED_SCORE)
      .sort((a, b) => b.score + shared(b).score - (a.score + shared(a).score));
    if (liked.length) lines.push(`Both rated ${LOVED_SCORE} or higher: ${names(liked)}`);
    const apart = scored.filter((e) => gap(e) >= DISAGREEMENT).sort((a, b) => gap(b) - gap(a));
    if (apart.length) {
      const each = apart.slice(0, 5).map((e) => `${displayTitle(e.media.title, viewer.titleLanguage)} (you ${e.score}, them ${shared(e).score})`);
      lines.push(`Biggest disagreements: ${each.join(", ")}`);
    }
  } else lines.push("No shared ratings yet.");
  lines.push(`Both planning (${planned.length}): ${names(planned) || "none"}`);
  // What they loved that the user hasn't started: the ones worth asking them about.
  const statusOf = new Map(mine.map((e) => [e.media.id, e.status]));
  const hidden = new Set(mine.filter(maybePrivate).map((e) => e.media.id));
  const loved = [...theirs.values()]
    .filter((t) => t.media && t.score >= LOVED_SCORE && (viewer.displayAdultContent || !t.media.isAdult))
    .filter((t) => !hidden.has(t.mediaId) && (statusOf.get(t.mediaId) ?? "PLANNING") === "PLANNING")
    .sort((a, b) => b.score - a.score || (b.media!.averageScore ?? 0) - (a.media!.averageScore ?? 0) || a.mediaId - b.mediaId);
  if (loved.length) {
    const verb = type === "MANGA" ? "read" : "seen";
    lines.push(`${username} rated ${LOVED_SCORE} or higher and you haven't ${verb} (${loved.length}${loved.length > 10 ? ", the top 10" : ""}):`);
    for (const t of loved.slice(0, 10)) {
      const m = t.media!;
      const about = [m.format, releaseYear(m)].filter(Boolean).join(", ");
      lines.push(`- [${m.id}] ${displayTitle(m.title, viewer.titleLanguage)}${about ? ` (${about})` : ""}: they gave ${t.score}/10${statusOf.has(t.mediaId) ? ", on your plan to " + (type === "MANGA" ? "read" : "watch") : ""}`);
    }
  }
  return lines.join("\n");
}

export async function reading(client: AniListClient, viewer: Viewer, show?: Media, all = false) {
  if (show) {
    const detail =
      show.relations && show.externalLinks !== undefined
        ? show
        : await client.getMedia(show.id, { oneShow: true, relations: true });
    const lines: string[] = [
      describeEntry(detail, detail.mediaListEntry, viewer),
      ...aboutLines(detail, viewer.displayAdultContent),
    ];
    for (const l of detail.externalLinks ?? [])
      if (!l.isDisabled && l.url?.startsWith("https://")) lines.push(`${l.site}: ${l.url}`);
    const seen = new Set(
      (detail.relations?.edges ?? [])
        .filter((e) => e.node.mediaListEntry && e.node.mediaListEntry.status !== "PLANNING")
        .map((e) => e.node.id),
    );
    const ids = new Set(
      (detail.relations?.edges ?? [])
        .filter((e) => e.relationType === "SEQUEL" && e.node.type === "MANGA" && !seen.has(e.node.id))
        .map((e) => e.node.id),
    );
    for (const m of await client.getMany([...ids].slice(0, 50))) {
      if (m.mediaListEntry && m.mediaListEntry.status !== "PLANNING") continue;
      if (!m.isAdult || viewer.displayAdultContent) lines.push("Sequel: " + describeEntry(m, m.mediaListEntry, viewer));
    }
    return lines.join("\n") || "No manga in progress or planned, and no unread sequels found.";
  }
  const list = await client.getMyList(undefined, "MANGA");
  const done = list
    .filter((e) => e.status === "COMPLETED")
    .sort((a, b) => (b.completedAt?.year ?? 0) - (a.completedAt?.year ?? 0));
  const fetched = await client.getRelations(done.slice(0, 50).map((e) => e.media.id));
  const lines: string[] = [];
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
 * (plus any already-fetched media in `known`) is a step already taken, so most franchises take zero or one.
 */
export async function franchise(
  client: AniListClient,
  viewer: Viewer,
  seed: Media,
  known: ReadonlyMap<number, Media> = new Map(),
) {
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
  /** Expand any pending IDs already fetched during title resolution (e.g. from searchMany), wave by wave. */
  const drainKnown = () => {
    while (nodes.size < FRANCHISE_TITLES) {
      const ready = [...pending].filter((id) => known.get(id)?.relations);
      if (!ready.length) break;
      for (const id of ready) add(known.get(id)!);
    }
  };
  const first = seed.relations ? seed : (known.get(seed.id) ?? seed);
  if (first.relations) add(first);
  else pending.add(first.id);
  drainKnown();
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
    drainKnown();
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
