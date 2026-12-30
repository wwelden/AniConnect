/**
 * What requests cost against AniList's rate limit, which counts every lookup in a request rather
 * than every HTTP request. The fake charges as AniList does (see `chargeOf`), so these check that
 * AniConnect books what it is charged, and that an import bigger than a minute's worth says what's left.
 */
import { describe, expect, test } from "bun:test";
import { parse } from "graphql";
import { RateLimiter } from "../src/anilist";
import { HISTORY, MANGA_PERSONA, PERSONA } from "./fixtures/persona";
import { connect, NOW } from "./support/connect";
import { catalog, chargeOf, FakeAniList } from "./support/fake-anilist";

const personaFake = () => new FakeAniList().seed([...PERSONA, ...MANGA_PERSONA]).seedActivity(HISTORY);

/** A limiter that adds up what is booked and given back. */
class CountingLimiter extends RateLimiter {
  booked = 0;
  override book(now: number, deadline?: number, owner?: string, cost = 1) {
    const slot = super.book(now, deadline, owner, cost);
    if ("at" in slot) this.booked += cost;
    return slot;
  }
}

describe("a request books what AniList charges for it", () => {
  test("AniList counts each lookup, not each request", () => {
    const charge = (q: string) => chargeOf(parse(q));
    expect(charge("{ Viewer { id } }")).toBe(1);
    expect(charge("{ Page { pageInfo { total } media { id relations { edges { node { id } } } } } }")).toBe(1);
    expect(charge("{ a: Page { media { id } } b: Page { media { id } } }")).toBe(2);
    expect(charge("{ Page { a: media { id } b: media { id } } }")).toBe(2);
    expect(charge("{ MediaTagCollection { name } Page { media { id } } }")).toBe(2);
    expect(charge("{ Viewer { favourites { anime(page: 1, perPage: 25) { nodes { id } } manga(page: 1, perPage: 25) { nodes { id } } } } }")).toBe(1);
  });

  const calls: [string, string, Record<string, unknown>][] = [
    ["one name", "search_anime", { query: "frieren" }],
    ["tags, with AniList's tag list", "search_anime", { tags: ["Isekai"] }],
    ["the week's schedule", "search_anime", { airing: "week" }],
    ["today's schedule", "search_anime", { airing: "today" }],
    ["picks", "search_anime", { personalized: true }],
    ["similar shows", "search_anime", { similarTo: "frieren" }],
    ["similar shows by ID", "search_anime", { similarTo: 154587 }],
    ["what's next", "whats_next", {}],
    ["what's next by anime ID", "whats_next", { anime: 154587 }],
    ["what's next by manga ID", "whats_next", { anime: 118586 }],
    ["watch order", "whats_next", { anime: "naruto", order: true }],
    ["cast by ID", "look_up", { find: "cast", name: 154587 }],
    ["history", "watch_history", { period: "this week" }],
    ["my list tags", "search_my_list", { tags: ["Iyashikei"] }],
    ["favorites list", "search_my_list", { favorites: true }],
    ["set favorite by ID", "set_favorite", { anime: 154587 }],
    ["remove favorite by name (combined anime+manga)", "set_favorite", { anime: "mob psycho", favorite: false }],
    ["several names", "update_shows", { dryRun: true, addOnly: true, updates: ["re zero", "chainsaw man", "steins gate", "mushoku tensei"].map((anime) => ({ anime })) }],
    ["a write", "set_progress", { anime: "jjk", episodes: 4 }],
  ];
  for (const [what, tool, args] of calls) {
    test(what, async () => {
      const fake = personaFake().seedFavorites(["Mob Psycho 100"]);
      const limiter = new CountingLimiter(1000);
      const r = await (await connect(fake, limiter)).call(tool, args);
      expect(r.isError).toBe(false);
      expect(limiter.booked).toBe(fake.charged);
      expect([...fake.unmodeled]).toEqual([]);
    });
  }
});

describe("booking several at once", () => {
  test("they take that many of the minute's slots, or wait until all fit", () => {
    const limiter = new RateLimiter(10);
    expect(limiter.book(0, undefined, "a", 7)).toEqual({ at: 0 });
    expect(limiter.book(1_000, undefined, "a", 4)).toEqual({ waitMs: 59_000 });
    expect(limiter.book(1_000, undefined, "a", 3)).toEqual({ at: 1_000 });
    expect(limiter.book(31_000, undefined, "a", 7)).toEqual({ at: 60_000 });
  });

  test("a request bigger than the whole limit waits for an empty minute rather than forever", () => {
    const limiter = new RateLimiter(3);
    expect(limiter.book(0, undefined, "a", 1)).toEqual({ at: 0 });
    expect(limiter.book(40_000, undefined, "a", 5)).toEqual({ at: 60_000 });
  });

  test("giving a request's slots back gives them all back", () => {
    const limiter = new RateLimiter(5);
    limiter.book(0, undefined, "a", 5);
    limiter.move(0, null, "a", 5);
    expect(limiter.book(0, undefined, "a", 5)).toEqual({ at: 0 });
  });

  test("half the minute is a user's fair share, however few requests it comes in", () => {
    const limiter = new RateLimiter(30);
    limiter.book(0, undefined, "b");
    expect(limiter.book(0, undefined, "a", 14)).toEqual({ at: 0 });
    expect(limiter.book(10_000, undefined, "a", 2)).toEqual({ waitMs: 50_000 });
    expect(limiter.book(10_000, undefined, "a", 1)).toEqual({ at: 10_000 });
  });
});

describe("an import bigger than a minute's worth", () => {
  // 50 different shows, first seasons where the title is enough to name one.
  const names = catalog.filter((m) => m.title.english).slice(0, 50).map((m) => m.title.english!);

  test("is never turned away by AniList, and says which names are left and when to send them", async () => {
    const fake = new FakeAniList();
    fake.limitPerMinute = 30;
    const { call } = await connect(fake, new RateLimiter(30));
    const first = await call("update_shows", { dryRun: true, addOnly: true, updates: names.map((anime) => ({ anime })) });
    expect(fake.overLimit).toBe(0);
    expect(first.isError).toBe(false);
    const left = /; (\d+) not checked yet\./.exec(first.text);
    expect(left).not.toBeNull();
    const line = first.text.split("\n").find((l) => l.startsWith("Not checked, as AniList's rate limit is used up for now: "))!;
    const rest = [...line.matchAll(/"([^"]+(?:"[^",]+")?[^"]*)"(?=, "|\. Call)/g)].map((m) => m[1]!);
    expect(rest).toHaveLength(Number(left![1]));
    const seconds = Number(/in (\d+) seconds\.$/.exec(line)![1]);
    expect(seconds).toBeGreaterThan(0);
    expect(seconds).toBeLessThanOrEqual(60);
    // One line for all of them, not an error each.
    expect(first.text.match(/rate limit/g)).toHaveLength(1);
  });

  test("a save says the same, and what was saved stays", async () => {
    const fake = new FakeAniList();
    fake.limitPerMinute = 9;
    const { call } = await connect(fake, new RateLimiter(9));
    const updates = ["Frieren: Beyond Journey's End", "Chainsaw Man", "Steins;Gate", "Dan Da Dan", "One Piece", "Naruto"].map((anime) => ({ anime }));
    const r = await call("update_shows", { addOnly: true, updates });
    expect(fake.overLimit).toBe(0);
    const saved = Number(/^Saved (\d) of 6 updates/.exec(r.text)?.[1] ?? 0);
    expect(fake.entries.size).toBe(saved);
    expect(r.text).toMatch(/Not changed, as AniList's rate limit is used up for now: .*Call again with just/);
  });
});

test("a day's schedule is one page when that's all there is", async () => {
  const fake = personaFake();
  await (await connect(fake)).call("search_anime", { airing: "today" });
  expect(fake.calls.filter((c) => c.query.includes("airingSchedules")).map((c) => c.query.match(/airingSchedules/g)!.length)).toEqual([1]);
});

test("a day with more than a page of episodes reads the rest", async () => {
  const fake = personaFake();
  const start = NOW / 1000 + 3600;
  fake.airings = Array.from({ length: 60 }, (_, i) => ({ mediaId: catalog[i]!.id, episode: 1, airingAt: start + i }));
  const r = await (await connect(fake)).call("search_anime", { airing: "today", limit: 25 });
  expect(fake.calls.filter((c) => c.query.includes("airingSchedules"))).toHaveLength(2);
  expect(r.text).not.toContain("only the first");
});
