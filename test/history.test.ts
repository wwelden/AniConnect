import { beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AniListClient } from "../src/anilist";
import { describeActivity, parsePeriod } from "../src/history";
import { createServer } from "../src/server";
import { HISTORY, PERSONA } from "./fixtures/persona";
import { catalog, FakeAniList, findMedia } from "./support/fake-anilist";

/** Tuesday. */
const NOW = Date.parse("2026-11-17T12:00:00Z");

function range(period: string, timeZone = "UTC", now = NOW) {
  const r = parsePeriod(period, now, timeZone);
  return [new Date(r.start).toISOString(), new Date(r.end).toISOString()];
}

describe("parsePeriod", () => {
  test("calendar periods, weeks starting Monday", () => {
    expect(range("today")).toEqual(["2026-11-17T00:00:00.000Z", "2026-11-18T00:00:00.000Z"]);
    expect(range("yesterday")).toEqual(["2026-11-16T00:00:00.000Z", "2026-11-17T00:00:00.000Z"]);
    expect(range("this week")).toEqual(["2026-11-16T00:00:00.000Z", "2026-11-18T00:00:00.000Z"]);
    expect(range("last week")).toEqual(["2026-11-09T00:00:00.000Z", "2026-11-16T00:00:00.000Z"]);
    expect(range("this month")).toEqual(["2026-11-01T00:00:00.000Z", "2026-11-18T00:00:00.000Z"]);
    expect(range("last month")).toEqual(["2026-10-01T00:00:00.000Z", "2026-11-01T00:00:00.000Z"]);
    expect(range("last year")).toEqual(["2025-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"]);
  });

  test("rolling periods", () => {
    expect(range("last 7 days")).toEqual(["2026-11-11T00:00:00.000Z", "2026-11-18T00:00:00.000Z"]);
    expect(range("past week")).toEqual(["2026-11-11T00:00:00.000Z", "2026-11-18T00:00:00.000Z"]);
    expect(range("in the last week")).toEqual(["2026-11-11T00:00:00.000Z", "2026-11-18T00:00:00.000Z"]);
    expect(range("the past 2 weeks")).toEqual(["2026-11-04T00:00:00.000Z", "2026-11-18T00:00:00.000Z"]);
    expect(range("last 3 months")).toEqual(["2026-08-18T00:00:00.000Z", "2026-11-18T00:00:00.000Z"]);
    // A month before March 31 is the end of February, not March 3.
    expect(range("past month", "UTC", Date.parse("2026-03-31T12:00:00Z"))).toEqual([
      "2026-03-01T00:00:00.000Z",
      "2026-04-01T00:00:00.000Z",
    ]);
  });

  test("month names take the most recent one that isn't in the future", () => {
    expect(range("in March")).toEqual(["2026-03-01T00:00:00.000Z", "2026-04-01T00:00:00.000Z"]);
    expect(range("December")).toEqual(["2025-12-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"]);
    expect(range("Sept 2024")).toEqual(["2024-09-01T00:00:00.000Z", "2024-10-01T00:00:00.000Z"]);
    expect(range("mar 14")).toEqual(["2026-03-14T00:00:00.000Z", "2026-03-15T00:00:00.000Z"]);
  });

  test("dates, ranges and open ends", () => {
    expect(range("2026-03-14")).toEqual(["2026-03-14T00:00:00.000Z", "2026-03-15T00:00:00.000Z"]);
    expect(range("2026-03")).toEqual(["2026-03-01T00:00:00.000Z", "2026-04-01T00:00:00.000Z"]);
    expect(range("2025")).toEqual(["2025-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"]);
    expect(range("2026-03-01 to 2026-03-15")).toEqual(["2026-03-01T00:00:00.000Z", "2026-03-16T00:00:00.000Z"]);
    expect(range("between March 1 and March 15")).toEqual(["2026-03-01T00:00:00.000Z", "2026-03-16T00:00:00.000Z"]);
    expect(range("since June")).toEqual(["2026-06-01T00:00:00.000Z", "2026-11-18T00:00:00.000Z"]);
    // The end of a range isn't pushed back a year just because it's later this month.
    expect(range("nov 10 to nov 20")).toEqual(["2026-11-10T00:00:00.000Z", "2026-11-21T00:00:00.000Z"]);
    expect(range("dec 20 to jan 5")).toEqual(["2025-12-20T00:00:00.000Z", "2026-01-06T00:00:00.000Z"]);
    expect(range("December 20 to December 25")).toEqual(["2025-12-20T00:00:00.000Z", "2025-12-26T00:00:00.000Z"]);
    expect(parsePeriod("all time", NOW, "UTC").start).toBe(0);
  });

  test("a year written only at the end of a range applies to its start", () => {
    expect(range("March 1 to March 15, 2025")).toEqual(["2025-03-01T00:00:00.000Z", "2025-03-16T00:00:00.000Z"]);
    expect(range("between March and June 2025")).toEqual(["2025-03-01T00:00:00.000Z", "2025-07-01T00:00:00.000Z"]);
    // A range that crosses New Year starts the year before.
    expect(range("Dec 20 to Jan 5, 2025")).toEqual(["2024-12-20T00:00:00.000Z", "2025-01-06T00:00:00.000Z"]);
    // A leap day that doesn't exist this year.
    expect(range("Feb 29 to Mar 1, 2024")).toEqual(["2024-02-29T00:00:00.000Z", "2024-03-02T00:00:00.000Z"]);
    // Swapped days in one month are an error, not a year-long range.
    expect(() => parsePeriod("March 20 to March 15, 2025", NOW, "UTC")).toThrow("ends before it starts");
  });

  test("days start at local midnight, across daylight saving changes", () => {
    // 12:00 UTC is 7 AM in New York, so "today" is still the 17th there.
    expect(range("today", "America/New_York")).toEqual(["2026-11-17T05:00:00.000Z", "2026-11-18T05:00:00.000Z"]);
    // March starts in EST (UTC-5) and ends in EDT (UTC-4).
    expect(range("March", "America/New_York")).toEqual(["2026-03-01T05:00:00.000Z", "2026-04-01T04:00:00.000Z"]);
    expect(range("today", "Asia/Tokyo")).toEqual(["2026-11-16T15:00:00.000Z", "2026-11-17T15:00:00.000Z"]);
    // Chile moves its clocks from midnight to 1 AM on Sep 6, 2026: that day starts at 1 AM.
    expect(range("today", "America/Santiago", Date.parse("2026-09-06T12:00:00Z"))).toEqual([
      "2026-09-06T04:00:00.000Z",
      "2026-09-07T03:00:00.000Z",
    ]);
    expect(range("yesterday", "America/Santiago", Date.parse("2026-09-06T12:00:00Z"))[1]).toBe("2026-09-06T04:00:00.000Z");
  });

  test("everyday phrases: weekends, nights, days ago, number words, ordinal dates", () => {
    // NOW is Tuesday, Nov 17: the weekend just gone is Nov 14-15.
    expect(range("this weekend")).toEqual(["2026-11-14T00:00:00.000Z", "2026-11-16T00:00:00.000Z"]);
    expect(range("last weekend")).toEqual(["2026-11-14T00:00:00.000Z", "2026-11-16T00:00:00.000Z"]);
    // On Sunday, "this weekend" is the one under way and "last weekend" the one before.
    const sunday = Date.parse("2026-11-22T12:00:00Z");
    expect(range("this weekend", "UTC", sunday)).toEqual(["2026-11-21T00:00:00.000Z", "2026-11-23T00:00:00.000Z"]);
    expect(range("last weekend", "UTC", sunday)).toEqual(["2026-11-14T00:00:00.000Z", "2026-11-16T00:00:00.000Z"]);
    expect(range("past weekend", "UTC", sunday)).toEqual(["2026-11-14T00:00:00.000Z", "2026-11-16T00:00:00.000Z"]);
    // Monday is yesterday; the range ends on the first Wednesday after it.
    expect(range("monday to wednesday")).toEqual(["2026-11-16T00:00:00.000Z", "2026-11-19T00:00:00.000Z"]);
    expect(range("last friday")).toEqual(["2026-11-13T00:00:00.000Z", "2026-11-14T00:00:00.000Z"]);
    expect(range("on Tuesday")).toEqual(["2026-11-10T00:00:00.000Z", "2026-11-11T00:00:00.000Z"]);
    expect(range("last night")).toEqual(["2026-11-16T00:00:00.000Z", "2026-11-18T00:00:00.000Z"]);
    expect(range("tonight")).toEqual(["2026-11-17T00:00:00.000Z", "2026-11-18T00:00:00.000Z"]);
    expect(range("last 24 hours")).toEqual(["2026-11-16T12:00:00.000Z", "2026-11-18T00:00:00.000Z"]);
    expect(range("past few hours")).toEqual(["2026-11-17T09:00:00.000Z", "2026-11-18T00:00:00.000Z"]);
    expect(range("2 days ago")).toEqual(["2026-11-15T00:00:00.000Z", "2026-11-16T00:00:00.000Z"]);
    expect(range("a week ago")).toEqual(["2026-11-10T00:00:00.000Z", "2026-11-11T00:00:00.000Z"]);
    expect(range("since a couple of days ago")).toEqual(["2026-11-15T00:00:00.000Z", "2026-11-18T00:00:00.000Z"]);
    expect(range("last two weeks")).toEqual(["2026-11-04T00:00:00.000Z", "2026-11-18T00:00:00.000Z"]);
    expect(range("the past couple of weeks")).toEqual(["2026-11-04T00:00:00.000Z", "2026-11-18T00:00:00.000Z"]);
    expect(range("past few days")).toEqual(["2026-11-15T00:00:00.000Z", "2026-11-18T00:00:00.000Z"]);
    expect(range("for the last week")).toEqual(["2026-11-11T00:00:00.000Z", "2026-11-18T00:00:00.000Z"]);
    expect(range("March 5th")).toEqual(["2026-03-05T00:00:00.000Z", "2026-03-06T00:00:00.000Z"]);
    expect(range("5 March")).toEqual(["2026-03-05T00:00:00.000Z", "2026-03-06T00:00:00.000Z"]);
    expect(range("the 21st of December")).toEqual(["2025-12-21T00:00:00.000Z", "2025-12-22T00:00:00.000Z"]);
    expect(range("1st March to 3rd March 2025")).toEqual(["2025-03-01T00:00:00.000Z", "2025-03-04T00:00:00.000Z"]);
  });

  test("rejects what it can't read, with examples", () => {
    expect(() => parsePeriod("whenever", NOW, "UTC")).toThrow('Couldn\'t read the time range "whenever"');
    expect(() => parsePeriod("Feb 30", NOW, "UTC")).toThrow("Couldn't read");
    expect(() => parsePeriod("2026-13", NOW, "UTC")).toThrow("Couldn't read");
    expect(() => parsePeriod("2027", NOW, "UTC")).toThrow("hasn't started yet");
    expect(() => parsePeriod("last 0 days", NOW, "UTC")).toThrow("hasn't started yet");
    expect(() => parsePeriod("someday", NOW, "UTC")).toThrow("Couldn't read");
    expect(() => parsePeriod("last 0 hours", NOW, "UTC")).toThrow("empty range");
    expect(() => parsePeriod("2 sundays ago", NOW, "UTC")).toThrow("Couldn't read");
    expect(() => parsePeriod("31st of June", NOW, "UTC")).toThrow("Couldn't read");
    expect(() => parsePeriod("2026-03-15 to 2026-03-01", NOW, "UTC")).toThrow("ends before it starts");
  });
});

describe("more everyday phrases (#108)", () => {
  test("\"this past\" reads as \"past\"", () => {
    expect(range("this past week")).toEqual(range("past week"));
    expect(range("this past weekend")).toEqual(range("past weekend"));
  });

  test("the day before yesterday", () => {
    expect(range("the day before yesterday")).toEqual(["2026-11-15T00:00:00.000Z", "2026-11-16T00:00:00.000Z"]);
    expect(range("day before yesterday")).toEqual(range("the day before yesterday"));
  });

  test("a range can end now or to date", () => {
    expect(range("2026-11-01 to now")).toEqual(["2026-11-01T00:00:00.000Z", "2026-11-18T00:00:00.000Z"]);
    expect(range("this month to date")).toEqual(range("this month"));
    expect(range("this year so far")).toEqual(range("this year"));
    expect(range("march 1 to date")).toEqual(["2026-03-01T00:00:00.000Z", "2026-11-18T00:00:00.000Z"]);
    expect(range("since march 1 to date")).toEqual(range("march 1 to date"));
  });

  test("a bare day at the end of a range is in the start's month", () => {
    expect(range("march 1 - 15")).toEqual(["2026-03-01T00:00:00.000Z", "2026-03-16T00:00:00.000Z"]);
    expect(range("march 1st to 15th")).toEqual(range("march 1 - 15"));
  });

  test("Feb 29 with no year is the latest one there was", () => {
    expect(range("feb 29")).toEqual(["2024-02-29T00:00:00.000Z", "2024-03-01T00:00:00.000Z"]);
    expect(range("29th of february")).toEqual(range("feb 29"));
    // With a year named, a day that year lacks is still refused.
    expect(() => parsePeriod("feb 29 2026", NOW, "UTC")).toThrow("Couldn't read");
  });
});

describe("describeActivity", () => {
  test("puts AniList's phrases in plain words", () => {
    expect(describeActivity({ status: "watched episode", progress: "3 - 5" })).toBe("watched episodes 3-5");
    expect(describeActivity({ status: "watched episode", progress: "7" })).toBe("watched episode 7");
    expect(describeActivity({ status: "rewatched episode", progress: "1 - 2" })).toBe("rewatched episodes 1-2");
    expect(describeActivity({ status: "completed", progress: null })).toBe("completed");
    expect(describeActivity({ status: "plans to watch", progress: null })).toBe("added to plan to watch");
    expect(describeActivity({ status: "paused watching", progress: null })).toBe("put on hold");
    expect(describeActivity({ status: "paused watching", progress: "12" })).toBe("put on hold at episode 12");
    expect(describeActivity({ status: "dropped", progress: "5" })).toBe("dropped at episode 5");
  });
});

describe("watch_history tool", () => {
  let fake: FakeAniList;
  let client: Client;
  let clock: number;

  async function call(name: string, args: Record<string, unknown>) {
    const result = (await client.callTool({ name, arguments: args })) as {
      content: { text: string }[];
      isError?: boolean;
    };
    return { text: result.content.map((c) => c.text).join("\n"), isError: Boolean(result.isError) };
  }

  beforeEach(async () => {
    clock = NOW;
    fake = new FakeAniList().seed(PERSONA).seedActivity(HISTORY);
    fake.clock = () => clock;
    const server = createServer(new AniListClient("t", fake.fetch), { now: () => clock });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
  });

  test("this week, newest first, grouped by day in the user's time zone", async () => {
    const r = await call("watch_history", { period: "this week", timeZone: "UTC" });
    expect(r.isError).toBe(false);
    // Titles are matched loosely: their display format is decided elsewhere.
    expect(r.text).toMatch(
      new RegExp(
        [
          "^List activity, Mon, Nov 16, 2026 to Tue, Nov 17, 2026 \\(UTC\\), newest first:",
          "Tue, Nov 17",
          "- 2:00 AM ONE PIECE: watched episodes 1098-1100",
          "Mon, Nov 16",
          "- 9:10 PM DAN DA DAN[^\\n]*: watched episodes 6-7",
          "Episodes logged in one sitting show as one range\\. AniList's activity feed can be incomplete[^\\n]*$",
        ].join("\\n"),
      ),
    );
    // Viewer and one page of activity.
    expect(fake.calls.length).toBe(2);
    expect(fake.calls[1]!.query).toContain("type: ANIME_LIST");
  });

  test("defaults to the last 7 days; times move with the time zone", async () => {
    const r = await call("watch_history", { timeZone: "America/Los_Angeles" });
    expect(r.text).toContain("Wed, Nov 11, 2026 to Tue, Nov 17, 2026 (America/Los_Angeles)");
    // 02:00 UTC on the 17th is 6 PM on the 16th in Los Angeles.
    expect(r.text).toContain("Mon, Nov 16\n- 6:00 PM ONE PIECE");
    expect(r.text).toMatch(/JUJUTSU KAISEN Season 2[^\n]*: watched episode 3/);
    expect(r.text).not.toContain("Oshi no Ko");
  });

  test("defaults to the user's AniList time zone", async () => {
    fake.timeZone = "-08:00";
    const r = await call("watch_history", { period: "this week" });
    expect(r.text).toContain("(-08:00), newest first:");
    expect(r.text).toContain("Mon, Nov 16\n- 6:00 PM ONE PIECE");
  });

  test("one show's history over all time", async () => {
    const r = await call("watch_history", { anime: "frieren", timeZone: "UTC" });
    expect(r.text).toMatch(/List activity for Frieren[^\n]*, all time \(UTC\)/);
    expect(r.text).toMatch(/Mon, Oct 5\n- 8:00 PM Frieren[^\n]*: completed\n- 7:00 PM Frieren[^\n]*: watched episodes 25-27/);
    expect(r.text).not.toContain("ONE PIECE");
  });

  test("a show no longer on the list is found on AniList by name", async () => {
    // Removed from the list after finishing it: the feed still has the history.
    fake = new FakeAniList().seedActivity([
      { anime: "Sousou no Frieren", status: "completed", at: "2026-10-05T20:00:00Z" },
    ]);
    fake.clock = () => clock;
    const server = createServer(new AniListClient("t", fake.fetch), { now: () => clock });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(st), client.connect(ct)]);

    const byId = await call("watch_history", { anime: 154587, timeZone: "UTC" });
    const byName = await call("watch_history", { anime: "frieren", timeZone: "UTC" });
    expect(byName.isError).toBe(false);
    expect(byName.text).toMatch(/^Matched "frieren" to Frieren[^\n]*: it's the first season\.\n/);
    expect(byName.text).toContain(byId.text);
    expect(byName.text).toMatch(/Mon, Oct 5\n- 8:00 PM Frieren[^\n]*: completed/);
    // Read-only: nothing was saved.
    expect(fake.calls.some((c) => c.query.includes("mutation"))).toBe(false);
  });

  test("a name that matches several shows off the list still asks which one", async () => {
    const r = await call("watch_history", { anime: "hunter x hunter", timeZone: "UTC" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Ask the user which one they mean");
    expect(r.text).not.toContain("Nothing was changed");
  });

  test("a named season is found on the list without searching AniList", async () => {
    const r = await call("watch_history", { anime: "jjk season 2", timeZone: "UTC" });
    expect(r.text).toMatch(/JUJUTSU KAISEN Season 2[^\n]*: watched episode 3/);
    // Viewer, the list, and one page of activity.
    expect(fake.calls.length).toBe(3);
    expect(fake.calls.some((c) => c.query.includes("search:"))).toBe(false);
  });

  test("records new episodes, merging an episode logged soon after into one range", async () => {
    await call("mark_episodes_watched", { anime: "dandadan" });
    clock += 20 * 60_000;
    await call("mark_episodes_watched", { anime: "dandadan" });
    clock += 2 * 60 * 60_000;
    await call("set_status", { anime: "Bocchi the Rock", status: "PAUSED" });
    const r = await call("watch_history", { period: "today", timeZone: "UTC" });
    expect(r.text).toMatch(/- 2:20 PM BOCCHI THE ROCK![^\n]*: put on hold\n- 12:00 PM DAN DA DAN[^\n]*: watched episodes 8-9\n/);
  });

  test("an empty range says the feed may be incomplete, not that nothing was watched", async () => {
    const r = await call("watch_history", { period: "2026-11-01", timeZone: "UTC" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("No anime list activity found (Sun, Nov 1, 2026, UTC). That doesn't prove nothing was watched");
  });

  /** `n` One Piece episode updates, one every 6 hours back from `from` (an ISO time). */
  function busy(n: number, from = "2026-11-16T10:00:00Z") {
    for (let i = 0; i < n; i++) {
      const at = new Date(Date.parse(from) - i * 6 * 3_600_000).toISOString();
      fake.seedActivity([{ anime: "ONE PIECE", status: "watched episode", progress: String(1000 - i), at }]);
    }
  }

  test("reads further pages of a busy range (#42)", async () => {
    // Four episodes a day for a month: 120 updates, more than one page of 50.
    busy(120, "2026-10-31T22:00:00Z");
    const r = await call("watch_history", { period: "last month", timeZone: "UTC" });
    expect(r.text).toContain("watched episode 1000");
    expect(r.text).toContain("watched episode 881");
    expect(r.text).not.toContain("Showing the");
    // Viewer and three pages of activity.
    expect(fake.calls.map((c) => c.variables.page).filter(Boolean)).toEqual([1, 2, 3]);
  });

  test("says when the range has more than three pages", async () => {
    busy(160);
    const r = await call("watch_history", { period: "all time", timeZone: "UTC" });
    expect(r.text).toContain("Showing the 150 most recent updates; ask about a shorter range to see earlier ones, or pass finished: true");
    expect(fake.calls.length).toBe(4);
  });

  /** `n` plan-to-watch adds spread evenly from `from` to `to` (ISO times), as a list import makes them. */
  function importList(n: number, from: string, to: string) {
    const [start, end] = [Date.parse(from), Date.parse(to)];
    fake.seedActivity(
      Array.from({ length: n }, (_, i) => ({
        anime: catalog[i % catalog.length]!.id,
        status: "plans to watch",
        at: new Date(start + Math.round(((end - start) * i) / Math.max(1, n - 1) / 1000) * 1000).toISOString(),
      })),
    );
  }

  const feedPages = () => fake.calls.map((c) => c.variables.page).filter(Boolean);

  test("a list import reads as one line and doesn't push the week's watching out", async () => {
    // Saturday. Monday and Tuesday's watching is in the persona's history.
    clock = Date.parse("2026-11-21T12:00:00Z");
    fake.seedActivity([{ anime: "Dandadan", status: "watched episode", progress: "8", at: "2026-11-18T20:00:00Z" }]);
    importList(135, "2026-11-20T06:16:00Z", "2026-11-20T06:43:00Z");
    // Then twenty episodes, one every half hour: with the import, more than 150 updates.
    for (let i = 0; i < 20; i++) {
      const at = new Date(Date.parse("2026-11-20T13:00:00Z") + i * 30 * 60_000).toISOString();
      fake.seedActivity([{ anime: "ONE PIECE", status: "watched episode", progress: String(1101 + i), at }]);
    }
    const r = await call("watch_history", { period: "this week", timeZone: "UTC" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("watched episode 1120");
    expect(r.text).toMatch(/\n- 6:16-6:43 AM: added 135 shows to plan to watch \([^\n]+ and 132 more\)\n/);
    expect(r.text.match(/plan to watch/g)).toHaveLength(1);
    expect(r.text).toMatch(/Wed, Nov 18\n- 8:00 PM DAN DA DAN[^\n]*: watched episode 8/);
    expect(r.text).toContain("Tue, Nov 17\n- 2:00 AM ONE PIECE: watched episodes 1098-1100");
    expect(r.text).toMatch(/Mon, Nov 16\n- 9:10 PM DAN DA DAN[^\n]*: watched episodes 6-7/);
    expect(r.text).not.toContain("Showing the");
    // 130 adds in the first three pages buy two more; the fourth is the last.
    expect(feedPages()).toEqual([1, 2, 3, 4]);
  });

  test("a huge import reads at most six pages, and says so", async () => {
    importList(400, "2026-11-17T08:00:00Z", "2026-11-17T09:00:00Z");
    const r = await call("watch_history", { period: "this week", timeZone: "UTC" });
    expect(r.text).toMatch(/\n- 8:15-9:00 AM: added 300 shows to plan to watch \([^\n]+ and 297 more\)\n/);
    expect(r.text).not.toContain("ONE PIECE");
    expect(r.text).toContain("Showing the 300 most recent updates (plan-to-watch adds in a row grouped); ask about a shorter range");
    expect(feedPages()).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test("a few adds read one per line; a run across noon names both halves of the day", async () => {
    importList(4, "2026-11-17T09:00:00Z", "2026-11-17T09:30:00Z");
    importList(5, "2026-11-17T11:58:00Z", "2026-11-17T12:02:00Z");
    clock = Date.parse("2026-11-17T13:00:00Z");
    const r = await call("watch_history", { period: "today", timeZone: "UTC" });
    // A run this short names every show.
    expect(r.text).toMatch(/- 11:58 AM-12:02 PM: added 5 shows to plan to watch \((?:[^,\n]+, ){4}[^,\n]+\)\n/);
    expect(r.text.match(/: added to plan to watch\n/g)).toHaveLength(4);
    expect(r.text).toMatch(/- 9:00 AM [^\n]+: added to plan to watch\n/);
  });

  test("two entries with the same title in a grouped run say which format each is", async () => {
    const [first, ...rest] = catalog.slice(0, 4);
    // A second entry sharing the first's title, as a light novel and its manga do.
    const twin = { ...first!, id: 990001, format: first!.format === "MOVIE" ? "TV" : "MOVIE" } as typeof first & {};
    catalog.push(twin);
    try {
      fake.seedActivity(
        [first!, twin, ...rest].map((m, i) => ({ anime: m.id, status: "plans to watch", at: `2026-11-17T09:0${i}:00Z` })),
      );
      const r = await call("watch_history", { period: "today", timeZone: "UTC" });
      const title = r.text.match(/added 5 shows to plan to watch \(([^\n]+)\)\n/)?.[1];
      expect(title).toBeDefined();
      // Newest first: the other three, then the twin, then the first.
      const shown = title!.split(", ");
      const name = shown.at(-1)!.replace(/ \([A-Z_]+\)$/, "");
      expect(shown.slice(-2)).toEqual([`${name} (${twin.format})`, `${name} (${first!.format})`]);
      // Titles no other entry in the run shares stay as they are.
      expect(shown.slice(0, 3).every((t) => !t.includes("("))).toBe(true);
    } finally {
      catalog.splice(catalog.indexOf(twin), 1);
    }
  });

  test("same-titled entries of one format say their IDs instead", async () => {
    const [first, ...rest] = catalog.slice(0, 4);
    const twin = { ...first!, id: 990002 } as typeof first & {};
    catalog.push(twin);
    try {
      fake.seedActivity(
        [first!, twin, ...rest].map((m, i) => ({ anime: m.id, status: "plans to watch", at: `2026-11-17T09:0${i}:00Z` })),
      );
      const r = await call("watch_history", { period: "today", timeZone: "UTC" });
      const shown = r.text.match(/added 5 shows to plan to watch \(([^\n]+)\)\n/)![1]!.split(", ");
      const name = shown.at(-1)!.replace(/ \[\d+\]$/, "");
      expect(shown.slice(-2)).toEqual([`${name} [${twin.id}]`, `${name} [${first!.id}]`]);
    } finally {
      catalog.splice(catalog.indexOf(twin), 1);
    }
  });

  test("one show's history keeps each plan-to-watch update", async () => {
    fake.seedActivity(
      Array.from({ length: 5 }, (_, i) => ({ anime: "Sousou no Frieren", status: "plans to watch", at: `2026-11-17T09:0${i}:00Z` })),
    );
    const r = await call("watch_history", { anime: "frieren", timeZone: "UTC" });
    expect(r.text.match(/Frieren[^\n]*: added to plan to watch\n/g)).toHaveLength(5);
    expect(r.text).not.toContain("added 5 shows");
  });

  test("finished shows over a long range come from the list's finish dates (#42)", async () => {
    // Hundreds of episode updates this year: the feed alone can't reach back to January.
    busy(300);
    const finish = (anime: string, completedAt: { year: number; month: number | null; day: number | null }) => {
      fake.entries.get(findMedia(anime).id)!.completedAt = completedAt;
    };
    finish("Jujutsu Kaisen", { year: 2026, month: 1, day: 20 });
    finish("SPY×FAMILY", { year: 2025, month: 12, day: 30 });
    finish("Mob Psycho 100", { year: 2026, month: null, day: null });
    finish("Shingeki no Kyojin", { year: 2026, month: 2, day: null });
    const r = await call("watch_history", { period: "this year", finished: true, timeZone: "UTC" });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/^Shows finished, Thu, Jan 1, 2026 to Tue, Nov 17, 2026 \(UTC\), newest first:\n/);
    expect(r.text).toMatch(/- Tue, Jan 20: JUJUTSU KAISEN\n/);
    expect(r.text).toMatch(/- 2026-02: Attack on Titan\n/);
    expect(r.text).toMatch(/- 2026: Mob Psycho 100\n/);
    expect(r.text).not.toContain("SPY");
    // The feed's three pages don't reach the finishes it logged in October.
    expect(r.text).toContain("The feed was read back to");
    // Viewer, list, and three pages of activity.
    expect(fake.calls.length).toBe(5);
  });

  test("finished shows with no finish date on the list come from the feed", async () => {
    const r = await call("watch_history", { period: "last month", finished: true, timeZone: "UTC" });
    expect(r.text).toMatch(/newest first:\n- Sun, Oct 25: Mob Psycho 100 II\n- Mon, Oct 5: Frieren[^\n]*\nDates are from the activity feed/);
    expect(r.text).not.toContain("Bocchi");
    expect(r.text).not.toContain("The feed was read back");

    // A finish date on the list overrides the feed: the user corrected it.
    expect((await call("update_shows", { updates: [{ anime: "frieren", completedAt: "2025-03" }] })).isError).toBe(false);
    const fixed = await call("watch_history", { period: "last month", finished: true, timeZone: "UTC" });
    expect(fixed.text).not.toContain("Frieren");
    const partial = await call("watch_history", { period: "2025", finished: true, timeZone: "UTC" });
    expect(partial.text).toMatch(/- 2025-03: Frieren/);
  });

  test("a partial finish date counts only when all of it is in the range", async () => {
    fake.entries.get(findMedia("Haikyuu!!").id)!.status = "COMPLETED";
    fake.entries.get(findMedia("Haikyuu!!").id)!.completedAt = { year: 2026, month: null, day: null };
    const r = await call("watch_history", { period: "last month", finished: true, timeZone: "UTC" });
    expect(r.text).not.toMatch(/Haikyu/i);
    expect((await call("watch_history", { period: "since January", finished: true, timeZone: "UTC" })).text).toMatch(/- 2026: Haikyu/i);
  });

  test("a finish date counts after the show is paused, dropped or planned again", async () => {
    // Finished in January, then a rewatch paused, another dropped and a third put back in
    // Plan to watch. The January completion is older than the three feed pages read.
    fake.seedActivity([{ anime: "Jujutsu Kaisen", status: "completed", at: "2026-01-20T20:00:00Z" }]);
    busy(300);
    for (const [anime, status] of [
      ["Jujutsu Kaisen", "PAUSED"],
      ["SPY×FAMILY", "DROPPED"],
      ["Mob Psycho 100", "PLANNING"],
    ] as const) {
      const e = fake.entries.get(findMedia(anime).id)!;
      e.status = status;
      e.completedAt = { year: 2026, month: 1, day: 20 };
    }
    const r = await call("watch_history", { period: "this year", finished: true, timeZone: "UTC" });
    expect(r.text).toMatch(/- Tue, Jan 20: JUJUTSU KAISEN\n/);
    expect(r.text).toMatch(/- Tue, Jan 20: SPY x FAMILY\n/);
    expect(r.text).toMatch(/- Tue, Jan 20: Mob Psycho 100\n/);
    expect(r.text).toContain("The feed was read back to Fri, Oct 9, 2026");
  });

  test("a partial finish date doesn't hide the feed's exact time for it", async () => {
    // Finished on Mar 14 by the feed; the list only says 2026.
    fake.entries.get(findMedia("Bocchi the Rock!").id)!.completedAt = { year: 2026, month: null, day: null };
    const r = await call("watch_history", { period: "March", finished: true, timeZone: "UTC" });
    expect(r.text).toMatch(/- Sat, Mar 14: BOCCHI THE ROCK!/);
  });

  test("finished for one show, and none in the range", async () => {
    const r = await call("watch_history", { anime: "frieren", finished: true, timeZone: "UTC" });
    expect(r.text).toMatch(/\nShows finished \(Frieren[^\n]*\), all time \(UTC\), newest first:\n- Mon, Oct 5: Frieren[^\n]*\nDates are/);
    expect(r.text).not.toContain("Mob Psycho");
    const none = await call("watch_history", { period: "this week", finished: true, timeZone: "UTC" });
    expect(none.text).toMatch(/^No finished shows found \(Mon, Nov 16, 2026 to Tue, Nov 17, 2026, UTC\)\. That doesn't prove nothing was finished/);
  });

  test("bad input is a readable error", async () => {
    expect((await call("watch_history", { period: "a while ago" })).text).toContain("Couldn't read the time range");
    expect((await call("watch_history", { timeZone: "Mars/Olympus" })).text).toContain("Unknown time zone");
  });

  test("prior-year activities include the year in both history and finished output", async () => {
    fake.seedActivity([
      { anime: "Sousou no Frieren", status: "watched episode", progress: "1", at: "2025-12-31T23:30:00Z" },
      { anime: "ONE PIECE", status: "completed", at: "2025-12-31T23:45:00Z" },
    ]);
    const hist = await call("watch_history", { period: "2025-12-31", timeZone: "-05:00" });
    expect(hist.text).toContain("Wed, Dec 31, 2025\n- 6:45 PM ONE PIECE: completed\n- 6:30 PM Frieren");
    const fin = await call("watch_history", { period: "2025-12-31", finished: true, timeZone: "+05:30" });
    // 2025-12-31T23:45:00Z is already Thu, Jan 1, 2026 in +05:30, so not in 2025-12-31 (+05:30).
    expect(fin.text).toContain("No finished shows found");
    const finNext = await call("watch_history", { period: "2026-01-01", finished: true, timeZone: "+05:30" });
    expect(finNext.text).toContain("- Thu, Jan 1: ONE PIECE");
  });
});
