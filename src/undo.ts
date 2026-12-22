import type { AniListClient, FuzzyDate, ListEntry, ListStatus, MediaTitle, MediaType, Viewer } from "./anilist";
import { describeEntry, displayTitle } from "./logic";

/** Everything AniConnect can change on an entry, so undoing a change restores it exactly (R3.1). */
export interface Snapshot {
  status: ListStatus;
  progress: number;
  /** A manga's volumes read; 0 for an anime. */
  progressVolumes: number;
  /** Out of 10, one decimal (AniList's raw score / 10). */
  score: number;
  startedAt: FuzzyDate;
  completedAt: FuzzyDate;
  repeat: number;
  notes: string | null;
  /** The settings update_shows changes; also kept so an entry that was removed comes back with them. */
  /** null when AniList didn't say, so undo never makes a private entry public on a guess. */
  private: boolean | null;
  hiddenFromStatusLists: boolean;
  customLists: string[];
}

/** One show's change: its entry before and after. null means it wasn't on the list. */
export interface EntryChange {
  mediaId: number;
  title: MediaTitle;
  before: Snapshot | null;
  after: Snapshot | null;
}

/** A show added to or taken out of the user's AniList favorites, which are kept apart from the list. */
export interface FavoriteChange {
  mediaId: number;
  /** Which favorites it's among: AniList toggles anime and manga favorites apart. */
  type: MediaType;
  title: MediaTitle;
  favorite: { before: boolean; after: boolean };
}

export type Change = EntryChange | FavoriteChange;

function isFavoriteChange(c: Change): c is FavoriteChange {
  return "favorite" in c;
}

/** The changes one tool call made, undone together. */
export interface ChangeGroup {
  tool: string;
  changes: Change[];
  /** Stable identity for matching a partially undone group to the original. */
  seq?: number;
}

export function snapshot(entry: Partial<ListEntry> | null | undefined): Snapshot | null {
  if (!entry?.status) return null;
  return {
    status: entry.status,
    progress: entry.progress ?? 0,
    progressVolumes: entry.progressVolumes ?? 0,
    score: entry.score ?? 0,
    startedAt: date(entry.startedAt),
    completedAt: date(entry.completedAt),
    repeat: entry.repeat ?? 0,
    notes: entry.notes || null,
    private: entry.private === undefined ? false : entry.private,
    hiddenFromStatusLists: entry.hiddenFromStatusLists ?? false,
    customLists: (entry.customLists ?? [])
      .filter((l) => l.enabled)
      .map((l) => l.name)
      .sort(),
  };
}

function date(d: FuzzyDate | null | undefined): FuzzyDate {
  return { year: d?.year ?? null, month: d?.month ?? null, day: d?.day ?? null };
}

function same(a: Snapshot | null, b: Snapshot | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The same but for who can see it, which AniList didn't say one of the times: no sign of a change made elsewhere. */
function sameButUntold(a: Snapshot | null, b: Snapshot | null): boolean {
  return Boolean(a && b) && (a!.private === null || b!.private === null) && same({ ...a!, private: null }, { ...b!, private: null });
}

/** How many tool calls' worth of changes are kept. */
export const JOURNAL_LIMIT = 50;

export interface JournalStore {
  load(): Promise<ChangeGroup[]>;
  save(groups: ChangeGroup[]): Promise<void>;
}

/** Changes made through this server, newest last. Concurrent tools share a single load and ordered saves. */
export class Journal {
  private groups: ChangeGroup[] = [];
  private recorded = 0;
  private loaded?: Promise<void>;
  private saving = Promise.resolve();
  private dirty = false;

  constructor(private readonly store?: JournalStore) {}

  get persistent() { return !!this.store; }

  async ready() {
    if (!this.store) return;
    await (this.loaded ??= this.store.load().then(groups => {
      this.groups = groups.slice(-JOURNAL_LIMIT);
      this.recorded = this.groups.at(-1)?.seq ?? 0;
    }).catch(err => {
      this.loaded = undefined;
      throw err;
    }));
  }

  async flush() {
    const store = this.store;
    if (!store) return;
    const save = this.saving.then(async () => {
      if (!this.dirty) return;
      this.dirty = false;
      try {
        await store.save(this.groups.slice());
      } catch (err) {
        this.dirty = true;
        throw err;
      }
    });
    this.saving = save.catch(() => {});
    await save;
  }

  record(tool: string, changes: Change[]): void {
    // One AniList wouldn't say is private may have changed just that: kept, so undo speaks of it
    // rather than taking back the change before it.
    const real = changes.filter((c) =>
      isFavoriteChange(c) ? c.favorite.before !== c.favorite.after : !same(c.before, c.after) || c.after?.private === null,
    );
    if (real.length === 0) return;
    this.dirty = true;
    this.groups.push({ tool, changes: real, seq: ++this.recorded });
    if (this.groups.length > JOURNAL_LIMIT) this.groups.shift();
  }

  /** A concurrent write may flush to disk while AniList is answering the undo.
   * Keep the selected groups until the result is known. UserState serializes undos. */
  latest(count: number): ChangeGroup[] {
    return this.groups.slice(-count).reverse();
  }

  /** Replace only the selected groups, preserving newer writes and any unfinished changes. */
  finishUndo(selected: ChangeGroup[], pending: ChangeGroup[]): void {
    const remaining = new Map(pending.filter(g => g.changes.length).map(g => [g.seq, g]));
    this.groups = this.groups.flatMap(group => {
      if (!selected.includes(group)) return [group];
      const rest = remaining.get(group.seq);
      return rest ? [rest] : [];
    });
    this.dirty = true;
  }

  get size(): number {
    return this.groups.length;
  }
}

/**
 * Runs a write on its show's turn, after the other writes to that show (see `inTurn` in
 * server.ts); `stale` says another write to the show finished since the undo read it.
 */
export type OnTurn = <T>(mediaId: number, fn: (stale: boolean) => Promise<T>) => Promise<T>;

/**
 * Puts each show back the way it was before the changes, newest first. A show changed
 * since (on anilist.co, or by another app) is left alone, so undo never overwrites
 * something the user did elsewhere. If AniList fails partway, the changes not yet undone
 * go back on the journal and the error says what was.
 */
export async function undoGroups(
  client: AniListClient,
  journal: Journal,
  groups: ChangeGroup[],
  viewer: Viewer,
  onTurn: OnTurn = (_id, fn) => fn(false),
): Promise<string> {
  const lines: string[] = [];
  let pending = groups.map((g) => ({ ...g, changes: [...g.changes] }));
  try {
    const ids = [...new Set(groups.flatMap((g) => g.changes).filter((c) => !isFavoriteChange(c)).map((c) => c.mediaId))];
    // The current state of every show involved: one request per 50, AniList's page size.
    const current = new Map<number, ListEntry | null>();
    for (let i = 0; i < ids.length; i += 50) {
      for (const m of await client.getMany(ids.slice(i, i + 50))) current.set(m.id, m.mediaListEntry);
    }
    while (pending.length) {
      const group = pending[0]!;
      // Newest first within a group too: one update_shows call can change a show twice.
      const change = group.changes.at(-1);
      if (!change) {
        pending = pending.slice(1);
        continue;
      }
      lines.push(
        isFavoriteChange(change)
          ? await undoFavorite(client, change, viewer, onTurn)
          : await undoOne(client, change, current, viewer, onTurn),
      );
      group.changes.pop();
    }
  } catch (err) {
    const done = lines.length ? `Undone so far:\n${lines.join("\n")}\n` : "";
    throw new Error(`${done}${(err as Error).message} The rest can still be undone: call undo again.`);
  } finally {
    journal.finishUndo(groups, pending);
  }
  return lines.join("\n");
}

/**
 * Toggles a favorite back, unless it has been changed since (on anilist.co, or by another app).
 * On the show's turn, reading the state then: AniList only toggles, so a set_favorite reading
 * it at the same time would toggle it a second time.
 */
function undoFavorite(client: AniListClient, change: FavoriteChange, viewer: Viewer, onTurn: OnTurn): Promise<string> {
  const title = displayTitle(change.title, viewer.titleLanguage);
  return onTurn(change.mediaId, async () => {
    const now = (await client.favoriteStates([change.mediaId])).get(change.mediaId)?.isFavorite;
    if (now !== change.favorite.after) {
      return `${title}: not undone, its favorite has changed since (on anilist.co or in another app).`;
    }
    await client.toggleFavorite(change.mediaId, change.type);
    return `${title}: ${change.favorite.before ? "back among" : "taken out of"} your favorites.`;
  });
}

/**
 * Puts one entry back, unless it has been changed since. On the show's turn, like every other
 * write to it, so a write running at the same time isn't lost: one that finished since the
 * entries were read means reading this one again.
 */
function undoOne(
  client: AniListClient,
  change: EntryChange,
  current: Map<number, ListEntry | null>,
  viewer: Viewer,
  onTurn: OnTurn,
): Promise<string> {
  return onTurn(change.mediaId, async (stale) => {
    if (stale) current.set(change.mediaId, (await client.getMedia(change.mediaId)).mediaListEntry);
    return undoEntry(client, change, current, viewer);
  });
}

async function undoEntry(
  client: AniListClient,
  change: EntryChange,
  current: Map<number, ListEntry | null>,
  viewer: Viewer,
): Promise<string> {
  const title = displayTitle(change.title, viewer.titleLanguage);
  const now = current.get(change.mediaId) ?? null;
  if (!same(snapshot(now), change.after) && !sameButUntold(snapshot(now), change.after)) {
    return `${title}: not undone, it has changed since (on anilist.co or in another app).`;
  }
  const before = change.before;
  if (!before) {
    // Thrown, so the change stays on the journal and the next undo can try again.
    if (now && !(await client.deleteEntry(now.id))) throw new Error(`AniList did not remove ${title}.`);
    current.set(change.mediaId, null);
    return `${title}: removed from your list again.`;
  }
  // Never made public on a guess: one AniList won't tell about now is left as it is, unless the
  // change was to that, and one made anew is hidden when it isn't known what it was.
  const untouched = now?.private === null && before.private === change.after?.private;
  const visibility = !now ? (before.private ?? true) : untouched ? undefined : (before.private ?? undefined);
  const saved = await client.saveEntry({
    mediaId: change.mediaId,
    status: before.status,
    progress: before.progress,
    // Only where volumes were counted (a manga's), so an anime's save stays as it always was.
    ...(Boolean(before.progressVolumes || change.after?.progressVolumes) && { progressVolumes: before.progressVolumes }),
    scoreRaw: Math.round(before.score * 10),
    startedAt: before.startedAt,
    completedAt: before.completedAt,
    repeat: before.repeat,
    notes: before.notes ?? "",
    private: visibility,
    hiddenFromStatusLists: before.hiddenFromStatusLists,
    customLists: before.customLists,
  });
  current.set(change.mediaId, saved);
  return `${now ? "Restored" : "Put back on your list"}: ${describeEntry(saved.media, saved, viewer)}${notRestored(before, saved, visibility)}`;
}

/** What AniList's answer says didn't come back: who can see the entry, and its custom lists. */
function notRestored(before: Snapshot, saved: ListEntry, asked: boolean | undefined): string {
  const problems: string[] = [];
  if (asked === undefined) {
    if (before.private === null) problems.push("AniList didn't say who could see it before, so that was left as it is now: check it on anilist.co");
  } else if (saved.private == null) problems.push(`AniList didn't say who can see it now${before.private === null ? ", nor before, so it was asked to make it private" : ""}: check it on anilist.co`);
  else if (saved.private === asked) {
    if (before.private === null) problems.push("AniList didn't say who could see it before, so it was put back as private");
  } else {
    problems.push(asked ? "AniList didn't make it private again: other people can see it" : "AniList didn't make it visible again: it's still private");
  }
  const lists = snapshot(saved)!.customLists;
  const quoted = (names: string[]) => names.map((l) => `"${l}"`).join(", ");
  const missing = before.customLists.filter((l) => !lists.includes(l));
  const extra = lists.filter((l) => !before.customLists.includes(l));
  if (missing.length) problems.push(`AniList didn't put it back on custom list ${quoted(missing)}`);
  if (extra.length) problems.push(`AniList didn't take it off custom list ${quoted(extra)}`);
  return problems.length ? `\nNot all of it came back. ${problems.join(". ")}.` : "";
}
