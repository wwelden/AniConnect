/** Questions about a whole show: its watch order, what's next, and its history, without asking which season. */
import { beforeEach, describe, expect, test } from "bun:test";
import { connect, type Connected } from "./support/connect";
import { catalog, FakeAniList } from "./support/fake-anilist";

/** Demon Slayer's seasons as fans list them, all watched. */
const DEMON_SLAYER = [
  "Kimetsu no Yaiba",
  "Kimetsu no Yaiba: Mugen Ressha-hen",
  "Kimetsu no Yaiba: Yuukaku-hen",
  "Kimetsu no Yaiba: Katanakaji no Sato-hen",
  "Kimetsu no Yaiba: Hashira Geiko-hen",
];

let fake: FakeAniList;
let call: Connected["call"];

beforeEach(async () => {
  fake = new FakeAniList().seed(DEMON_SLAYER.map((anime) => ({ anime, status: "COMPLETED" as const })));
  ({ call } = await connect(fake));
});

/** The titles of a numbered order, without their numbers. */
const order = (text: string) => [...text.matchAll(/^\d+\. \[(\d+)\]/gm)].map((m) => Number(m[1]));

describe("watch order", () => {
  test("a plain name with several seasons watched is answered, not asked about", async () => {
    const r = await call("whats_next", { anime: "demon slayer", order: true });
    expect(r.isError).toBe(false);
    expect(order(r.text).slice(0, 2)).toEqual([101922, 112151]);
    expect(order(r.text)).toContain(178788);
  });

  test("is the same whichever season is named", async () => {
    const from = async (anime: string | number) => order((await call("whats_next", { anime, order: true })).text);
    const whole = await from("demon slayer");
    expect(whole.length).toBeGreaterThanOrEqual(6);
    expect((await from(166240)).toSorted()).toEqual(whole.toSorted());
    expect(await from(166240)).toEqual(whole);
  });

  test("two steps of the chain come in one request", async () => {
    await call("whats_next", { anime: "my hero academia", order: true });
    const steps = fake.calls.filter((c) => c.query.includes("id_in"));
    // Search results seed franchise(), eliminating redundant getRelated rounds.
    expect(steps.length).toBeLessThanOrEqual(1);
    // Viewer, list, search, plus at most 1 getRelated round.
    expect(fake.charged).toBeLessThanOrEqual(4);
    expect([...fake.unmodeled]).toEqual([]);
  });

  test("watch order by ID fetches seed relations directly without loading the full list", async () => {
    const r = await call("whats_next", { anime: 166240, order: true });
    expect(r.isError).toBe(false);
    expect(order(r.text)).toContain(101922);
    expect(order(r.text)).toContain(166240);
    expect(fake.calls.some((c) => c.query.includes("MediaListCollection"))).toBe(false);
  });

  test("still asks between a show and its remake", async () => {
    fake.seed([{ anime: "HUNTER×HUNTER", status: "COMPLETED" }, { anime: "HUNTER×HUNTER (2011)", status: "COMPLETED" }]);
    const r = await call("whats_next", { anime: "hunter x hunter", order: true });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Ask the user which one they mean");
  });

  test("a name only on the manga list gives the reading order", async () => {
    fake.seed([{ anime: "Oyasumi Punpun", status: "CURRENT" }]);
    const r = await call("whats_next", { anime: "Oyasumi Punpun", order: true });
    expect(r.text).toContain("reading order");
  });

  test("leaves an adult title out unless the user shows them", async () => {
    const sequel = fake.entries.get(112151)!;
    fake.entries.delete(sequel.mediaId);
    const movie = catalog.find((m) => m.id === 112151)!;
    movie.isAdult = true;
    try {
      expect(order((await call("whats_next", { anime: "demon slayer", order: true })).text)).not.toContain(112151);
    } finally {
      movie.isAdult = false;
    }
  });
});

describe("what's next for a show watched in seasons", () => {
  test("answers from the furthest season watched", async () => {
    const r = await call("whats_next", { anime: "demon slayer" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("it's the latest season you've completed");
    expect(r.text).toContain("Hashira Training");
    expect(fake.charged).toBeLessThanOrEqual(4);
  });

  test("also when season 1's title is the name exactly", async () => {
    fake.seed([{ anime: "Shingeki no Kyojin", status: "COMPLETED" }, { anime: "Shingeki no Kyojin Season 2", status: "COMPLETED" }]);
    const r = await call("whats_next", { anime: "Attack on Titan" });
    expect(r.text).toContain("it's the latest season you've completed");
    expect(r.text).toContain("Comes next: [99147] Attack on Titan Season 3");
    // A season named is that one.
    expect((await call("whats_next", { anime: "Attack on Titan season 1" })).text).toContain("[16498]");
  });

  test("and with a season planned that hasn't aired", async () => {
    fake.seed([{ anime: "Sousou no Frieren", status: "COMPLETED" }, { anime: "Sousou no Frieren 2nd Season", status: "COMPLETED" }, { anime: "Sousou no Frieren 3rd Season", status: "PLANNING" }]);
    const r = await call("whats_next", { anime: "frieren" });
    expect(r.isError).toBe(false);
  });

  test("also when a later season is in another format", async () => {
    const last = catalog.find((m) => m.id === 142329)!;
    for (const id of [112151, 145139, 166240]) fake.entries.delete(id);
    fake.seedActivity([{ anime: 101922, status: "completed", at: "2024-05-01T10:00:00Z" }, { anime: 142329, status: "completed", at: "2024-06-01T10:00:00Z" }]);
    last.format = "ONA";
    try {
      expect((await call("whats_next", { anime: "demon slayer" })).text).toContain("[142329]");
      expect((await call("watch_history", { anime: "demon slayer" })).text.match(/: completed$/gm)).toHaveLength(2);
    } finally {
      last.format = "TV";
    }
  });

  test("a movie watched since carries it on to the season after", async () => {
    for (const id of [142329, 145139, 166240]) fake.entries.delete(id);
    const r = await call("whats_next", { anime: "demon slayer" });
    expect(r.text).toContain("it's the latest of it you've completed");
    expect(r.text).toContain("Comes next: [142329]");
  });

  test("also after a later season", async () => {
    fake.seed([{ anime: 11757, status: "COMPLETED" }, { anime: 20594, status: "COMPLETED" }, { anime: 21403, status: "COMPLETED" }]);
    expect((await call("whats_next", { anime: "sword art online" })).text).toContain("Comes next: [100182]");
  });

  test("a season not watched comes before what follows a movie", async () => {
    for (const id of [112151, 145139, 166240, 142329]) fake.entries.delete(id);
    // Only the first season: the arc is next, whether as the movie or the series.
    expect((await call("whats_next", { anime: "demon slayer" })).text).toContain("Comes next: [129874]");
  });

  for (const status of ["PAUSED", "DROPPED"] as const) {
    test(`the furthest one ${status.toLowerCase()}, also when season 1's title is the name exactly`, async () => {
      fake.seed([{ anime: 16498, status, progress: 3 }, { anime: 20958, status, progress: 2 }]);
      const r = await call("whats_next", { anime: "Attack on Titan" });
      expect(r.text).toContain("the latest of its seasons on your list with that status");
      expect(r.text).toContain("[20958]");
    });
  }

  test("or when they're all on hold", async () => {
    for (const e of fake.entries.values()) Object.assign(e, { status: "PAUSED", progress: 2 });
    const r = await call("whats_next", { anime: "demon slayer" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("the latest of its seasons on your list with that status");
  });

  test("two seasons being watched is still a question", async () => {
    for (const id of [142329, 145139]) Object.assign(fake.entries.get(id)!, { status: "CURRENT", progress: 2 });
    expect((await call("whats_next", { anime: "demon slayer" })).text).toContain("Ask the user which one they mean");
  });

  test("a season named by its own title is that one, though it's the first listed", async () => {
    for (const id of [101922, 112151]) fake.entries.delete(id);
    const name = "demon slayer entertainment district arc";
    expect((await call("whats_next", { anime: name })).text).toMatch(/^Matched .+\n.+ \[142329\]$/m);
    expect((await call("watch_history", { anime: name })).text).not.toContain("entries of it");
  });

  test("a show with a short name is found whole too", async () => {
    const shows = [[101922, "Given"], [112151, "Given Film"], [142329, "Given 2"]] as const;
    const before = shows.map(([id]) => ({ ...catalog.find((m) => m.id === id)! }));
    for (const [id, name] of shows) Object.assign(catalog.find((m) => m.id === id)!, { title: { romaji: name, english: name, native: null }, synonyms: [] });
    for (const id of [145139, 166240]) fake.entries.delete(id);
    try {
      expect((await call("whats_next", { anime: "given" })).text).toContain("[142329]");
      expect((await call("watch_history", { anime: "given" })).text).toContain("the 3 entries of it on your list");
    } finally {
      for (const m of before) Object.assign(catalog.find((c) => c.id === m.id)!, m);
    }
  });

  test("asks when they are different shows", async () => {
    fake.seed([{ anime: "HUNTER×HUNTER", status: "COMPLETED" }, { anime: "HUNTER×HUNTER (2011)", status: "COMPLETED" }]);
    expect((await call("whats_next", { anime: "hunter x hunter" })).text).toContain("Ask the user which one they mean");
  });

  test("a change still asks which season", async () => {
    const r = await call("rate_anime", { anime: "demon slayer", score: 9 });
    expect(r.isError).toBe(true);
    expect(fake.writes).toHaveLength(0);
    expect((await call("remove_from_list", { anime: "demon slayer" })).text).toContain("Ask the user which one they mean");
  });
});

describe("history of a show watched in seasons", () => {
  beforeEach(() => {
    fake.seedActivity([
      { anime: "Kimetsu no Yaiba", status: "completed", at: "2024-05-01T10:00:00Z" },
      { anime: "Kimetsu no Yaiba: Mugen Ressha-hen", status: "completed", at: "2024-05-03T10:00:00Z" },
      { anime: "Kimetsu no Yaiba: Hashira Geiko-hen", status: "completed", at: "2025-01-03T10:00:00Z" },
      { anime: "ONE PIECE", status: "watched episode", progress: "4", at: "2025-02-03T10:00:00Z" },
    ]);
  });

  test("covers every season on the list, and the movies, in one answer", async () => {
    const r = await call("watch_history", { anime: "demon slayer" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('the 5 entries of it on your list');
    expect(r.text.match(/: completed$/gm)).toHaveLength(3);
    expect(r.text).toContain("Mugen Train");
    expect(r.text).not.toContain("ONE PIECE");
  });

  test("a movie beside a single season is part of it", async () => {
    for (const id of [142329, 145139, 166240]) fake.entries.delete(id);
    const r = await call("watch_history", { anime: "demon slayer" });
    expect(r.text).toContain("the 2 entries of it on your list");
    expect(r.text).toContain("Mugen Train");
    expect((await call("watch_history", { anime: "demon slayer mugen train" })).text.match(/: completed$/gm)).toHaveLength(1);
  });

  test("everything of it listed is found, past the seasons the name ties on", async () => {
    fake.seed([178788, 195200, 195201].map((anime) => ({ anime, status: "PLANNING" as const })));
    expect((await call("watch_history", { anime: "demon slayer" })).text).toContain("the 8 entries of it on your list");
  });

  test("also past seasons that aren't listed", async () => {
    fake.seed([{ anime: 20464, status: "COMPLETED" }, { anime: 20992, status: "COMPLETED" }, { anime: 153658, status: "COMPLETED" }]);
    expect((await call("watch_history", { anime: "haikyuu" })).text).toContain("the 3 entries of it on your list");
  });

  test("also when the first season is in another format than the one matched", async () => {
    const first = catalog.find((m) => m.id === 101922)!;
    for (const id of [112151, 145139, 166240]) fake.entries.delete(id);
    first.format = "ONA";
    try {
      expect((await call("watch_history", { anime: "demon slayer" })).text).toContain("the 2 entries of it on your list");
    } finally {
      first.format = "TV";
    }
  });

  test("a movie asked for is never answered with the whole show or a season", async () => {
    fake.seed([{ anime: 178788, status: "COMPLETED" }]);
    for (const tool of ["watch_history", "whats_next"]) {
      const { text } = await call(tool, { anime: "demon slayer movie" });
      expect(text).toContain("Ask the user which one they mean");
      expect(text).toContain("[112151]");
      expect(text).toContain("[178788]");
      expect(text).not.toContain("[101922]");
    }
  });

  test("an arc told as a movie and as a series is those two, not the show", async () => {
    fake.entries.delete(101922);
    fake.entries.delete(166240);
    fake.seed([{ anime: 129874, status: "COMPLETED" }]);
    const name = "demon slayer mugen train";
    expect((await call("watch_history", { anime: name })).text).not.toContain("Swordsmith");
    expect((await call("whats_next", { anime: name })).text).not.toContain("Swordsmith");
  });

  test("a name only later seasons have means those", async () => {
    fake.seed([16498, 110277, 131681].map((anime) => ({ anime, status: "COMPLETED" as const })));
    expect((await call("watch_history", { anime: "attack on titan final season" })).text).toContain(
      "the 2 entries of it on your list: Attack on Titan Final Season; Attack on Titan Final Season Part 2.",
    );
  });

  test("a season planned that hasn't aired doesn't make it a question", async () => {
    fake.seed([{ anime: "Sousou no Frieren", status: "COMPLETED" }, { anime: "Sousou no Frieren 2nd Season", status: "COMPLETED" }, { anime: "Sousou no Frieren 3rd Season", status: "PLANNING" }]);
    const r = await call("watch_history", { anime: "frieren" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("the 3 entries of it on your list");
  });

  test("a season named still means that one", async () => {
    const r = await call("watch_history", { anime: "demon slayer season 1" });
    expect(r.text.match(/: completed$/gm)).toHaveLength(1);
  });

  test("finished dates too", async () => {
    fake.entries.get(142329)!.completedAt = { year: 2024, month: 8, day: 2 };
    const r = await call("watch_history", { anime: "demon slayer", finished: true });
    expect(r.text.match(/^- /gm)).toHaveLength(4);
  });
});

describe("every show in the catalog told in several entries", () => {
  const byId = new Map(catalog.map((m) => [m.id, m]));
  const joined = (id: number) => {
    const ids = new Set([id]);
    for (const i of ids) {
      for (const e of byId.get(i)?.relations?.edges ?? []) {
        if ((e.relationType === "SEQUEL" || e.relationType === "PREQUEL") && byId.has(e.node.id)) ids.add(e.node.id);
      }
    }
    return [...ids];
  };
  const airs = (id: number) => Date.UTC(byId.get(id)!.startDate?.year ?? 9999, (byId.get(id)!.startDate?.month ?? 12) - 1);
  const seen = new Set<number>();
  const shows = catalog.flatMap((m) => {
    if (m.type === "MANGA" || seen.has(m.id)) return [];
    const ids = joined(m.id);
    for (const id of ids) seen.add(id);
    const out = ids.filter((id) => byId.get(id)!.status !== "NOT_YET_RELEASED").sort((a, b) => airs(a) - airs(b));
    const first = out.find((id) => ["TV", "ONA", "TV_SHORT"].includes(byId.get(id)!.format ?? ""));
    // Bakemonogatari's sequels have names of their own, so its name means it alone.
    return first && out.length > 1 && first !== 5081 ? [{ name: byId.get(first)!.title.english ?? byId.get(first)!.title.romaji!, ids: out }] : [];
  });

  test("its name covers all of them, at a few requests", async () => {
    expect(shows.length).toBeGreaterThan(20);
    for (const { name, ids } of shows) {
      const fake = new FakeAniList().seed(ids.map((anime) => ({ anime, status: "COMPLETED" as const })));
      const { call } = await connect(fake);
      const history = await call("watch_history", { anime: name });
      expect([name, history.text.match(/(\d+) entries of it on your list/)?.[1]]).toEqual([name, String(ids.length)]);
      const next = await call("whats_next", { anime: name });
      expect([name, next.isError]).toEqual([name, false]);
      expect(fake.charged).toBeLessThanOrEqual(8);
    }
  });
});

test("\"the movie\" of a show with several, none listed, asks which", async () => {
  const fake = new FakeAniList().seed([{ anime: "Kimetsu no Yaiba", status: "COMPLETED" }]);
  const { call } = await connect(fake);
  for (const [tool, args] of [["whats_next", {}], ["watch_history", {}]] as const) {
    const r = await call(tool, { anime: "demon slayer movie", ...args });
    expect(r.text).toContain("equally well");
    expect(r.text).not.toContain("first season");
  }
  expect(fake.writes).toEqual([]);
});
