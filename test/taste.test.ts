/** What the user likes, measured against their own average, and the picks made from it. */
import { beforeEach, describe, expect, test } from "bun:test";
import { forgetTagCollection, type ListItem, type ListStatus, type Media } from "../src/anilist";
import { sameShow, tasteOf } from "../src/taste";
import { PERSONA } from "./fixtures/persona";
import { connect, type Connected } from "./support/connect";
import { catalog, FakeAniList } from "./support/fake-anilist";

let id = 0;
/** A list entry with only what a taste reads. */
const entry = (genres: string[], score: number, status: ListStatus = "COMPLETED", repeat = 0) =>
  ({ status, score, repeat, media: { id: ++id, genres } }) as unknown as ListItem;
const many = (n: number, genres: string[], score: number, status?: ListStatus) => Array.from({ length: n }, () => entry(genres, score, status));
const value = (entries: ListItem[], genre: string) => tasteOf(entries).genres.find((g) => g.name === genre)!.value;

describe("taste", () => {
  test("is measured against the user's own average, not a fixed score", () => {
    // Everything rated 7 or more, but Mecha is what they rate lowest.
    const list = [...many(20, ["Drama"], 9), ...many(20, ["Action"], 8), ...many(20, ["Mecha"], 7)];
    expect(tasteOf(list).genres.map((g) => g.name)).toEqual(["Drama", "Action", "Mecha"]);
    expect(value(list, "Drama")).toBeGreaterThan(0.5);
    expect(value(list, "Mecha")).toBeLessThan(-0.5);
  });

  test("someone who rates everything alike likes nothing more, however high or low", () => {
    for (const score of [9, 5]) {
      const list = [...many(3, ["Drama"], score), ...many(2, ["Action"], score)];
      expect(tasteOf(list).genres.map((g) => g.value)).toEqual([0, 0]);
    }
  });

  test("having more titles isn't liking them more", () => {
    const list = [...many(100, ["Comedy"], 8), ...many(10, ["Drama"], 9)];
    expect(value(list, "Drama")).toBeGreaterThan(value(list, "Comedy"));
    expect(Math.abs(value(list, "Comedy"))).toBeLessThan(0.1);
  });

  test("a few titles say less than many", () => {
    const list = [...many(30, ["Action"], 7), ...many(1, ["Horror"], 10), ...many(12, ["Drama"], 9.5)];
    expect(value(list, "Drama")).toBeGreaterThan(value(list, "Horror"));
  });

  test("a drop counts against a genre, a rewatch for it, a plan for nothing", () => {
    const base = many(10, ["Action"], 7);
    expect(value([...base, ...many(3, ["Sports"], 0, "DROPPED")], "Sports")).toBeLessThan(-0.5);
    // Rated well and still dropped: not a like.
    expect(value([...base, ...many(3, ["Sports"], 9, "DROPPED")], "Sports")).toBeLessThan(0);
    expect(value([...base, entry(["Sports"], 7, "COMPLETED", 2)], "Sports")).toBeGreaterThan(value([...base, entry(["Sports"], 7)], "Sports"));
    expect(tasteOf([...base, ...many(3, ["Sports"], 0, "PLANNING")]).genres.map((g) => g.name)).toEqual(["Action"]);
  });

  test("with no ratings, what's finished most comes first", () => {
    const list = [...many(9, ["Romance"], 0), ...many(2, ["Action"], 0), entry(["Horror"], 0, "DROPPED")];
    const taste = tasteOf(list);
    expect(taste.mean).toBeNull();
    expect(taste.genres.map((g) => g.name)).toEqual(["Romance", "Action", "Horror"]);
  });

  test("counts tags about the story, not about how it's made or 18+ ones", () => {
    const [a, b] = [entry(["Drama"], 10), entry(["Drama"], 6)];
    const tag = (name: string, rank: number) => ({ name, rank });
    const tags = new Map([
      [a!.media.id, [tag("Iyashikei", 90), tag("CGI", 90), tag("Nudity", 90), tag("Ninja", 20)]],
      [b!.media.id, [tag("War", 80)]],
    ]);
    const known = [
      { name: "Iyashikei", category: "Theme-Slice of Life", isAdult: false },
      { name: "War", category: "Theme-Action", isAdult: false },
      { name: "Ninja", category: "Cast-Traits", isAdult: false },
      { name: "CGI", category: "Technical", isAdult: false },
      { name: "Nudity", category: "Theme-Other", isAdult: true },
    ];
    expect(tasteOf([a!, b!], tags, known).tags.map((t) => t.name)).toEqual(["Iyashikei", "War"]);
  });
});

describe("one of each show", () => {
  const show = (id: number, romaji: string, related: number[] = []) =>
    ({ id, title: { romaji, english: null, native: null }, relations: { edges: related.map((n) => ({ relationType: "SIDE_STORY", node: { id: n } })) } }) as unknown as Media;
  const same = (a: string, b: string) => sameShow(show(1, a), show(2, b)) && sameShow(show(2, b), show(1, a));

  test("titles that only start alike are different shows", () => {
    expect(same("Kimi no Na wa.", "Kimi no Suizou wo Tabetai")).toBe(false);
    expect(same("Boku no Hero Academia", "Boku no Kokoro no Yabai Yatsu")).toBe(false);
    expect(same("Monster", "Monster Musume no Iru Nichijou")).toBe(false);
  });

  test("seasons, parts, films and subtitles are the same show", () => {
    expect(same("Shingeki no Kyojin", "Shingeki no Kyojin Season 3 Part 2")).toBe(true);
    expect(same("Shingeki no Kyojin Season 2", "Shingeki no Kyojin Season 3")).toBe(true);
    expect(same("Mob Psycho 100 II", "Mob Psycho 100")).toBe(true);
    expect(same("Haikyuu!! 2nd Season", "Haikyuu!!")).toBe(true);
    expect(same("Kimetsu no Yaiba: Yuukaku-hen", "Kimetsu no Yaiba: Hashira Geiko-hen")).toBe(true);
  });

  test("so are ones AniList relates, to each other or to the same title", () => {
    expect(sameShow(show(1, "Bakemonogatari", [2]), show(2, "Kizumonogatari"))).toBe(true);
    expect(sameShow(show(1, "Bakemonogatari", [9]), show(2, "Kizumonogatari", [9]))).toBe(true);
    expect(sameShow(show(1, "Bakemonogatari", [8]), show(2, "Kizumonogatari", [9]))).toBe(false);
  });
});

let fake: FakeAniList;
let call: Connected["call"];
beforeEach(async () => {
  forgetTagCollection();
  fake = new FakeAniList().seed(PERSONA);
  ({ call } = await connect(fake));
});

const ids = (text: string) => [...text.matchAll(/^\[(\d+)\]/gm)].map((m) => Number(m[1]));
const media = (n: number) => catalog.find((m) => m.id === n)!;

describe("personalized picks", () => {
  test("say which loved show's fans recommend them, and only from shows they like", async () => {
    const r = await call("search_anime", { personalized: true });
    expect(r.text).toContain("recommended by fans of Frieren: Beyond Journey’s End (you gave it 9.5/10)");
    expect(r.text).not.toContain("fans of VINLAND SAGA");
    expect(r.text).toMatch(/matches your taste for \w/);
    expect([...fake.unmodeled]).toEqual([]);
  });

  test("take notOnMyList, which they always are, as asking for the same thing", async () => {
    const plain = await call("search_anime", { personalized: true });
    expect(await call("search_anime", { personalized: true, notOnMyList: true })).toEqual(plain);
    expect((await call("search_anime", { personalized: true, year: 2020 })).text).toContain("call again without `year`");
  });

  test("are shows to start: nothing listed, no later seasons, no extras of listed shows, one of each franchise", async () => {
    const picked = ids((await call("search_anime", { personalized: true, limit: 25 })).text);
    expect(picked.length).toBeGreaterThan(4);
    for (const n of picked) {
      expect(fake.entries.has(n)).toBe(false);
      const related = media(n).relations.edges;
      expect(related.some((e) => e.relationType === "PREQUEL" && e.node.type === "ANIME")).toBe(false);
      expect(related.some((e) => fake.entries.has(e.node.id) && e.relationType !== "CHARACTER" && e.relationType !== "OTHER")).toBe(false);
    }
    const franchises = picked.map((n) => media(n).franchise);
    expect(new Set(franchises).size).toBe(franchises.length);
  });

  test("genre and exclude hold for what fans recommend too", async () => {
    const r = await call("search_anime", { personalized: true, genres: ["Action"], exclude: ["Demons", "Comedy"], limit: 25 });
    const picked = ids(r.text);
    expect(picked.length).toBeGreaterThan(0);
    for (const n of picked) {
      expect(media(n).genres).toContain("Action");
      expect(media(n).genres).not.toContain("Comedy");
      expect((media(n).tags ?? []).map((t) => t.name)).not.toContain("Demons");
    }
  });

  test("an unknown tag to exclude is refused with the closest ones", async () => {
    const r = await call("search_anime", { personalized: true, exclude: ["Demonz"] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Closest: Demons");
  });

  test("take no more requests however long the list, and still answer when the extras can't be read", async () => {
    await call("search_anime", { personalized: true });
    // Viewer, list, the list's tags, recommendations, and a page of shows with AniList's tag list.
    expect(fake.charged).toBe(6);
    await call("search_anime", { personalized: true });
    expect(fake.charged).toBe(8);

    const broken = new FakeAniList().seed(PERSONA);
    const answer = broken.fetch;
    broken.fetch = (url, init) =>
      /recommendations|mediaId media/.test(String(init.body))
        ? Promise.resolve(Response.json({ errors: [{ message: "nope", status: 400 }], data: null }, { status: 400 }))
        : answer(url, init);
    const r = await (await connect(broken)).call("search_anime", { personalized: true });
    expect(r.isError).toBe(false);
    expect(ids(r.text).length).toBeGreaterThan(0);
    // And says so.
    expect(r.text).toContain("Picked without what fans of their favorites recommend");
    expect((await call("search_anime", { personalized: true })).text).not.toContain("Picked without");
    // Also when nothing is left to pick.
    const none = await (await connect(broken)).call("search_anime", { personalized: true, genres: ["Mahou Shoujo", "Mecha", "Sports"] });
    expect(none.text).toContain("No new matches in the sampled titles. Try different genres. Looked without what fans of their favorites recommend");
  });

  test("leave out adult shows unless the user's settings show them", async () => {
    const pick = ids((await call("search_anime", { personalized: true })).text)[0]!;
    media(pick).isAdult = true;
    try {
      expect(ids((await call("search_anime", { personalized: true, limit: 25 })).text)).not.toContain(pick);
    } finally {
      media(pick).isAdult = false;
    }
  });
});

describe("taste report", () => {
  test("ranks genres against the user's average and names tags", async () => {
    for (const e of fake.entries.values()) {
      const m = media(e.mediaId);
      if (e.status === "COMPLETED") e.scoreRaw = m.genres.includes("Drama") ? 95 : 65;
    }
    const r = await call("search_my_list", { report: "taste" });
    expect(r.text).toContain("ratings (average ");
    expect(r.text).toMatch(/^Drama · above your average \(\+\d\.\d\) · \d+ titles, \d+ rated \(9\.\d\/10\), \d dropped$/m);
    expect(r.text).toContain("below your average");
    expect(r.text).toContain("Tags you like most: ");
    expect([...fake.unmodeled]).toEqual([]);
  });

  test("a show added since is counted, though its tags weren't kept", async () => {
    await call("search_my_list", { report: "taste" });
    const reads = () => fake.calls.filter((c) => c.query.includes("mediaId media { tags")).length;
    await call("search_my_list", { report: "taste" });
    expect(reads()).toBe(1);
    await call("add_to_list", { anime: "chainsaw man", status: "CURRENT" });
    await call("search_my_list", { report: "taste" });
    expect(reads()).toBe(2);
  });
});

test("a recommendation AniList lost doesn't stop the picks", async () => {
  const fake = new FakeAniList().seed([{ anime: "Sousou no Frieren", status: "COMPLETED", score: 10 }]);
  const real = fake.fetch;
  let lost = 0;
  fake.fetch = async (url, init) => {
    const res = await real(url, init);
    return new Response((await res.text()).replace(/"recommendations":\{"nodes":\[/g, (m) => (lost++, `${m}null,`)).replaceAll("[null,]", "[null]"), res);
  };
  const { call } = await connect(fake);
  for (const args of [{ personalized: true }, { similarTo: "frieren" }]) {
    lost = 0;
    const r = await call("search_anime", args);
    expect(lost).toBeGreaterThan(0);
    expect(r.isError).toBe(false);
  }
});
