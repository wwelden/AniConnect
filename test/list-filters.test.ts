/** search_my_list's genre, tag, custom list, private and rewatch filters, and arguments no tool has. */
import { describe, expect, test } from "bun:test";
import { WRITE_TOOLS } from "../src/server";
import { connect } from "./support/connect";
import { FakeAniList, findMedia } from "./support/fake-anilist";

const id = (title: string) => findMedia(title).id;
const FRIEREN = id("Sousou no Frieren");
const BOCCHI = id("BOCCHI THE ROCK!");
const CSM = id("Chainsaw Man");
const FMA = id("Hagane no Renkinjutsushi: FULLMETAL ALCHEMIST");

function seeded() {
  const fake = new FakeAniList().seed([
    { anime: FRIEREN, status: "COMPLETED", score: 9 },
    { anime: BOCCHI, status: "COMPLETED", score: 8 },
    { anime: CSM, status: "PLANNING" },
    { anime: FMA, status: "COMPLETED", score: 10 },
  ]);
  fake.customLists.ANIME = ["Comfort Shows", "To Rewatch!"];
  Object.assign(fake.entries.get(BOCCHI)!, { customLists: ["Comfort Shows"], private: true });
  Object.assign(fake.entries.get(FMA)!, { customLists: ["Comfort Shows", "To Rewatch!"], repeat: 3 });
  return fake;
}

async function list(args: Record<string, unknown>, fake = seeded()) {
  const { call } = await connect(fake);
  const result = await call("search_my_list", args);
  expect([...fake.unmodeled]).toEqual([]);
  return { ...result, ids: [...result.text.matchAll(/^\[(\d+)\]/gm)].map((m) => Number(m[1])).sort((a, b) => a - b) };
}
const sorted = (...ids: number[]) => ids.sort((a, b) => a - b);

describe("genres and tags", () => {
  test("all of the genres, and none of the ones left out", async () => {
    const r = await list({ genres: ["Adventure", "Fantasy"] });
    expect(r.ids).toEqual(sorted(FRIEREN, FMA));
    expect(r.text).toStartWith("2 matches on tester's list for Adventure and Fantasy:");
    expect((await list({ genres: ["Adventure", "Fantasy"], exclude: ["action"] })).ids).toEqual([FRIEREN]);
  });

  test("genres cost no more than the list; tags one request for them and one for AniList's tag names", async () => {
    const fake = seeded();
    await list({ genres: ["Comedy"] }, fake);
    expect(fake.charged).toBe(2);
    const r = await list({ tags: ["iyashikei"], genres: ["Comedy"] }, fake);
    expect(r.text).toContain("tagged Iyashikei");
  });

  test("a tag counts from the rank search_anime counts it from, and a genre given as a tag is the genre", async () => {
    const tags = (title: number) => findMedia(title).tags!;
    const strong = tags(BOCCHI).find((t) => (t.rank ?? 0) >= 60 && !t.isAdult)!.name;
    const r = await list({ tags: [strong] });
    expect(r.ids).toContain(BOCCHI);
    for (const show of r.ids) expect(tags(show).find((t) => t.name === strong)!.rank).toBeGreaterThanOrEqual(60);
    expect((await list({ exclude: [strong] })).ids).not.toContain(BOCCHI);
    expect((await list({ tags: ["fantasy"], status: "COMPLETED" })).ids).toEqual(sorted(FRIEREN, FMA));
  });

  test("a tag AniList doesn't have comes back with the closest", async () => {
    const r = await list({ tags: ["Time Traveling"] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('No AniList tag "Time Traveling"');
  });
});

describe("custom lists, private entries and rewatches", () => {
  test("a custom list by name, whatever its case and punctuation", async () => {
    const r = await list({ customList: "comfort shows" });
    expect(r.ids).toEqual(sorted(BOCCHI, FMA));
    expect(r.text).toStartWith(`2 matches on tester's list for custom list "Comfort Shows":`);
    expect((await list({ customList: "to rewatch" })).ids).toEqual([FMA]);
  });

  test("an unknown one names the user's lists, after looking for one just made", async () => {
    const fake = seeded();
    const r = await list({ customList: "Favourites" }, fake);
    expect(r).toMatchObject({ isError: true, text: `No custom anime list "Favourites" on AniList. The user's are: Comfort Shows, To Rewatch!.` });
    const { call } = await connect(fake);
    await call("search_my_list", {});
    fake.customLists.ANIME.push("Brand New");
    expect((await call("search_my_list", { customList: "brand new" })).text).toBe(`Nothing on tester's list matching custom list "Brand New".`);
    expect((await list({ customList: "x", type: "manga" })).text).toContain("no custom manga lists");
  });

  test("private entries, or only the rest, and each line says so", async () => {
    const r = await list({ private: true });
    expect(r.ids).toEqual([BOCCHI]);
    expect(r.text).toMatch(/8\/10, private, on custom list Comfort Shows$/m);
    expect((await list({ private: false })).ids).toEqual(sorted(FRIEREN, CSM, FMA));
  });

  test("how often a show was rewatched, most first", async () => {
    const r = await list({ sort: "rewatches" });
    expect(r.text.split("\n")[0]).toBe("4 matches on tester's list, most rewatched first:");
    expect(r.text.split("\n")[1]).toContain("10/10, rewatched 3 times, on custom lists Comfort Shows, To Rewatch!");
  });
});

describe("arguments a tool doesn't have", () => {
  test("are refused with the ones it does, and nothing is changed", async () => {
    const fake = seeded();
    const { call, mcp } = await connect(fake);
    const r = await call("search_my_list", { genre: "Action" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Unknown argument `genre`. The arguments are: type, report,");
    const wrote = await call("update_shows", { updates: [{ anime: FRIEREN, rating: 7 }] });
    expect(wrote.isError).toBe(true);
    expect(wrote.text).toContain("Unknown argument `rating`");
    expect(fake.calls).toEqual([]);
    // Every tool says so in its schema too, and the writes most of all.
    const { tools } = await mcp.listTools();
    for (const t of tools) expect([t.name, (t.inputSchema as { additionalProperties?: unknown }).additionalProperties]).toEqual([t.name, false]);
    expect(tools.filter((t) => (WRITE_TOOLS as readonly string[]).includes(t.name))).toHaveLength(WRITE_TOOLS.length);
  });

  test("report and favorites take none of the filters", async () => {
    expect((await list({ report: "stats", genres: ["Action"] })).text).toContain("call again without `genres`");
    expect((await list({ favorites: true, private: true })).text).toContain("call again without `private`");
  });
});
