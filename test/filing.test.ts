/** Custom lists, private entries and rewatch counts, as update_shows and add_to_list set them. */
import { describe, expect, test } from "bun:test";
import { connect } from "./support/connect";
import { FakeAniList, findMedia } from "./support/fake-anilist";

const FRIEREN = findMedia("Sousou no Frieren").id;
const BOCCHI = findMedia("BOCCHI THE ROCK!").id;
const NO_DATE = { year: null, month: null, day: null };

async function setup() {
  const fake = new FakeAniList().seed([{ anime: FRIEREN, status: "COMPLETED", score: 9 }]);
  fake.customLists.ANIME = ["Comfort Shows", "Seasonal"];
  fake.customLists.MANGA = ["Shelf"];
  fake.entries.get(FRIEREN)!.customLists = ["Seasonal"];
  const { call } = await connect(fake);
  const update = (item: Record<string, unknown>, more = {}) => call("update_shows", { updates: [item], ...more });
  return { fake, call, update, entry: (id: number) => fake.entries.get(id) };
}

describe("custom lists", () => {
  test("a show goes on one and off another, and stays on the rest", async () => {
    const { update, entry, fake } = await setup();
    let r = await update({ anime: "frieren", addToLists: ["comfort shows"] });
    expect(r.text).toContain('Frieren: Beyond Journey’s End: on custom list "Comfort Shows".');
    expect(entry(FRIEREN)!.customLists).toEqual(["Seasonal", "Comfort Shows"]);
    r = await update({ anime: "frieren", removeFromLists: ["Seasonal"] });
    expect(r.text).toContain('off custom list "Seasonal".');
    expect(entry(FRIEREN)!.customLists).toEqual(["Comfort Shows"]);
    // Nothing else about the entry moved.
    expect(entry(FRIEREN)).toMatchObject({ status: "COMPLETED", scoreRaw: 90, progress: 28 });
    expect(fake.writes).toHaveLength(2);
  });

  test("one named twice is said once", async () => {
    const { update } = await setup();
    expect((await update({ anime: "frieren", addToLists: ["Comfort Shows", "comfort shows"] })).text).toContain('End: on custom list "Comfort Shows".');
  });

  test("a change that says nothing of them leaves them alone", async () => {
    const { update, entry, fake } = await setup();
    await update({ anime: "frieren", score: 10 });
    expect(fake.writes.at(-1)!.variables).not.toHaveProperty("customLists");
    expect(entry(FRIEREN)!.customLists).toEqual(["Seasonal"]);
  });

  test("a show not on the list is added as plan to watch", async () => {
    const { update, entry } = await setup();
    const r = await update({ anime: "bocchi the rock", addToLists: ["Comfort Shows"] });
    expect(r.text).toContain('not on list -> Plan to watch, on custom list "Comfort Shows"');
    expect(entry(BOCCHI)).toMatchObject({ status: "PLANNING", customLists: ["Comfort Shows"], startedAt: NO_DATE });
  });

  test("a show not on the list with a date is finished or started, not planned", async () => {
    const { update, entry } = await setup();
    await update({ anime: "bocchi the rock", completedAt: "2023-03", addToLists: ["Comfort Shows"] });
    expect(entry(BOCCHI)).toMatchObject({ status: "COMPLETED", progress: 12, startedAt: NO_DATE, completedAt: { year: 2023, month: 3, day: null } });
    const other = await setup();
    await other.update({ anime: "bocchi the rock", startedAt: "2026-11-01", private: true });
    expect(other.entry(BOCCHI)).toMatchObject({ status: "CURRENT", progress: 0, startedAt: { year: 2026, month: 11, day: 1 } });
  });

  test("one hidden from the status lists doesn't vanish with its last custom list", async () => {
    const { update, call, entry, fake } = await setup();
    fake.entries.get(FRIEREN)!.hiddenFromStatusLists = true;
    const r = await update({ anime: "frieren", removeFromLists: ["Seasonal"] });
    expect(r.text).toContain("shown under Completed again");
    expect(entry(FRIEREN)).toMatchObject({ customLists: [], hiddenFromStatusLists: false });
    await call("undo");
    expect(entry(FRIEREN)).toMatchObject({ customLists: ["Seasonal"], hiddenFromStatusLists: true });
    // On another list, it stays hidden.
    fake.entries.get(FRIEREN)!.customLists = ["Seasonal", "Comfort Shows"];
    const next = await connect(fake);
    await next.call("update_shows", { updates: [{ anime: "frieren", removeFromLists: ["Seasonal"] }] });
    expect(entry(FRIEREN)).toMatchObject({ customLists: ["Comfort Shows"], hiddenFromStatusLists: true });
  });

  test("a batch naming a list the user doesn't have reads the settings again once", async () => {
    const { call, fake } = await setup();
    const updates = ["frieren", "bocchi the rock", "dandadan", "chainsaw man"].map((anime) => ({ anime, addToLists: ["Favourites 2025"] }));
    const r = await call("update_shows", { updates, dryRun: true });
    expect(r.text.match(/No custom anime list/g)).toHaveLength(4);
    expect(fake.calls.filter((c) => /\bViewer\b/.test(c.query))).toHaveLength(2);
  });

  test("a list the user doesn't have changes nothing and names theirs", async () => {
    const { update, fake } = await setup();
    const r = await update({ anime: "frieren", addToLists: ["Best Ever"], score: 10 });
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toContain(`No custom anime list "Best Ever" on AniList. The user's are: Comfort Shows, Seasonal.`);
    // A manga's lists are its own.
    expect((await update({ anime: "chainsaw man", type: "manga", addToLists: ["Seasonal"] })).text).toContain("The user's are: Shelf.");
    expect(fake.writes).toEqual([]);
  });

  test("a name that could be two of them changes neither", async () => {
    const { update, fake } = await setup();
    fake.customLists.ANIME = ["Watch-List", "Watch.List"];
    expect((await update({ anime: "frieren", addToLists: ["watch list"] })).text).toContain("could be any of the user's custom anime lists Watch-List, Watch.List");
    expect(fake.writes).toEqual([]);
    expect((await update({ anime: "frieren", addToLists: ["watch.list"] })).text).toContain('on custom list "Watch.List"');
  });

  test("the same list both ways is refused", async () => {
    const { update, fake } = await setup();
    expect((await update({ anime: "frieren", addToLists: ["Seasonal"], removeFromLists: ["seasonal"] })).text).toContain("in both addToLists and removeFromLists");
    expect(fake.writes).toEqual([]);
  });

  test("says so when AniList answers without the change", async () => {
    const { update, fake } = await setup();
    const save = fake.save.bind(fake);
    fake.save = (args) => save({ ...args, customLists: undefined });
    expect((await update({ anime: "frieren", addToLists: ["Comfort Shows"] })).text).toContain(`AniList didn't change custom list "Comfort Shows"`);
  });
});

describe("private", () => {
  test("hides an entry and shows it again, and undo puts it back", async () => {
    const { update, call, entry } = await setup();
    expect((await update({ anime: "frieren", private: true })).text).toContain("End: now private.");
    expect(entry(FRIEREN)!.private).toBe(true);
    expect((await update({ anime: "frieren", private: true })).text).toContain("already private");
    expect((await update({ anime: "frieren", private: false })).text).toContain("no longer private");
    await call("undo", {});
    expect(entry(FRIEREN)!.private).toBe(true);
  });

  test("says so when AniList answers without the change", async () => {
    const { update, call, fake } = await setup();
    const save = fake.save.bind(fake);
    fake.save = (args) => save({ ...args, private: undefined });
    expect((await update({ anime: "frieren", private: true, score: 10 })).text).toContain("AniList didn't make it private: other people can still see it");
    expect((await call("add_to_list", { anime: "bocchi the rock", private: true })).text).toContain("AniList didn't make it private");
  });

  /** AniList saves, and answers about who can see an entry with null: to the save, or to everything. */
  const silent = async (about: RegExp) => {
    const { fake, entry } = await setup();
    const answer = fake.fetch;
    fake.fetch = async (url, init) => {
      const res = await answer(url, init);
      return about.test(String(init.body)) ? new Response((await res.text()).replace(/"private":(true|false)/g, '"private":null'), res) : res;
    };
    // Connected again, so the client reads through this.
    return { ...(await connect(fake)), fake, entry };
  };

  test("asks again when the save doesn't say who can see it, for the list and undo", async () => {
    const { call, entry } = await silent(/SaveMediaListEntry/);
    expect((await call("update_shows", { updates: [{ anime: "frieren", private: true }] })).text).toContain("now private");
    expect((await call("search_my_list", { private: false })).text).not.toContain("[154587]");
    await call("undo");
    expect(entry(FRIEREN)!.private).toBeFalsy();
  });

  test("also when the save was about something else", async () => {
    const { call, fake } = await silent(/SaveMediaListEntry/);
    fake.entries.get(FRIEREN)!.private = true;
    await call("rate_anime", { anime: "frieren", score: 10 });
    expect((await call("search_my_list", { private: true })).text).toContain("[154587]");
    expect((await call("undo")).isError).toBe(false);
  });

  test("and says so when AniList won't tell", async () => {
    const { call } = await silent(/./);
    expect((await call("update_shows", { updates: [{ anime: "frieren", private: false, score: 10 }] })).text).toContain("AniList didn't say who can see it now");
    expect((await call("add_to_list", { anime: "bocchi the rock", private: true })).text).toContain("AniList didn't say who can see it now");
  });

  test("add_to_list adds a show hidden from the start", async () => {
    const { call, entry } = await setup();
    expect((await call("add_to_list", { anime: "bocchi the rock", private: true })).text).toMatch(/Plan to watch, .*, private/);
    expect(entry(BOCCHI)).toMatchObject({ status: "PLANNING", private: true });
    const listed = await call("add_to_list", { anime: "frieren", private: true });
    expect(listed.text).toContain("To make it private, call update_shows with private: true.");
    expect(entry(FRIEREN)!.private).toBeFalsy();
  });
});

describe("rewatches", () => {
  test("sets the count, and undo restores it with the custom lists", async () => {
    const { update, call, entry } = await setup();
    const r = await update({ anime: "frieren", rewatches: 3, addToLists: ["Comfort Shows"] });
    expect(r.text).toContain('rewatches 0 -> 3, on custom list "Comfort Shows"');
    expect(r.text).toContain("rewatched 3 times");
    await call("undo", {});
    expect(entry(FRIEREN)).toMatchObject({ repeat: 0, customLists: ["Seasonal"] });
  });

  test("the count given wins over the one a finished rewatch would add", async () => {
    const { update, entry } = await setup();
    Object.assign(entry(FRIEREN)!, { status: "REPEATING", repeat: 1, progress: 10 });
    await update({ anime: "frieren", status: "COMPLETED", rewatches: 5 });
    expect(entry(FRIEREN)).toMatchObject({ status: "COMPLETED", repeat: 5 });
  });

  test("a show not on the list was finished some time ago: completed, with no dates made up", async () => {
    const { update, entry } = await setup();
    await update({ anime: "bocchi the rock", rewatches: 2 });
    expect(entry(BOCCHI)).toMatchObject({ status: "COMPLETED", progress: 12, repeat: 2, startedAt: NO_DATE, completedAt: NO_DATE });
  });
});

test("a planned show with a rewatch count was finished too", async () => {
  const { update, entry, fake } = await setup();
  fake.seed([{ anime: BOCCHI, status: "PLANNING" }]);
  await update({ anime: "bocchi the rock", rewatches: 2 });
  expect(entry(BOCCHI)).toMatchObject({ status: "COMPLETED", progress: 12, repeat: 2, startedAt: NO_DATE, completedAt: NO_DATE });
});

test("an import with a rewatch count is completed too, and says the count once", async () => {
  const { update, entry } = await setup();
  const r = await update({ anime: "bocchi the rock", rewatches: 2 }, { addOnly: true });
  expect(entry(BOCCHI)).toMatchObject({ status: "COMPLETED", progress: 12, repeat: 2, startedAt: NO_DATE, completedAt: NO_DATE });
  expect(r.text).toContain("rewatches 0 -> 2");
  expect(r.text).not.toContain("Rewatch count is now");
});

test("an import doesn't take a manga for a missing anime", async () => {
  const fake = new FakeAniList().seed([{ anime: "Oyasumi Punpun", status: "CURRENT", progress: 10 }]);
  const { call } = await connect(fake);
  const r = await call("update_shows", { updates: [{ anime: "oyasumi punpun" }], addOnly: true });
  expect(r.text).not.toContain("Already on your list");
  expect(fake.writes).toEqual([]);
});

test("a dry run says all of it and saves nothing", async () => {
  const { update, fake } = await setup();
  const r = await update({ anime: "frieren", private: true, rewatches: 1, addToLists: ["Comfort Shows"], removeFromLists: ["Seasonal"] }, { dryRun: true });
  expect(r.text).toContain('rewatches 0 -> 1, now private, on custom list "Comfort Shows", off custom list "Seasonal"');
  expect(fake.writes).toEqual([]);
});

test("clearing any of them on a show that isn't on the list doesn't add it", async () => {
  const { update, fake } = await setup();
  for (const item of [{ private: false }, { rewatches: 0 }, { removeFromLists: ["Seasonal"] }]) {
    expect((await update({ anime: "bocchi the rock", ...item })).text).toContain("isn't on your list, so there's nothing to clear");
  }
  expect(fake.writes).toEqual([]);
});

describe("which season, when none is named", () => {
  const THIRD = findMedia("Sousou no Frieren 3rd Season").id;
  const AOT = findMedia("Shingeki no Kyojin").id;
  const AOT2 = findMedia("Shingeki no Kyojin Season 2").id;

  /** The first season finished, a later one planned. */
  async function planned(later: number, first: number) {
    const s = await setup();
    s.fake.entries.clear();
    s.fake.seed([{ anime: first, status: "COMPLETED", score: 9 }, { anime: later, status: "PLANNING" }]);
    return s;
  }

  for (const [what, item, saved] of [
    ["a rewatch count", { rewatches: 2 }, { repeat: 2 }],
    ["a rewatch count and the status", { rewatches: 2, status: "COMPLETED" }, { repeat: 2 }],
    ["a rewatch count and a finish date", { rewatches: 2, completedAt: "2024-03-22" }, { repeat: 2, completedAt: { year: 2024, month: 3, day: 22 } }],
    ["private", { private: true }, { private: true }],
    ["a custom list", { addToLists: ["Comfort Shows"] }, { customLists: ["Comfort Shows"] }],
    ["a custom list and a note", { addToLists: ["Comfort Shows"], addNote: "with Sam" }, { customLists: ["Comfort Shows"], notes: "with Sam" }],
    ["private and a finish date", { private: true, completedAt: "2024-03-22" }, { private: true, completedAt: { year: 2024, month: 3, day: 22 } }],
    ["a score and a custom list", { score: 10, addToLists: ["Comfort Shows"] }, { scoreRaw: 100, customLists: ["Comfort Shows"] }],
    ["a score and private", { score: 10, private: true }, { scoreRaw: 100, private: true }],
  ] as const) {
    test(`${what} is of the one watched, not the one planned`, async () => {
      for (const [name, first, later] of [["frieren", FRIEREN, THIRD], ["attack on titan", AOT, AOT2]] as const) {
        const { update, entry } = await planned(later, first);
        const before = structuredClone(entry(later));
        expect((await update({ anime: name, ...item })).isError).toBe(false);
        expect(entry(first)).toMatchObject({ status: "COMPLETED", ...saved } as object);
        expect(entry(later)).toEqual(before);
      }
    });
  }

  test("a rewatch count is of the season finished, not the one being watched", async () => {
    const { update, fake } = await setup();
    fake.seed([{ anime: "Sousou no Frieren 2nd Season", status: "CURRENT", progress: 3 }]);
    await update({ anime: "frieren", rewatches: 2 });
    expect(fake.entries.get(FRIEREN)).toMatchObject({ repeat: 2 });
    const second = fake.entries.get(findMedia("Sousou no Frieren 2nd Season").id)!;
    expect(second).toMatchObject({ status: "CURRENT", progress: 3 });
    expect(second.repeat ?? 0).toBe(0);
  });

  test("a show that hasn't aired can't have been rewatched", async () => {
    const { update, fake } = await setup();
    fake.seed([{ anime: THIRD, status: "PLANNING" }]);
    for (const status of ["PLANNING", "CURRENT"] as const) {
      fake.entries.get(THIRD)!.status = status;
      for (const dryRun of [false, true]) {
        for (const more of [{}, { episodes: 28 }, { status: "COMPLETED" }]) {
          expect((await update({ anime: THIRD, rewatches: 2, ...more }, { dryRun })).text).toContain("hasn't aired yet, so it can't have been rewatched");
        }
      }
    }
    expect(fake.writes).toEqual([]);
  });
});

describe("an entry AniList won't say is private or not", () => {
  /** AniList never tells who can see an entry. */
  async function untold(hidden: boolean) {
    const fake = new FakeAniList().seed([{ anime: FRIEREN, status: "COMPLETED", score: 9 }]);
    fake.entries.get(FRIEREN)!.private = hidden;
    const real = fake.fetch;
    fake.fetch = async (url, init) => {
      const res = await real(url, init);
      return new Response((await res.text()).replace(/"private":(true|false)/g, '"private":null'), res);
    };
    const { call } = await connect(fake);
    return { fake, call };
  }

  test("isn't listed as one other people can see", async () => {
    const { call } = await untold(true);
    expect((await call("search_my_list", { private: false })).text).not.toContain(String(FRIEREN));
  });

  test("isn't made public by undo", async () => {
    const { fake, call } = await untold(true);
    await call("update_shows", { updates: [{ anime: "frieren", private: true, score: 10 }] });
    expect((await call("undo")).text).toContain("Restored");
    expect(fake.entries.get(FRIEREN)).toMatchObject({ private: true, scoreRaw: 90 });
  });

  test("is still undone once AniList says", async () => {
    const { fake } = await setup();
    const real = fake.fetch;
    let silent = true;
    fake.fetch = async (url, init) => {
      const res = await real(url, init);
      return silent ? new Response((await res.text()).replace(/"private":(true|false)/g, '"private":null'), res) : res;
    };
    const again = await connect(fake);
    await again.call("rate_anime", { anime: FRIEREN, score: 8 });
    silent = false;
    expect((await again.call("undo")).text).toContain("Restored");
    expect(fake.entries.get(FRIEREN)!.scoreRaw).toBe(90);
    // Anything else changed since still stops it.
    silent = true;
    await again.call("rate_anime", { anime: FRIEREN, score: 8 });
    fake.entries.get(FRIEREN)!.progress = 5;
    expect((await again.call("undo")).text).toContain("changed since");
  });

  test("comes back private when undo has to make it anew", async () => {
    const { fake, call } = await untold(true);
    await call("remove_from_list", { anime: FRIEREN });
    await call("remove_from_list", { anime: FRIEREN, confirmed: true });
    expect(fake.entries.has(FRIEREN)).toBe(false);
    expect((await call("undo")).text).toContain("so it was asked to make it private");
    expect(fake.entries.get(FRIEREN)).toMatchObject({ private: true, scoreRaw: 90 });
  });

  test("keeps a change to just that for undo, which takes back nothing else in its place", async () => {
    const { fake, call } = await untold(true);
    await call("rate_anime", { anime: FRIEREN, score: 8 });
    await call("update_shows", { updates: [{ anime: FRIEREN, private: false }] });
    const r = await call("undo");
    expect(r.text).toContain("Undid the last change (update_shows)");
    expect(r.text).toContain("AniList didn't say who could see it before, so that was left as it is now");
    expect(fake.entries.get(FRIEREN)!.scoreRaw).toBe(80);
  });
});

test("a rewatch count with every episode is of the one watched", async () => {
  const { fake, update } = await setup();
  fake.seed([{ anime: "Dandadan", status: "COMPLETED" }, { anime: "Dandadan 2nd Season", status: "PLANNING" }]);
  for (const more of [{ episodes: 12 }, { episodes: 12, status: "COMPLETED" }]) {
    await update({ anime: "dandadan", rewatches: 2, ...more });
    expect(fake.entries.get(findMedia("Dandadan").id)).toMatchObject({ status: "COMPLETED", progress: 12, repeat: 2 });
    expect(fake.entries.get(findMedia("Dandadan 2nd Season").id)).toMatchObject({ status: "PLANNING" });
  }
});

test("a rewatch count of 0 doesn't move finishing the season being watched to one finished before", async () => {
  const { fake, update } = await setup();
  fake.seed([{ anime: "Dandadan", status: "COMPLETED" }, { anime: "Dandadan 2nd Season", status: "CURRENT", progress: 11 }]);
  await update({ anime: "dandadan", status: "COMPLETED", rewatches: 0 });
  expect(fake.entries.get(findMedia("Dandadan 2nd Season").id)).toMatchObject({ status: "COMPLETED" });
});

test("undo leaves who can see an entry alone when the change did", async () => {
  const { fake } = await setup();
  const real = fake.fetch;
  let silent = false;
  fake.fetch = async (url, init) => {
    const res = await real(url, init);
    return silent ? new Response((await res.text()).replace(/"private":(true|false)/g, '"private":null'), res) : res;
  };
  const { call } = await connect(fake);
  await call("rate_anime", { anime: FRIEREN, score: 8 });
  // Made private on anilist.co since, and AniList doesn't say so.
  fake.entries.get(FRIEREN)!.private = true;
  silent = true;
  expect((await call("undo")).text).toContain("Restored");
  expect(fake.entries.get(FRIEREN)).toMatchObject({ private: true, scoreRaw: 90 });
});

describe("undo says what AniList didn't put back", () => {
  test("a removed entry it couldn't tell about, when AniList makes it public", async () => {
    const { fake } = await setup();
    const real = fake.fetch;
    let silent = true;
    fake.fetch = async (url, init) => {
      const res = await real(url, init);
      return silent ? new Response((await res.text()).replace(/"private":(true|false)/g, '"private":null'), res) : res;
    };
    const { call } = await connect(fake);
    await call("remove_from_list", { anime: FRIEREN });
    await call("remove_from_list", { anime: FRIEREN, confirmed: true });
    silent = false;
    const save = fake.save.bind(fake);
    fake.save = (args) => save({ ...args, private: undefined });
    const r = await call("undo");
    expect(r.text).toContain("AniList didn't make it private again: other people can see it");
    expect(r.text).not.toContain("put back as private");
  });

  test("who can see it", async () => {
    for (const [hidden, said] of [[true, "didn't make it private again"], [false, "didn't make it visible again"]] as const) {
      const { fake, call, update } = await setup();
      fake.entries.get(FRIEREN)!.private = hidden;
      await update({ anime: "frieren", private: !hidden });
      const save = fake.save.bind(fake);
      fake.save = (args) => save({ ...args, private: undefined });
      expect((await call("undo")).text).toContain(said);
    }
  });

  test("its custom lists", async () => {
    for (const [item, said] of [
      [{ removeFromLists: ["Seasonal"] }, `didn't put it back on custom list "Seasonal"`],
      [{ addToLists: ["Comfort Shows"] }, `didn't take it off custom list "Comfort Shows"`],
    ] as const) {
      const { fake, call, update } = await setup();
      await update({ anime: "frieren", ...item });
      const save = fake.save.bind(fake);
      fake.save = (args) => save({ ...args, customLists: undefined });
      expect((await call("undo")).text).toContain(said);
    }
  });

  test("and nothing more when it all came back", async () => {
    const { call, update } = await setup();
    await update({ anime: "frieren", private: true, addToLists: ["Comfort Shows"], removeFromLists: ["Seasonal"] });
    expect((await call("undo")).text).not.toContain("Not all of it came back");
  });
});

test("custom lists whose names differ only in case are kept apart", async () => {
  const { fake, call } = await setup();
  fake.customLists.ANIME = ["Watch", "WATCH"];
  fake.seed([{ anime: BOCCHI, status: "COMPLETED" }]);
  fake.entries.get(FRIEREN)!.customLists = ["Watch"];
  fake.entries.get(BOCCHI)!.customLists = ["WATCH"];
  const r = await call("search_my_list", { customList: "Watch" });
  expect(r.text).toContain(`[${FRIEREN}]`);
  expect(r.text).not.toContain(`[${BOCCHI}]`);
});
