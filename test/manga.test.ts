import { beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AniListClient } from "../src/anilist";
import { formatDate, todayFuzzy } from "../src/logic";
import { createServer } from "../src/server";
import { PERSONA } from "./fixtures/persona";
import { FakeAniList } from "./support/fake-anilist";

const NOW = Date.UTC(2026, 10, 17, 12);
const TODAY = formatDate(todayFuzzy(new Date(NOW)));

/** Manga in test/fixtures/manga.json. */
const CSM_MANGA = 105778;
const CSM_ANIME = 127230;
const FRIEREN_MANGA = 118586;
const FRIEREN_ANIME = 154587;
const VAGABOND = 30656;
const PUNPUN = 34632;
const BERSERK = 30002;

let fake: FakeAniList;
let client: Client;

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = (await client.callTool({ name, arguments: args })) as {
    content: { text: string }[];
    isError?: boolean;
  };
  return { text: result.content.map((c) => c.text).join("\n"), isError: Boolean(result.isError) };
}

beforeEach(async () => {
  fake = new FakeAniList("POINT_10_DECIMAL").seed([
    ...PERSONA,
    { anime: CSM_MANGA, status: "CURRENT", progress: 70, progressVolumes: 8 },
    { anime: FRIEREN_MANGA, status: "CURRENT", progress: 120 },
    { anime: "Vagabond", status: "PAUSED", progress: 300 },
    { anime: "Oyasumi Punpun", status: "PLANNING" },
  ]);
  fake.clock = () => NOW;
  const server = createServer(new AniListClient("test-token", fake.fetch), { now: () => NOW });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
});

describe("manga progress", () => {
  test("chapters mean the manga, without a type", async () => {
    const r = await call("set_progress", { anime: "chainsaw man", chapters: 74 });
    expect(r.isError).toBe(false);
    expect(r.text).toBe(
      'Matched "chainsaw man" to Chainsaw Man: you\'re reading it.\n' +
        "Chainsaw Man: chapter 70 -> 74.\n" +
        "[105778] Chainsaw Man (MANGA, 2018): Reading, 74/232 chapters, volume 8/24, unrated",
    );
    expect(fake.entries.get(CSM_MANGA)!.progress).toBe(74);
    expect(fake.entries.has(CSM_ANIME)).toBe(false);
  });

  test("type manga counts chapters read, and the anime of the same name is left alone", async () => {
    const r = await call("mark_episodes_watched", { anime: "frieren", type: "manga", count: 2 });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("chapter 120 -> 122.");
    expect(fake.entries.get(FRIEREN_MANGA)!.progress).toBe(122);
    expect(fake.entries.get(FRIEREN_ANIME)!.progress).toBe(28);
  });

  test("the last chapter completes the manga, with its dates", async () => {
    const r = await call("set_progress", { anime: "punpun", chapters: 147 });
    expect(r.text).toContain(
      `Goodnight Punpun: chapter 0 -> 147. Status is now Completed (was Plan to read). Start date set to ${TODAY}, finish date set to ${TODAY}.`,
    );
    expect(fake.entries.get(PUNPUN)).toMatchObject({ status: "COMPLETED", progress: 147 });
  });

  test("completing a manga reads every chapter and volume", async () => {
    const r = await call("set_status", { anime: "punpun", type: "manga", status: "COMPLETED" });
    expect(r.text).toContain("Plan to read -> Completed: [34632] Goodnight Punpun (MANGA, 2007): Completed, 147/147 chapters, volume 13/13");
    expect(fake.entries.get(PUNPUN)).toMatchObject({ status: "COMPLETED", progress: 147, progressVolumes: 13 });
  });

  test("volumes on their own move a planned manga to reading", async () => {
    const r = await call("set_progress", { anime: "punpun", volumes: 3 });
    expect(r.text).toContain(`Goodnight Punpun: volume 0 -> 3. Status is now Reading (was Plan to read). Start date set to ${TODAY}.`);
    expect(fake.entries.get(PUNPUN)).toMatchObject({ status: "CURRENT", progress: 0, progressVolumes: 3 });
  });

  test("a chapter past the last is refused", async () => {
    const r = await call("set_progress", { anime: "punpun", chapters: 200 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Goodnight Punpun has 147 chapters, so 200 is past the last one.");
    expect(fake.writes).toHaveLength(0);
  });

  test('"latest" needs a chapter count, which AniList has only once a manga has finished', async () => {
    const r = await call("set_progress", { anime: "vagabond", chapters: "latest" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("AniList doesn't count the chapters of Vagabond until it has finished");
    const done = await call("set_progress", { anime: "chainsaw man", chapters: "latest" });
    expect(done.text).toContain("chapter 70 -> 232. Status is now Completed (was Reading).");
  });

  test("units and types that disagree are refused before anything is looked up", async () => {
    const before = fake.calls.length;
    expect((await call("set_progress", { anime: "frieren", type: "manga", episodes: 3 })).text).toContain(
      "A manga counts chapters: pass chapters",
    );
    expect((await call("set_progress", { anime: "frieren", type: "anime", chapters: 3 })).text).toContain(
      "An anime has episodes, not chapters or volumes",
    );
    expect((await call("set_progress", { anime: "frieren", episodes: 3, chapters: 3 })).text).toContain("not both");
    expect((await call("set_progress", { anime: "frieren" })).text).toContain("Pass episodes (for an anime), or chapters or volumes");
    expect(fake.calls.length).toBe(before);
  });

  test("an ID says by itself which it is, and chapters on an anime's ID are refused", async () => {
    const manga = await call("set_progress", { anime: CSM_MANGA, chapters: 75 });
    expect(manga.text).toContain("Chainsaw Man: chapter 70 -> 75.");
    const anime = await call("set_progress", { anime: CSM_ANIME, chapters: 75 });
    expect(anime.isError).toBe(true);
    expect(anime.text).toBe(
      'Nothing was changed. Chainsaw Man [127230] is an anime, not a manga. Pass its name with type "manga" for the manga, or the anime\'s units (episodes).',
    );
  });

  test("episodes mean an anime: a manga's ID with episodes is refused, not saved as chapters", async () => {
    const r = await call("set_progress", { anime: CSM_MANGA, episodes: 8 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Chainsaw Man [105778] is a manga, not an anime.");
    const batch = await call("update_shows", { updates: [{ anime: CSM_MANGA, episodes: 8 }] });
    expect(batch.text).toContain("Not changed: ID 105778: Chainsaw Man [105778] is a manga, not an anime.");
    expect(fake.entries.get(CSM_MANGA)!.progress).toBe(70);
  });

  test("episodes skip the manga list: a show only read so far gets its anime", async () => {
    const r = await call("set_progress", { anime: "chainsaw man", episodes: 2 });
    expect(r.text).toContain("Chainsaw Man: episode 0 -> 2.");
    expect(fake.entries.get(CSM_ANIME)!.progress).toBe(2);
    expect(fake.entries.get(CSM_MANGA)!.progress).toBe(70);
  });
});

describe("a name with no type", () => {
  test("means the anime when it's on the anime list", async () => {
    const r = await call("rate_anime", { anime: "frieren", score: 10 });
    expect(r.text).toContain("Rated Frieren: Beyond Journey’s End: 10/10");
    expect(fake.entries.get(FRIEREN_ANIME)!.scoreRaw).toBe(100);
    expect(fake.entries.get(FRIEREN_MANGA)!.scoreRaw).toBe(0);
  });

  test("on the manga list and matching an anime off the list asks which", async () => {
    const r = await call("rate_anime", { anime: "chainsaw man", score: 9 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('"chainsaw man" is on your manga list, and the anime it matches isn\'t on your anime list.');
    expect(r.text).toContain("[127230] Chainsaw Man (TV, 2022), not on your list");
    expect(r.text).toContain("[105778] Chainsaw Man (MANGA, 2018), on your list: current");
    expect(fake.writes).toHaveLength(0);
  });

  test("several anime off the list and a manga on it: all are offered", async () => {
    fake.seed([{ anime: 30026, status: "CURRENT", progress: 390 }]); // HUNTER×HUNTER (manga)
    const r = await call("rate_anime", { anime: "hunter x hunter", score: 10 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('"hunter x hunter" is on your manga list, and the anime it matches isn\'t on your anime list.');
    expect(r.text).toContain("[30026] Hunter x Hunter (HUNTER×HUNTER) (MANGA, 1998), on your list: current");
    expect(r.text.match(/\(TV, (1999|2011)\)/g)).toHaveLength(2);
    expect(fake.writes).toHaveLength(0);
  });

  test("removing by a name only the manga list has says the anime list had no match", async () => {
    const r = await call("remove_from_list", { anime: "chainsaw man" });
    expect(r.text).toStartWith('Matched "chainsaw man" to Chainsaw Man, a manga on your list: no anime on your list matches.\nNot removed yet.');
    expect(fake.entries.has(CSM_MANGA)).toBe(true);
  });

  test("type anime skips the manga list", async () => {
    const r = await call("rate_anime", { anime: "chainsaw man", type: "anime", score: 9 });
    expect(r.text).toContain("Added Chainsaw Man to your list");
    expect(fake.entries.get(CSM_ANIME)!.scoreRaw).toBe(90);
    expect(fake.calls.some((c) => c.variables.type === "MANGA")).toBe(false);
  });

  test("only a manga matches: the manga, saying so", async () => {
    const r = await call("set_status", { anime: "vagabond", status: "CURRENT" });
    expect(r.isError).toBe(false);
    expect(r.text).toBe(
      'Matched "vagabond" to Vagabond, a manga on your list: no anime matched.\n' +
        `Paused -> Reading: [30656] Vagabond (MANGA, 1998): Reading, 300/? chapters, unrated. Start date set to ${TODAY}.`,
    );
    expect(fake.entries.get(VAGABOND)!.status).toBe("CURRENT");
  });

  describe("past a completed anime's last episode", () => {
    // The Chainsaw Man anime and its movie are completed; the manga is being read at chapter 70.
    beforeEach(() => void fake.seed([{ anime: CSM_ANIME, status: "COMPLETED" }, { anime: "Chainsaw Man: Reze-hen", status: "COMPLETED" }]));

    test("the refusal names the manga on the list too", async () => {
      const r = await call("mark_episodes_watched", { anime: "chainsaw man" });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("Chainsaw Man has 12 episodes, so 13 is past the last one.");
      expect(r.text).toContain(`also on your manga list: Chainsaw Man [${CSM_MANGA}] (Reading, chapter 70)`);
      expect(r.text).toContain('call again with type "manga"');
      expect(fake.entries.get(CSM_MANGA)!.progress).toBe(70);
    });

    test("the same refusal in update_shows names the manga too", async () => {
      const r = await call("update_shows", { updates: [{ anime: "chainsaw man", watched: 1 }] });
      expect(r.text).toMatch(
        new RegExp(`Not changed: "chainsaw man": [^\\n]*past the last one\\.[^\\n]*also on your manga list: Chainsaw Man \\[${CSM_MANGA}\\] \\(Reading, chapter 70\\)`),
      );
    });

    test("episodes with no type still name the manga, and say to give the count as chapters", async () => {
      const r = await call("set_progress", { anime: "chainsaw man", episodes: 74 });
      expect(r.text).toContain("so 74 is past the last one.");
      expect(r.text).toContain(`also on your manga list: Chainsaw Man [${CSM_MANGA}] (Reading, chapter 70)`);
      expect(r.text).toContain('call again with type "manga" and the count as chapters rather than episodes.');
      // Following the hint saves on the first try.
      const retry = await call("set_progress", { anime: "chainsaw man", type: "manga", chapters: 74 });
      expect(retry.isError).toBe(false);
      expect(fake.entries.get(CSM_MANGA)!.progress).toBe(74);
      const batch = await call("update_shows", { updates: [{ anime: "chainsaw man", episodes: 99 }] });
      expect(batch.text).toContain(`also on your manga list: Chainsaw Man [${CSM_MANGA}]`);
      expect(batch.text).toContain("the count as chapters rather than episodes.");
    });

    test("a count of episodes watched carries over to a manga as it is, so the hint names only the type", async () => {
      const r = await call("mark_episodes_watched", { anime: "chainsaw man" });
      expect(r.text).toContain('call again with type "manga".');
      expect(r.text).not.toContain("as chapters");
    });

    test("an ID, a link or a digit-string ID skips the manga lookup", async () => {
      const mangaRequests = () => fake.calls.filter((c) => c.variables.type === "MANGA").length;
      for (const anime of [CSM_ANIME, String(CSM_ANIME), `https://anilist.co/anime/${CSM_ANIME}/Chainsaw-Man`]) {
        const before = mangaRequests();
        const r = await call("mark_episodes_watched", { anime });
        expect(r.text).toContain("past the last one.");
        expect(r.text).not.toContain("manga list");
        const batch = await call("update_shows", { updates: [{ anime, watched: 1 }] });
        expect(batch.text).toContain("past the last one.");
        expect(batch.text).not.toContain("manga list");
        expect(mangaRequests()).toBe(before);
      }
    });

    test("when the manga lookup fails, the refusal stands as it was", async () => {
      // A server whose manga requests fail, and only those.
      const failing: typeof fake.fetch = async (url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.variables?.type === "MANGA") return new Response(JSON.stringify({ errors: [{ message: "boom", status: 400 }] }), { status: 400 });
        return fake.fetch(url, init);
      };
      const server = createServer(new AniListClient("test-token", failing), { now: () => NOW });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const other = new Client({ name: "test", version: "0" });
      await Promise.all([server.connect(st), other.connect(ct)]);
      const r = (await other.callTool({ name: "mark_episodes_watched", arguments: { anime: "chainsaw man" } })) as {
        content: { text: string }[];
        isError?: boolean;
      };
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toBe('Nothing was changed. Matched "chainsaw man" to Chainsaw Man: you\'ve completed it.\nChainsaw Man has 12 episodes, so 13 is past the last one.');
    });

    test("with type anime, the refusal leaves the manga out", async () => {
      const r = await call("mark_episodes_watched", { anime: "chainsaw man", type: "anime" });
      expect(r.text).toContain("past the last one");
      expect(r.text).not.toContain("manga list");
    });
  });

  test("adding still means the anime", async () => {
    const r = await call("add_to_list", { anime: "chainsaw man" });
    expect(r.text).toContain("[127230] Chainsaw Man (TV, 2022): Plan to watch");
  });

  test("a manga not on the list is added by type", async () => {
    const r = await call("add_to_list", { anime: "berserk", type: "manga" });
    expect(r.text).toBe(
      'Matched "berserk" to Berserk: it\'s not on your list yet.\nAdded: [30002] Berserk (MANGA, 1989): Plan to read, 0/? chapters, unrated',
    );
    expect(fake.entries.get(BERSERK)!.status).toBe("PLANNING");
  });
});

describe("update_shows with manga", () => {
  test("anime and manga in one call", async () => {
    const r = await call("update_shows", {
      updates: [
        { anime: "chainsaw man", chapters: 80, volumes: 9, score: 8 },
        { anime: "dandadan", episodes: 8 },
      ],
    });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("Chainsaw Man: chapter 70 -> 80, volume 8 -> 9, score unrated -> 8/10.");
    expect(r.text).toContain("DAN DA DAN: episode 7 -> 8.");
    expect(fake.entries.get(CSM_MANGA)).toMatchObject({ progress: 80, progressVolumes: 9, scoreRaw: 80 });
  });

  test("a manga's chapters read since last time", async () => {
    const r = await call("update_shows", { updates: [{ anime: "frieren", type: "manga", watched: 3 }] });
    expect(r.text).toContain("chapter 120 -> 123.");
  });

  test("an item whose units disagree with its show fails alone", async () => {
    const r = await call("update_shows", {
      updates: [
        { anime: CSM_ANIME, chapters: 3 },
        { anime: "dandadan", episodes: 8 },
      ],
    });
    expect(r.text).toContain("Not changed: ID 127230: Chainsaw Man [127230] is an anime, not a manga.");
    expect(r.text).toContain("DAN DA DAN: episode 7 -> 8.");
  });

  test("a name only on the manga list is the manga, as with the other tools", async () => {
    const r = await call("update_shows", { updates: [{ anime: "vagabond", status: "CURRENT" }, { anime: "chainsaw man", score: 9 }] });
    expect(r.text).toContain('Matched "vagabond" to Vagabond, a manga on your list: no anime matched.');
    expect(r.text).toContain('Not changed: "chainsaw man": "chainsaw man" is on your manga list, and the anime it matches isn\'t on your anime list.');
    expect(fake.entries.get(VAGABOND)!.status).toBe("CURRENT");
    expect(fake.entries.has(CSM_ANIME)).toBe(false);
  });

  test("a reread started in a batch resets the volumes too, as set_status does", async () => {
    await call("set_status", { anime: "punpun", status: "COMPLETED" });
    const r = await call("update_shows", { updates: [{ anime: "punpun", status: "REPEATING" }] });
    expect(r.text).toContain("Completed -> Rereading, chapter 147 -> 0, volume 13 -> 0.");
    expect(fake.entries.get(PUNPUN)).toMatchObject({ status: "REPEATING", progress: 0, progressVolumes: 0 });
  });

  test("a reread from a given chapter starts the volumes over, and volumes given are kept", async () => {
    await call("set_status", { anime: "punpun", status: "COMPLETED" });
    await call("update_shows", { updates: [{ anime: "punpun", status: "REPEATING", chapters: 3 }] });
    expect(fake.entries.get(PUNPUN)).toMatchObject({ status: "REPEATING", progress: 3, progressVolumes: 0 });
    await call("undo");
    await call("update_shows", { updates: [{ anime: "punpun", status: "REPEATING", chapters: 3, volumes: 1 }] });
    expect(fake.entries.get(PUNPUN)).toMatchObject({ status: "REPEATING", progress: 3, progressVolumes: 1 });
  });

  test("an anime link to a manga's ID is refused in a batch, as alone", async () => {
    const r = await call("update_shows", { updates: [{ anime: "https://anilist.co/anime/105778", score: 9 }] });
    expect(r.text).toContain("Chainsaw Man [105778] is a manga, not an anime.");
    expect(fake.entries.get(CSM_MANGA)!.scoreRaw).toBe(0);
  });

  test("a dry run says what a manga update would change", async () => {
    const r = await call("update_shows", { updates: [{ anime: "punpun", chapters: 10 }], dryRun: true });
    expect(r.text).toContain("Goodnight Punpun: Plan to read -> Reading, chapter 0 -> 10.");
    expect(fake.writes).toHaveLength(0);
  });
});

describe("the manga list", () => {
  test("search_my_list reads it with type manga", async () => {
    const r = await call("search_my_list", { type: "manga", status: "CURRENT" });
    expect(r.text).toBe(
      "2 matches on tester's manga list for Reading:\n" +
        "[105778] Chainsaw Man (MANGA, 2018): Reading, 70/232 chapters, volume 8/24, unrated\n" +
        "[118586] Frieren: Beyond Journey’s End (MANGA, 2020): Reading, 120/? chapters, unrated",
    );
  });

  test("the anime list leaves the manga out", async () => {
    const r = await call("search_my_list", { query: "chainsaw" });
    expect(r.text).toBe("Nothing on tester's list matching \"chainsaw\".");
  });

  test("undo puts back a manga's chapters and volumes", async () => {
    await call("set_progress", { anime: "chainsaw man", chapters: 90, volumes: 10 });
    const r = await call("undo");
    expect(r.text).toContain("Restored: [105778] Chainsaw Man (MANGA, 2018): Reading, 70/232 chapters, volume 8/24, unrated");
    expect(fake.entries.get(CSM_MANGA)).toMatchObject({ progress: 70, progressVolumes: 8 });
  });

  test("a write to a manga keeps the cached anime list", async () => {
    await call("search_my_list", {});
    await call("set_progress", { anime: "chainsaw man", chapters: 71 });
    const before = fake.calls.length;
    await call("search_my_list", {});
    expect(fake.calls.length).toBe(before);
  });

  test("whats_next recognizes a manga ID", async () => {
    const r = await call("whats_next", { anime: CSM_MANGA });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("70/232 chapters");
  });

  test("search_my_list sorts the manga list by chapters for length", async () => {
    const r = await call("search_my_list", { type: "manga", sort: "length" });
    expect(r.text.split("\n").slice(1)).toEqual([
      "[34632] Goodnight Punpun (MANGA, 2007): Plan to read, 0/147 chapters, unrated, 147 chapters",
      "[105778] Chainsaw Man (MANGA, 2018): Reading, 70/232 chapters, volume 8/24, unrated, 232 chapters",
      "[118586] Frieren: Beyond Journey’s End (MANGA, 2020): Reading, 120/? chapters, unrated, length unknown",
      "[30656] Vagabond (MANGA, 1998): Paused, 300/? chapters, unrated, length unknown",
    ]);
  });

  test("search_my_list filters the manga list by a manga format", async () => {
    const r = await call("search_my_list", { type: "manga", formats: ["NOVEL"] });
    expect(r.text).toBe("Nothing on tester's manga list matching NOVEL.");
  });
});

describe("removing and undoing manga", () => {
  test("remove_from_list shows the manga, then removes it on confirmation", async () => {
    const first = await call("remove_from_list", { anime: "vagabond", type: "manga" });
    expect(first.text).toContain("Not removed yet. Vagabond (MANGA, 1998): Paused, 300/? chapters, unrated");
    expect(fake.entries.has(VAGABOND)).toBe(true);
    const second = await call("remove_from_list", { anime: "vagabond", type: "manga", confirmed: true });
    expect(second.text).toEndWith("Removed Vagabond from your list.");
    expect(fake.entries.has(VAGABOND)).toBe(false);
    // The manga list cached before the removal no longer has it.
    expect((await call("search_my_list", { type: "manga", query: "vagabond" })).text).toBe(
      'Nothing on tester\'s manga list matching "vagabond".',
    );
  });

  test("undo brings back a removed manga, and takes back a manga just added", async () => {
    await call("remove_from_list", { anime: "vagabond", type: "manga" });
    await call("remove_from_list", { anime: "vagabond", type: "manga", confirmed: true });
    expect((await call("undo")).text).toContain("Put back on your list: [30656] Vagabond (MANGA, 1998): Paused, 300/? chapters");
    expect(fake.entries.get(VAGABOND)).toMatchObject({ status: "PAUSED", progress: 300 });

    await call("add_to_list", { anime: "berserk", type: "manga" });
    expect((await call("undo")).text).toContain("Berserk: removed from your list again.");
    expect(fake.entries.has(BERSERK)).toBe(false);
  });

  test("a reread starts the chapters and volumes over", async () => {
    await call("set_status", { anime: "punpun", status: "COMPLETED" });
    const r = await call("set_status", { anime: "punpun", status: "REPEATING" });
    expect(r.text).toContain("Completed -> Rereading: [34632] Goodnight Punpun (MANGA, 2007): Rereading, 0/147 chapters, unrated");
    expect(r.text).toContain("Chapter count reset from 147 to 0 for the reread.");
    expect(fake.entries.get(PUNPUN)).toMatchObject({ status: "REPEATING", progress: 0, progressVolumes: 0 });
  });
});

describe("manga links and IDs in update_shows", () => {
  test("a manga link is the manga, fetched by ID", async () => {
    const r = await call("update_shows", { updates: [{ anime: "https://anilist.co/manga/34632/Oyasumi-Punpun", chapters: 12 }] });
    expect(r.text).toContain("Goodnight Punpun: Plan to read -> Reading, chapter 0 -> 12.");
  });

  test("a manga link with type anime is refused, and the rest still saved", async () => {
    const r = await call("update_shows", {
      updates: [
        { anime: "https://anilist.co/manga/34632", type: "anime", status: "CURRENT" },
        { anime: "dandadan", episodes: 8 },
      ],
    });
    expect(r.text).toContain("Not changed: \"https://anilist.co/manga/34632\": That's a manga link, and the call asked for an anime.");
    expect(r.text).toContain("DAN DA DAN: episode 7 -> 8.");
    expect(fake.entries.get(PUNPUN)!.status).toBe("PLANNING");
  });

  test("addOnly adds a manga by type and leaves a listed one alone", async () => {
    const r = await call("update_shows", {
      addOnly: true,
      updates: [
        { anime: "berserk", type: "manga" },
        { anime: "vagabond", type: "manga" },
      ],
    });
    expect(r.text).toContain("[30002] Berserk (MANGA, 1989)");
    expect(r.text).toContain("Already on your list, unchanged: [30656] Vagabond (MANGA, 1998): Paused");
    expect(fake.entries.get(BERSERK)!.status).toBe("PLANNING");
    expect(fake.entries.get(VAGABOND)!.status).toBe("PAUSED");
  });
});

describe("a name that says manga (#104)", () => {
  test("\"chainsaw man manga\" is the manga on the list, with chapters", async () => {
    const r = await call("set_progress", { anime: "chainsaw man manga", chapters: 74 });
    expect(r.isError).toBe(false);
    expect(fake.entries.get(CSM_MANGA)!.progress).toBe(74);
  });

  test("without units or a type, the word picks the manga, not the anime of the same name", async () => {
    const r = await call("set_status", { anime: "chainsaw man manga", status: "PAUSED" });
    expect(r.isError).toBe(false);
    expect(fake.entries.get(CSM_MANGA)!.status).toBe("PAUSED");
    expect(fake.entries.has(CSM_ANIME)).toBe(false);
  });

  test("\"light novel\", \"chapter\" and \"volume\" are a manga's words too", async () => {
    for (const anime of ["vagabond light novel", "the vagabond manhwa", "vagabond volume"]) {
      const r = await call("rate_anime", { anime, score: 8 });
      expect(r.isError).toBe(false);
      expect(r.text).toContain("Vagabond");
    }
    expect(fake.entries.get(VAGABOND)!.scoreRaw).toBe(80);
  });

  test("a link keeps its own type, whatever words its path has", async () => {
    const r = await call("rate_anime", { anime: `https://anilist.co/anime/${CSM_ANIME}/Chainsaw-Man-manga`, score: 7 });
    expect(r.isError).toBe(false);
    expect(fake.entries.get(CSM_ANIME)!.scoreRaw).toBe(70);
  });
});

describe("manga reads by name (#105)", () => {
  test("watch_history says Vagabond is a manga, not that it isn't on AniList", async () => {
    const r = await call("watch_history", { anime: "vagabond" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("No manga list activity for Vagabond");
  });

  test("whats_next says so too", async () => {
    const r = await call("whats_next", { anime: "vagabond" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("300/? chapters");
  });

  test("a name the anime list has is still the anime", async () => {
    const r = await call("whats_next", { anime: "frieren" });
    expect(r.isError).toBe(false);
  });

  test("the descriptions and instructions advertise manga reads", async () => {
    const { tools } = await client.listTools();
    for (const name of ["watch_history", "whats_next"]) {
      expect(tools.find((t) => t.name === name)!.description).toContain("type manga");
    }
    expect(client.getInstructions()).toContain("manga catalog search");
  });
});

describe("review follow-ups for #104 and #105", () => {
  test("update_shows takes \"chainsaw man manga\" as the manga too", async () => {
    const r = await call("update_shows", { updates: [{ anime: "chainsaw man manga", status: "PAUSED" }] });
    expect(r.isError).toBe(false);
    expect(fake.entries.get(CSM_MANGA)!.status).toBe("PAUSED");
    expect(fake.entries.has(CSM_ANIME)).toBe(false);
  });

  test("a name that says manga isn't the anime's, even with the manga off the manga list", async () => {
    fake.entries.delete(FRIEREN_MANGA);
    const h = await call("watch_history", { anime: "frieren manga" });
    expect(h.text).toContain("No manga list activity for Frieren");
  });

  test("a manga qualifier selects the reading tools", async () => {
    for (const tool of ["whats_next", "watch_history"]) {
      const r = await call(tool, { anime: "vagabond manga" });
      expect(r.isError).toBe(false);
      expect(r.text).toContain(tool === "whats_next" ? "300/? chapters" : "manga list activity");
    }
    // Even when an anime of the name is on the list.
    const r = await call("whats_next", { anime: "frieren manga" });
    expect(r.text).toContain("[118586]");
  });
});

test("a chapter or volume with its number names the manga, not a title word (#104 review)", async () => {
  for (const anime of ["vagabond volume 5", "vagabond vol 5", "chapter 301 of vagabond", "vagabond vol 5 ch 32"]) {
    const r = await call("rate_anime", { anime, score: 7 });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("Vagabond");
  }
  expect(fake.entries.get(VAGABOND)!.scoreRaw).toBe(70);
});

test("volumes alone don't reopen a completed manga matched only through a typo (PR #111 review)", async () => {
  expect((await call("set_status", { anime: "oyasumi punpun", status: "COMPLETED" })).isError).toBe(false);
  const r = await call("set_progress", { anime: "oyasumi punpn", volumes: 5 });
  expect(r.isError).toBe(true);
  expect(r.text).toContain("is completed, and volume 5 would move it back to Reading. The name matched it only allowing for a typo");
  expect(fake.entries.get(PUNPUN)).toMatchObject({ status: "COMPLETED", progressVolumes: 13 });
});

describe("discovery and insights", () => {
  test("catalog filters use manga publication years and chapters", async () => {
    const r = await call("search_anime", { type: "manga", query: "Chainsaw Man", year: 2018, maxChapters: 232 });
    expect(r.text).toContain("[105778]");
    expect(r.text).not.toContain("[127230]");
    expect((await call("search_anime", { type: "manga", airing: "today" })).isError).toBe(true);
    expect((await call("search_anime", { type: "manga", maxEpisodes: 12 })).isError).toBe(true);
    expect([...fake.unmodeled]).toEqual([]);
  });

  test("manga recommendations exclude anime and completed works", async () => {
    fake.recommendations.set(CSM_MANGA, [{ id: PUNPUN, rating: 5 }, { id: CSM_ANIME, rating: 8 }]);
    const result = await call("search_anime", { type: "manga", similarTo: CSM_MANGA });
    expect(result.text).toContain("[34632]");
    expect(result.text).not.toContain("[127230]");
  });

  test("reading report and history use chapters and manga activity only", async () => {
    await call("set_progress", { anime: CSM_MANGA, chapters: 73 });
    const history = await call("watch_history", { type: "manga" });
    expect(history.text).toContain("read chapters 71-73");
    expect((await call("watch_history")).text).not.toContain("read chapters");
    expect((await call("whats_next", { type: "manga" })).text).toContain("159 chapters left");
    await call("set_status", { anime: CSM_MANGA, status: "COMPLETED" });
    expect((await call("watch_history", { type: "manga", finished: true })).text).toContain("Chainsaw Man");
    expect((await call("search_my_list", { type: "manga", recapYear: 2026 })).text).toContain("1 title with a finish date");
    expect((await call("search_my_list", { type: "manga", recapYear: 2025 })).text).toContain("0 titles");
  });

  test("picks explain taste and exclude listed titles in both catalogs", async () => {
    for (const type of ["anime", "manga"]) {
      const result = await call("search_anime", { type, personalized: true });
      expect(result.text).toContain("matches your taste");
      for (const id of fake.entries.keys()) expect(result.text).not.toContain(`[${id}]`);
    }
    expect((await call("search_anime", { personalized: true, query: "ignored" })).isError).toBe(true);
    expect(fake.writes).toHaveLength(0);
  });

  test("stats and comparisons omit notes and private matches", async () => {
    const e = fake.entries.get(FRIEREN_ANIME)!;
    e.private = true;
    e.notes = "secret";
    const stats = await call("search_my_list", { report: "stats" });
    expect(stats.text).toContain("Mean score");
    expect(stats.text).toContain("Strongest genres");
    expect(stats.text).not.toContain("secret");
    const common = await call("search_my_list", { compareWith: fake.viewerName });
    expect(common.text).toContain("Mean rating difference: 0.00");
    expect(common.text).not.toContain("Frieren");
    expect(common.text).not.toContain("secret");
    expect((await call("search_my_list", { compareWith: "missing-user" })).isError).toBe(true);
    expect((await call("search_my_list", { report: "stats", status: "CURRENT" })).isError).toBe(true);
  });

  test("franchise order works backwards from a sequel", async () => {
    const r = await call("whats_next", { anime: "Mob Psycho 100 II", order: true });
    expect(r.text).toContain("Suggested watch order");
    expect(r.text).toContain("Mob Psycho 100 III");
    expect(r.text.indexOf("1. [")).toBeGreaterThan(-1);
    expect(r.text.split("1. [")[1]!.split("\n")[0]).toContain("Mob Psycho 100 (TV");
    expect((await call("whats_next", { anime: CSM_MANGA, order: true })).text).toContain("reading order");
    expect((await call("whats_next", { order: true })).isError).toBe(true);
  });
});

test("following feed keeps friends separate from my history and finish dates", async () => {
  fake.activities.push({ id: 500, friend: "Mika", mediaId: CSM_MANGA, type: "MANGA_LIST", status: "read chapter", progress: "4", createdAt: NOW / 1000 - 10 });
  const feed = await call("watch_history", { following: true, type: "manga" });
  expect(feed.text).toContain("Mika · Chainsaw Man: read chapter 4");
  expect((await call("watch_history", { type: "manga" })).text).not.toContain("read chapter 4");
  expect((await call("watch_history", { following: true, finished: true })).isError).toBe(true);
  expect([...fake.unmodeled]).toEqual([]);
});

test("taste summarizes ratings and drops, and personalized picks respect genre exclusions", async () => {
  const taste = await call("search_my_list", { report: "taste" });
  expect(taste.text).toContain("Genre preferences");
  expect(taste.text).toContain("rated");
  expect(taste.text).toContain("dropped");
  const filtered = await call("search_anime", { personalized: true, genres: ["Action"], exclude: ["Comedy"] });
  expect(filtered.isError).toBe(false);
  expect(filtered.text).toContain("matches your taste");
  for (const match of filtered.text.matchAll(/\[(\d+)\]/g)) {
    const media = await new AniListClient("token", fake.fetch).getMany([Number(match[1])], { oneShow: true });
    expect(media[0]?.genres).toContain("Action");
    expect(media[0]?.genres).not.toContain("Comedy");
  }
});

test("a new user gets popular picks without fabricated taste claims", async () => {
  fake.entries.clear();
  const picks = await call("search_anime", { personalized: true, limit: 2 });
  expect(picks.text).toContain("Popular picks");
  expect(picks.text).not.toContain("matches your taste");
  expect(picks.text.match(/\[\d+\]/g)).toHaveLength(2);
});
