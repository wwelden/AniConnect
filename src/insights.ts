import { typeOf, type AniListClient, type ListItem, type Media, type MediaType, type Viewer } from "./anilist";
import { describeEntry, displayTitle, statusLabel } from "./logic";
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
