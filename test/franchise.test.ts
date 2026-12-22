/** Questions about a whole show: its watch order, what's next, and its history, without asking which season. */
import { beforeEach, describe, expect, test } from "bun:test";
import { connect, type Connected } from "./support/connect";
import { FakeAniList } from "./support/fake-anilist";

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
    expect(steps.length).toBeLessThanOrEqual(4);
    // Viewer, list and search, then those.
    expect(fake.charged).toBeLessThanOrEqual(7);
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
    const { catalog } = await import("./support/fake-anilist");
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
    const { catalog } = await import("./support/fake-anilist");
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

  test("or when they're all on hold", async () => {
    for (const e of fake.entries.values()) Object.assign(e, { status: "PAUSED", progress: 2 });
    const r = await call("whats_next", { anime: "demon slayer" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("the latest of its seasons on your list with that status");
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
