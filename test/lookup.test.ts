/** look_up: casts, staff and reviews of a show, and what a person, character or studio has done. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, test } from "bun:test";
import { AniListClient } from "../src/anilist";
import { looseName, lookupId } from "../src/lookup";
import { createServer } from "../src/server";
import { connect, NOW } from "./support/connect";
import { catalog, FakeAniList, findMedia } from "./support/fake-anilist";

const seeded = () =>
  new FakeAniList().seed([
    { anime: "Sousou no Frieren", status: "COMPLETED", score: 9 },
    { anime: "SPY×FAMILY", status: "PAUSED", progress: 7 },
  ]);

async function lookUp(args: Record<string, unknown>, fake = seeded()) {
  const { call } = await connect(fake);
  const result = await call("look_up", args);
  expect([...fake.unmodeled]).toEqual([]);
  expect(fake.writes).toEqual([]);
  return result;
}

/** Changes AniList's answers to look_up's own requests, which its schema lets have gaps. */
function withGaps(fake: FakeAniList, about: RegExp, change: (json: string) => string) {
  const answer = fake.fetch;
  fake.fetch = async (url, init) => {
    const res = await answer(url, init);
    return about.test(String(init.body)) ? new Response(change(await res.text()), res) : res;
  };
  return fake;
}

describe("what AniList leaves out", () => {
  const nameless = (json: string) => json.replace(/"name":\{[^{}]*\}/g, '"name":null');

  test("a missing voice, character or name doesn't lose the rest of a cast", async () => {
    const gaps = (json: string) => {
      const body = JSON.parse(json);
      const { edges } = body.data.Media.characters;
      edges[0].voiceActors.unshift(null);
      edges[1].node.name = null;
      edges[1].voiceActors = null;
      edges.push(null, { role: "MAIN", node: null, voiceActors: [] });
      return JSON.stringify(body);
    };
    const { text, isError } = await lookUp({ find: "cast", name: "frieren", limit: 2 }, withGaps(seeded(), /characters\(sort/, gaps));
    expect(isError).toBe(false);
    expect(text).toContain("Frieren [176754], main: Atsumi Tanezaki [112215]\nUnnamed [183965], main: no Japanese voice listed\nMore: page 2.");
  });

  test("a whole missing list reads as none", async () => {
    const none = (json: string) => JSON.stringify({ ...JSON.parse(json), data: { Media: { characters: null, staff: null, studios: null, reviews: null, stats: null, averageScore: null } } });
    const about = /characters\(sort|staff\(sort|reviews\(sort/;
    expect((await lookUp({ find: "cast", name: "frieren" }, withGaps(seeded(), about, none))).text).toContain("AniList lists no characters");
    expect((await lookUp({ find: "staff", name: "frieren" }, withGaps(seeded(), about, none))).text).toContain("AniList lists no staff");
    expect((await lookUp({ find: "reviews", name: "frieren" }, withGaps(seeded(), about, none))).text).toContain("No reviews yet.");
  });

  test("scores AniList doesn't give a value for aren't counted", async () => {
    const add = (json: string) => json.replace('"scoreDistribution":[', '"scoreDistribution":[null,{"score":null,"amount":900000},');
    const { text } = await lookUp({ find: "reviews", name: "frieren", limit: 1 }, withGaps(seeded(), /scoreDistribution/, add));
    expect(text).toMatch(/Of \d+ scores: 83% gave 9-10/);
  });

  test("a person or character without a name is shown by ID", async () => {
    const person = await lookUp({ find: "person", name: 112215 }, withGaps(seeded(), /characterMedia/, nameless));
    expect(person.isError).toBe(false);
    expect(person.text).toContain("Unnamed [112215]");
    const character = await lookUp({ find: "character", name: 176754 }, withGaps(seeded(), /titlesMine/, nameless));
    expect(character.isError).toBe(false);
    expect(character.text).toContain("Unnamed [176754]");
  });
});

describe("a show", () => {
  test("cast: each character with their voice, in the language asked for", async () => {
    const { text } = await lookUp({ find: "cast", name: "frieren", limit: 2 });
    expect(text).toContain("Frieren [176754], main: Atsumi Tanezaki [112215]\nFern [183965], main: Kana Ichinose [124390]\nMore: page 2.");
    expect((await lookUp({ find: "cast", name: "frieren", limit: 1, language: "ENGLISH" })).text).toContain("Frieren [176754], main: Mallorie Rodak [119697]");
    const dub = await lookUp({ find: "cast", name: "frieren", limit: 1, language: "KOREAN" });
    expect(dub.text).toContain("Frieren [176754], main: no Korean voice listed");
  });

  test("cast: the next page carries on, and the last has no more", async () => {
    const { text } = await lookUp({ find: "cast", name: "frieren", limit: 5, page: 2 });
    expect(text).not.toContain("Frieren [176754]");
    expect(text).not.toContain("More:");
    expect((await lookUp({ find: "cast", name: "frieren", page: 9 })).text).toContain("No more characters");
  });

  test("cast: a manga's characters have no voices", async () => {
    const { text } = await lookUp({ find: "cast", name: "chainsaw man", type: "manga", limit: 1 });
    expect(text).toEndWith("Characters in Chainsaw Man [105778]:\nDenji [130102], main\nMore: page 2.");
  });

  test("staff: the studio, the producers and each job", async () => {
    const { text } = await lookUp({ find: "staff", name: "frieren" });
    expect(text).toContain("Animation studio: MADHOUSE [11]");
    expect(text).toContain("Director: Keiichirou Saitou [134254]");
    expect((await lookUp({ find: "staff", name: "frieren", page: 9 })).text).toMatch(/No more staff for Frieren: .+ \[154587\]\.$/);
  });

  test("reviews: how scores spread, then the most upvoted, without who wrote them", async () => {
    const fake = seeded();
    const { text } = await lookUp({ find: "reviews", name: "frieren", limit: 1 }, fake);
    expect(text).toContain("AniList score 90%.");
    expect(text).toMatch(/Of \d+ scores: 83% gave 9-10, 14% 7-8, 2% 5-6, 1% below 5\./);
    expect(text).toContain("- 95/100: Slow on purpose, and better for it. (120 of 140 found it helpful) https://anilist.co/review/1\nMore: page 2.");
    expect(fake.calls.some((c) => /reviews[\s\S]*user/.test(c.query))).toBe(false);
    expect((await lookUp({ find: "reviews", name: "bocchi the rock" })).text).toContain("No reviews yet.");
  });

  test("a show AniList has no cast or staff for says so", async () => {
    expect((await lookUp({ find: "cast", name: "demon slayer" })).text).toContain("AniList lists no characters for Demon Slayer");
  });
});

describe("a name", () => {
  test("a voice actor's roles, the user's shows first, in one request", async () => {
    const fake = seeded();
    const { text } = await lookUp({ find: "person", name: "Atsumi Tanezaki" }, fake);
    expect(text).toContain("Atsumi Tanezaki (種﨑敦美) [112215]: voice actor");
    const [mine, rest] = text.split("Voice roles, the rest");
    expect(mine).toContain("Voice roles, on your list:");
    expect(mine).toContain("- Anya Forger: [140960] SPY x FAMILY (TV, 2022): Paused, 7/12 episodes");
    expect(mine).toContain("- Frieren: [154587]");
    expect(rest).toContain("- Tome Kurata: [21507] Mob Psycho 100 (TV, 2016): not on your list");
    expect(rest).not.toContain("SPY x FAMILY");
    // The settings, and the person: what they've been in costs nothing more.
    expect(fake.charged).toBe(2);
  });

  test("finds a name AniList spells with a long vowel", async () => {
    const { text } = await lookUp({ find: "person", name: "Keiichiro Saito" });
    expect(text).toContain("Keiichirou Saitou (斎藤圭一郎) [134254]: director");
    expect(text).toContain("- Director: [130003] BOCCHI THE ROCK!");
  });

  test("a name in the other order is the same name", () => {
    expect(looseName("Miyazaki Hayao")).toBe(looseName("Hayao Miyazaki"));
    expect(looseName("Yuki Kaji")).toBe(looseName("Yuuki Kaji"));
    expect(looseName("Satoru Gojo")).toBe(looseName("Satoru Gojou"));
    expect(looseName("Aoi Yuuki")).not.toBe(looseName("Aoi Yuki Sato"));
  });

  test("a character: who voices them and where they appear", async () => {
    const { text } = await lookUp({ find: "character", name: "Anya Forger", language: "ENGLISH" });
    expect(text).toContain("English voice: Megan Shipman [120247]");
    expect(text).toContain("Appears in, on your list:\n- main: [140960]");
  });

  test("others with the name are listed, each with the ID that gets them", async () => {
    const { text } = await lookUp({ find: "person", name: "tanaka" });
    expect(text).toMatch(/Also matched "tanaka": .+ \[\d+\]/);
    const id = Number(/Also matched "tanaka": .+? \[(\d+)\]/.exec(text)![1]);
    expect((await lookUp({ find: "person", name: id })).text).toContain(`[${id}]: `);
  });

  test("a studio's shows, newest first, announced ones marked", async () => {
    const { text } = await lookUp({ find: "studio", name: "MAPPA", sort: "newest", limit: 3 });
    expect(text).toContain("MAPPA [569]: animation studio");
    expect(text).toContain("Animated, newest first:");
    expect(text).toContain(", announced");
    expect(text.match(/^- /gm)).toHaveLength(3);
    expect(text).toMatch(/\n\d+ more here: pass limit \d+(; then page 2)?\.$/);
  });

  test("more of the user's shows than one page holds are all reached, page by page", async () => {
    const ANIPLEX = 17;
    const theirs = catalog.filter((m) => (m as any).studios?.edges.some((e: any) => e.node.id === ANIPLEX && !e.isMain) && !m.isAdult).map((m) => m.id);
    expect(theirs.length).toBeGreaterThan(25);
    const fake = new FakeAniList().seed(theirs.map((anime) => ({ anime, status: "COMPLETED" as const })));
    const { text } = await lookUp({ find: "studio", name: ANIPLEX }, fake);
    expect(text).toContain("on your list:");
    expect(text).toContain("More: page 2.");
    const { text: second } = await lookUp({ find: "studio", name: ANIPLEX, page: 2 }, fake);
    expect(second).toContain("on your list:");
    expect(second).not.toContain("No more titles");
  });

  test("a producer's shows are the ones it produced", async () => {
    const { text } = await lookUp({ find: "studio", name: "Shogakukan-Shueisha Productions" });
    expect(text).toContain("producer");
    expect(text).toContain("Produced, on your list:\n- [140960]");
  });

  test("adult titles are left out unless the user's settings show them", async () => {
    const show = catalog.find((m) => m.id === findMedia("BOCCHI THE ROCK!").id)!;
    show.isAdult = true;
    try {
      expect((await lookUp({ find: "person", name: "Keiichirou Saitou" })).text).not.toContain("BOCCHI");
      const fake = seeded();
      fake.displayAdultContent = true;
      expect((await lookUp({ find: "person", name: "Keiichirou Saitou" }, fake)).text).toContain("BOCCHI");
    } finally {
      show.isAdult = false;
    }
  });

  test("nobody by that name, and an ID nobody has", async () => {
    expect((await lookUp({ find: "studio", name: "kyoani" })).text).toBe('AniList has no studio named "kyoani". Check the spelling, or pass the full name.');
    expect((await lookUp({ find: "person", name: "Keiichiro Zzz" })).text).toContain("Closest: Keiichirou Saitou [134254]");
    expect((await lookUp({ find: "character", name: 99999999 })).text).toBe("AniList has no character with ID 99999999.");
  });

  test("a link is its ID, and one of another kind says which", async () => {
    expect(lookupId("person", "https://anilist.co/staff/112215/Atsumi-Tanezaki")).toBe(112215);
    expect(lookupId("studio", "569")).toBe(569);
    expect(lookupId("person", "Yuki 7")).toBeUndefined();
    const wrong = await lookUp({ find: "character", name: "https://anilist.co/staff/112215" });
    expect(wrong).toEqual({ isError: true, text: 'That\'s a person\'s link: call again with find "person".' });
  });
});

test("arguments a lookup doesn't take are refused, not ignored", async () => {
  expect((await lookUp({ find: "staff", name: "frieren", language: "ENGLISH" })).text).toContain("`language` is for the voices");
  expect((await lookUp({ find: "cast", name: "frieren", sort: "newest" })).text).toContain("`sort` is for");
  expect((await lookUp({ find: "studio", name: "mappa", type: "anime" })).text).toContain("`type` is for");
});

test("search_anime sorts by what's trending", async () => {
  const fake = new FakeAniList();
  const { call } = await connect(fake);
  expect((await call("search_anime", { sort: "trending" })).text).toStartWith("All anime, trending on AniList now first:");
  expect(fake.calls.at(-1)!.variables.sort).toEqual(["TRENDING_DESC"]);
});

describe("single-request ID and link lookups", () => {
  test("look_up cast, staff and reviews by ID or link skip getMedia (1 request warm, 1 RTT cold)", async () => {
    const fake = seeded();
    let waves = 0;
    let inFlight = 0;
    const origFetch = fake.fetch;
    fake.fetch = async (url, init) => {
      if (inFlight === 0) waves++;
      inFlight++;
      await Bun.sleep(2);
      try {
        return await origFetch(url, init);
      } finally {
        inFlight--;
      }
    };
    const { call } = await connect(fake);

    // Cold cast by ID: Viewer + castOf in 1 RTT (2 requests, no separate getMedia)
    const cast = await call("look_up", { find: "cast", name: 154587, limit: 2 });
    expect(cast.isError).toBe(false);
    expect(cast.text).toContain("Cast of Frieren: Beyond Journey’s End [154587]");
    expect(cast.text).toContain("Frieren [176754]");
    expect(fake.calls).toHaveLength(2);
    expect(waves).toBe(1);

    // Warm staff by AniList link: 1 request total
    const beforeStaff = fake.calls.length;
    const staff = await call("look_up", { find: "staff", name: "https://anilist.co/anime/154587/Frieren" });
    expect(staff.isError).toBe(false);
    expect(staff.text).toContain("Staff of Frieren: Beyond Journey’s End [154587]:");
    expect(staff.text).toContain("MADHOUSE [11]");
    expect(fake.calls.length - beforeStaff).toBe(1);

    // Warm reviews by ID: 1 request total
    const beforeReviews = fake.calls.length;
    const reviews = await call("look_up", { find: "reviews", name: 154587, limit: 1 });
    expect(reviews.isError).toBe(false);
    expect(reviews.text).toContain("What AniList users think of Frieren: Beyond Journey’s End [154587]:");
    expect(fake.calls.length - beforeReviews).toBe(1);

    // Preserves 404 and type-mismatch errors
    const missing = await call("look_up", { find: "cast", name: 99999999 });
    expect(missing.isError).toBe(true);
    expect(missing.text).toBe("No anime or manga found with id 99999999. Check the number, or pass the show's name.");

    const wrongType = await call("look_up", { find: "cast", name: 154587, type: "manga" });
    expect(wrongType.isError).toBe(true);
    expect(wrongType.text).toContain("is an anime, not a manga");

    const wrongLink = await call("look_up", { find: "cast", name: "https://anilist.co/manga/105778", type: "anime" });
    expect(wrongLink.isError).toBe(true);
    expect(wrongLink.text).toBe("That's a manga link, and the call asked for an anime.");

    expect([...fake.unmodeled]).toEqual([]);
  });

  test("look_up person cold start runs Viewer and staff query in 1 RTT", async () => {
    const fake = seeded();
    let waves = 0;
    let inFlight = 0;
    const origFetch = fake.fetch;
    fake.fetch = async (url, init) => {
      if (inFlight === 0) waves++;
      inFlight++;
      await Bun.sleep(2);
      try {
        return await origFetch(url, init);
      } finally {
        inFlight--;
      }
    };
    const { call } = await connect(fake);
    const r = await call("look_up", { find: "person", name: "Atsumi Tanezaki" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("Atsumi Tanezaki");
    expect(fake.calls).toHaveLength(2);
    expect(waves).toBe(1);
    expect([...fake.unmodeled]).toEqual([]);
  });

  test("look_up namesLike fallback 401 marks rejected on the real AniListClient", async () => {
    const fake = seeded();
    fake.clock = () => NOW;
    const origFetch = fake.fetch;
    const fetchWith401 = async (url: string, init: RequestInit) => {
      if (String(init.body).includes("n0: Page")) {
        return new Response(JSON.stringify({ errors: [{ message: "Invalid token", status: 401 }] }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      return origFetch(url, init);
    };
    const anilist = new AniListClient("test-token", fetchWith401);
    anilist.sleep = async () => {};
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "test", version: "0" });
    await Promise.all([createServer(anilist, { now: () => NOW }).connect(st), mcp.connect(ct)]);

    const r = (await mcp.callTool({ name: "look_up", arguments: { find: "person", name: "Keiichiro Saito" } })) as {
      content: { text: string }[];
      isError?: boolean;
    };
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("AniList rejected the token");
    expect(anilist.rejected).toBe(true);
  });

  test("search_anime similarTo by ID or link skips getMedia and works for manga IDs without type", async () => {
    const fake = seeded();
    const CSM_MANGA = 105778;
    const PUNPUN = 34632;
    fake.recommendations.set(CSM_MANGA, [{ id: PUNPUN, rating: 5 }]);
    let waves = 0;
    let inFlight = 0;
    const origFetch = fake.fetch;
    fake.fetch = async (url, init) => {
      if (inFlight === 0) waves++;
      inFlight++;
      await Bun.sleep(2);
      try {
        return await origFetch(url, init);
      } finally {
        inFlight--;
      }
    };
    const { call } = await connect(fake);

    // Cold anime ID: Viewer + getRecommendations in 1 RTT (2 requests)
    const cold = await call("search_anime", { similarTo: 154587 });
    expect(cold.isError).toBe(false);
    expect(cold.text).toContain("AniList users' recommendations for Frieren: Beyond Journey’s End");
    expect(fake.calls).toHaveLength(2);
    expect(waves).toBe(1);

    // Warm manga ID with no type: 1 request total
    const beforeManga = fake.calls.length;
    const manga = await call("search_anime", { similarTo: CSM_MANGA });
    expect(manga.isError).toBe(false);
    expect(manga.text).toContain(`[${PUNPUN}]`);
    expect(fake.calls.length - beforeManga).toBe(1);

    // Preserves 404 and type-mismatch errors
    const missing = await call("search_anime", { similarTo: 99999999 });
    expect(missing.isError).toBe(true);
    expect(missing.text).toBe("No anime or manga found with id 99999999. Check the number, or pass the show's name.");

    const wrongType = await call("search_anime", { similarTo: 154587, type: "manga" });
    expect(wrongType.isError).toBe(true);
    expect(wrongType.text).toContain("is an anime, not a manga");

    expect([...fake.unmodeled]).toEqual([]);
  });
});
