/** search_my_list's reports: stats with rewatches, and comparisons with another user. */
import { describe, expect, test } from "bun:test";
import { connect } from "./support/connect";
import { catalog, FakeAniList, findMedia, type SeedEntry } from "./support/fake-anilist";

const FRIEREN = findMedia("Sousou no Frieren").id;
const CSM_MANGA = findMedia(105778).id;

async function report(fake: FakeAniList, args: Record<string, unknown>) {
  const { call } = await connect(fake);
  const result = await call("search_my_list", args);
  expect([...fake.unmodeled]).toEqual([]);
  return result;
}

describe("stats count what was rewatched", () => {
  // Frieren: 28 episodes of 24 minutes.
  const stats = async (entry: Partial<SeedEntry>, more: Record<string, unknown> = {}, args = {}) => {
    const fake = new FakeAniList().seed([{ anime: FRIEREN, status: "COMPLETED", ...entry }]);
    Object.assign(fake.entries.get(FRIEREN)!, more);
    return (await report(fake, { report: "stats", ...args })).text;
  };
  const minutes = findMedia(FRIEREN).duration!;
  const hours = (episodes: number) => ((episodes * minutes) / 60).toFixed(1);

  test("never rewatched", async () => {
    expect(await stats({})).toContain(`Watched: 28 episodes, ~${hours(28)} hours where runtime is known.`);
  });

  test("rewatched twice", async () => {
    expect(await stats({}, { repeat: 2 })).toContain(`Watched: 84 episodes, 56 of them rewatches, ~${hours(84)} hours`);
  });

  test("partway through a rewatch: the first time through counts too, and isn't the rewatch", async () => {
    expect(await stats({ status: "REPEATING", progress: 5 })).toContain("Watched: 33 episodes, 5 of them rewatches");
    expect(await stats({ status: "REPEATING", progress: 5 }, { repeat: 1 })).toContain("Watched: 61 episodes, 33 of them rewatches");
  });

  test("a yearly recap counts each title once, as nothing says when it was rewatched", async () => {
    const more = { repeat: 2, completedAt: { year: 2026, month: 2, day: 1 } };
    expect(await stats({}, more, { report: undefined, recapYear: 2026 })).toContain("Watched: 28 episodes, ~");
  });

  test("a manga whose length AniList doesn't know counts only what was read", async () => {
    const fake = new FakeAniList().seed([{ anime: CSM_MANGA, status: "REPEATING", progress: 10 }]);
    const last = findMedia(CSM_MANGA).chapters ?? 0;
    const { text } = await report(fake, { report: "stats", type: "manga" });
    expect(text).toContain(`Read: ${10 + last} chapters`);
  });
});

describe("compared with someone else", () => {
  const shows = catalog.filter((m) => m.format === "TV" && m.status === "FINISHED" && !m.isAdult).slice(0, 12);
  const rated = (scores: number[]): SeedEntry[] => scores.map((score, i) => ({ anime: shows[i]!.id, status: "COMPLETED", score }));
  const compare = (mine: SeedEntry[], theirs: SeedEntry[], setup: (f: FakeAniList) => void = () => {}) => {
    const fake = new FakeAniList().seed(mine).seedFriend("Mika", theirs);
    setup(fake);
    return report(fake, { compareWith: "Mika" });
  };

  test("says how alike the ratings are, whatever each one's scale", async () => {
    // Mika rates two points lower, in the same order.
    expect((await compare(rated([10, 9, 8, 7, 6, 5]), rated([8, 7, 6, 5, 4, 3]))).text).toContain("How alike: you like the same things (your ratings correlate 1.00");
    expect((await compare(rated([10, 9, 8, 7, 6, 5]), rated([3, 4, 5, 6, 7, 8]))).text).toContain("you tend to like opposite things");
    // Too few to say, and nothing to say when one gives everything the same.
    expect((await compare(rated([10, 9]), rated([8, 7]))).text).not.toContain("How alike");
    expect((await compare(rated([10, 9, 8, 7, 6]), rated([7, 7, 7, 7, 7]))).text).not.toContain("How alike");
  });

  test("names the biggest disagreements, widest first", async () => {
    const { text } = await compare(rated([10, 3, 8]), rated([8, 9, 7]));
    const line = text.split("\n").find((l) => l.startsWith("Biggest disagreements"))!;
    expect(line).toMatch(/\(you 3, them 9\), .*\(you 10, them 8\)$/);
  });

  test("leaves out the user's private entries everywhere", async () => {
    const { text } = await compare([{ anime: shows[0]!.id, status: "PLANNING" }], rated([9]), (f) => {
      f.entries.get(shows[0]!.id)!.private = true;
    });
    expect(text).toContain("share 0 visible");
    expect(text).not.toContain(`[${shows[0]!.id}]`);
  });

  test("lists what they loved and the user hasn't started, planned ones marked", async () => {
    const mine: SeedEntry[] = [
      { anime: shows[0]!.id, status: "PLANNING" },
      { anime: shows[1]!.id, status: "DROPPED" },
    ];
    const { text } = await compare(mine, rated([9, 10, 8, 7]));
    const loved = text.split("Mika rated 8 or higher and you haven't seen (2):\n")[1]!.split("\n");
    expect(loved).toHaveLength(2);
    expect(loved[0]).toContain(`[${shows[0]!.id}]`);
    expect(loved[0]).toEndWith("they gave 9/10, on your plan to watch");
    expect(loved[1]).toContain(`[${shows[2]!.id}]`);
  });

  test("neither side's private entries nor hidden adult titles show", async () => {
    const adult = shows[2]!;
    adult.isAdult = true;
    try {
      const { text } = await compare(rated([9]), rated([9, 10, 10]), (f) => {
        f.entries.get(shows[0]!.id)!.private = true;
        f.friends.get("mika")!.get(shows[1]!.id)!.private = true;
      });
      expect(text).not.toMatch(/\[\d+\]/);
      expect(text).toContain("share 0 visible anime titles");
    } finally {
      adult.isAdult = false;
    }
  });

  test("an unknown username is said plainly", async () => {
    const r = await report(new FakeAniList(), { compareWith: "nobody" });
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toStartWith(`AniList has no user "nobody", or their list isn't public.`);
  });
});
