/**
 * The user's AniList time zone: air times in whats_next and "today" for start and finish dates.
 * `bun test` runs with the server clock in UTC, so the dates below are a day ahead of or behind it.
 */
import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AniListClient, parseTimeZone } from "../src/anilist";
import { dayOf, startOf } from "../src/history";
import { createFormatterCache, MAX_ZONE_CACHE, todayFuzzy } from "../src/logic";
import { createServer } from "../src/server";
import { checkTimeZone, formatAirTime, parts } from "../src/whatsnext";
import { FakeAniList } from "./support/fake-anilist";

const EP8_AIRS = 1795183200; // Apothecary Diaries S3 episode 8: 2026-11-20 14:00 UTC
const APOTHECARY_S3 = "Kusuriya no Hitorigoto 3rd Season";

async function connect(timeZone: string | null, now: number, hosted = false) {
  const fake = new FakeAniList();
  fake.timeZone = timeZone;
  const server = createServer(new AniListClient("t", fake.fetch), { now: () => now, hosted });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(b), client.connect(a)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { text: r.content[0]!.text, isError: Boolean(r.isError) };
  };
  return { fake, call };
}

describe("parseTimeZone", () => {
  test("offsets become +HH:MM", () => {
    expect(parseTimeZone("-05:00")).toBe("-05:00");
    expect(parseTimeZone("+05:30")).toBe("+05:30");
    expect(parseTimeZone("9")).toBe("+09:00");
    expect(parseTimeZone("-0330")).toBe("-03:30");
    expect(parseTimeZone("UTC+01:00")).toBe("+01:00");
  });

  test("IANA names pass through", () => {
    expect(parseTimeZone("America/New_York")).toBe("America/New_York");
  });

  test("empty or unreadable values are null", () => {
    expect(parseTimeZone(null)).toBeNull();
    expect(parseTimeZone(undefined)).toBeNull();
    expect(parseTimeZone("")).toBeNull();
    expect(parseTimeZone("+25:00")).toBeNull();
    expect(parseTimeZone("Mars/Olympus")).toBeNull();
  });
});

describe("todayFuzzy", () => {
  const lateUtc = new Date("2026-11-17T23:30:00Z");
  test("in a zone", () => {
    expect(todayFuzzy(lateUtc, "+09:00")).toEqual({ year: 2026, month: 11, day: 18 });
    expect(todayFuzzy(lateUtc, "America/New_York")).toEqual({ year: 2026, month: 11, day: 17 });
    expect(todayFuzzy(new Date("2026-12-31T20:00:00Z"), "+05:00")).toEqual({ year: 2027, month: 1, day: 1 });
  });
});

describe("start and finish dates use the AniList time zone", () => {
  test("a zone a day ahead of the server clock", async () => {
    // 23:30 UTC on Nov 17 is 08:30 on Nov 18 in UTC+09:00.
    const { fake, call } = await connect("+09:00", Date.parse("2026-11-17T23:30:00Z"));
    await call("mark_episodes_watched", { anime: 16498 });
    expect(fake.entries.get(16498)!.startedAt).toEqual({ year: 2026, month: 11, day: 18 });
  });

  test("a zone a day behind the server clock", async () => {
    // 02:00 UTC on Nov 17 is 21:00 on Nov 16 in UTC-05:00.
    const { fake, call } = await connect("-05:00", Date.parse("2026-11-17T02:00:00Z"));
    await call("set_progress", { anime: 16498, episodes: 25 });
    expect(fake.entries.get(16498)!.startedAt).toEqual({ year: 2026, month: 11, day: 16 });
    expect(fake.entries.get(16498)!.completedAt).toEqual({ year: 2026, month: 11, day: 16 });
  });

  test("an IANA name works too", async () => {
    const { fake, call } = await connect("America/Los_Angeles", Date.parse("2026-11-17T02:00:00Z"));
    await call("mark_episodes_watched", { anime: 16498 });
    expect(fake.entries.get(16498)!.startedAt).toEqual({ year: 2026, month: 11, day: 16 });
  });

  test("no AniList zone falls back to the server's", async () => {
    const now = Date.parse("2026-11-17T23:30:00Z");
    const { fake, call } = await connect(null, now);
    await call("mark_episodes_watched", { anime: 16498 });
    expect(fake.entries.get(16498)!.startedAt).toEqual(todayFuzzy(new Date(now)));
  });
});

describe("the hosted server's clock says nothing about the user's day (#38)", () => {
  const CHAINSAW_MAN = 127230;
  const NOV_17 = { year: 2026, month: 11, day: 17 };
  const NOV_18 = { year: 2026, month: 11, day: 18 };
  // 02:00 UTC on Nov 18 is 9 PM on Nov 17 in New York; 23:30 UTC on Nov 17 is 8:30 AM on Nov 18 in Tokyo.
  const NY_9PM = Date.parse("2026-11-18T02:00:00Z");
  const TOKYO_MORNING = Date.parse("2026-11-17T23:30:00Z");

  test("a timeZone argument gives the user's day", async () => {
    const { fake, call } = await connect(null, NY_9PM, true);
    const r = await call("set_status", { anime: CHAINSAW_MAN, status: "COMPLETED", timeZone: "America/New_York" });
    expect(r.text).toContain("Start date set to 2026-11-17, finish date set to 2026-11-17.");
    expect(r.text).not.toContain("UTC");
    expect(fake.entries.get(CHAINSAW_MAN)!.completedAt).toEqual(NOV_17);
  });

  test("the argument wins over the AniList zone", async () => {
    const { fake, call } = await connect("+09:00", NY_9PM, true);
    await call("update_shows", { updates: [{ anime: CHAINSAW_MAN, status: "CURRENT" }], timeZone: "America/New_York" });
    expect(fake.entries.get(CHAINSAW_MAN)!.startedAt).toEqual(NOV_17);
  });

  test("an unknown zone takes UTC and says so", async () => {
    const { fake, call } = await connect(null, NY_9PM, true);
    const r = await call("mark_episodes_watched", { anime: CHAINSAW_MAN });
    expect(r.text).toContain("Start date set to 2026-11-18. Today's date was taken in UTC");
    expect(fake.entries.get(CHAINSAW_MAN)!.startedAt).toEqual(NOV_18);
  });

  test("update_shows says it once for the whole batch", async () => {
    const { call } = await connect(null, NY_9PM, true);
    const r = await call("update_shows", { updates: [{ anime: CHAINSAW_MAN, status: "CURRENT" }, { anime: 16498, status: "CURRENT" }] });
    expect(r.text.match(/taken in UTC/g)).toHaveLength(1);
  });

  test("an empty timeZone counts as none", async () => {
    const { fake, call } = await connect("America/New_York", NY_9PM, true);
    const r = await call("set_status", { anime: CHAINSAW_MAN, status: "CURRENT", timeZone: "" });
    expect(r.isError).toBe(false);
    expect(fake.entries.get(CHAINSAW_MAN)!.startedAt).toEqual(NOV_17);
  });

  test("an unknown zone allows the date where it's already tomorrow", async () => {
    const { fake, call } = await connect(null, TOKYO_MORNING, true);
    const r = await call("update_shows", { updates: [{ anime: CHAINSAW_MAN, status: "COMPLETED", completedAt: "2026-11-18" }] });
    expect(r.isError).toBe(false);
    expect(fake.entries.get(CHAINSAW_MAN)!.completedAt).toEqual(NOV_18);
    const later = await call("update_shows", { updates: [{ anime: CHAINSAW_MAN, completedAt: "2026-11-19" }] });
    expect(later.text).toContain("2026-11-19 is in the future (today is 2026-11-17)");
  });

  test("a start date a day past UTC isn't refused for being after today's finish", async () => {
    const { fake, call } = await connect(null, TOKYO_MORNING, true);
    const r = await call("update_shows", { updates: [{ anime: CHAINSAW_MAN, status: "COMPLETED", startedAt: "2026-11-18" }] });
    expect(r.isError).toBe(false);
    expect(fake.entries.get(CHAINSAW_MAN)!.startedAt).toEqual(NOV_18);
    expect(fake.entries.get(CHAINSAW_MAN)!.completedAt).toEqual(NOV_18);
  });

  for (const [tool, args] of [
    ["set_status", { status: "COMPLETED" }],
    ["set_progress", { episodes: 12 }],
  ] as const) {
    test(`${tool} doesn't fill in a finish date before a start a day past UTC`, async () => {
      const { fake, call } = await connect(null, TOKYO_MORNING, true);
      await call("update_shows", { updates: [{ anime: CHAINSAW_MAN, status: "CURRENT", startedAt: "2026-11-18" }] });
      const r = await call(tool, { anime: CHAINSAW_MAN, ...args });
      expect(r.text).toContain("Finish date set to 2026-11-18.");
      expect(fake.entries.get(CHAINSAW_MAN)!.completedAt).toEqual(NOV_18);
    });
  }

  test("a known zone gets no leeway", async () => {
    const { call } = await connect("UTC", TOKYO_MORNING, true);
    const r = await call("update_shows", { updates: [{ anime: CHAINSAW_MAN, completedAt: "2026-11-18" }] });
    expect(r.text).toContain("2026-11-18 is in the future (today is 2026-11-17)");
  });

  test("an unknown time zone name is refused", async () => {
    const { fake, call } = await connect(null, NY_9PM, true);
    const r = await call("set_status", { anime: CHAINSAW_MAN, status: "CURRENT", timeZone: "Mars/Olympus" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Unknown time zone");
    expect(fake.entries.has(CHAINSAW_MAN)).toBe(false);
  });
});

describe("whats_next air times use the AniList time zone", () => {
  const NOW = Date.parse("2026-11-17T12:00:00Z");

  async function apothecary(timeZone: string | null, args: Record<string, unknown> = {}) {
    const { fake, call } = await connect(timeZone, NOW);
    fake.seed([{ anime: APOTHECARY_S3, status: "CURRENT", progress: 7 }]);
    const r = await call("whats_next", { anime: "apothecary diaries", ...args });
    expect(r.isError).toBe(false);
    return { text: r.text, requests: fake.calls.length };
  }

  test("an offset is used and named, since it has no daylight saving", async () => {
    const r = await apothecary("-05:00");
    expect(r.text).toContain("episode 8 airs Fri, Nov 20 at 9:00 AM UTC-05:00 (in 3 days)");
  });

  test("an IANA name is used without a label", async () => {
    const r = await apothecary("Asia/Tokyo");
    expect(r.text).toContain("episode 8 airs Fri, Nov 20 at 11:00 PM (in 3 days)");
  });

  test("an explicit timeZone argument wins over the setting", async () => {
    const r = await apothecary("-05:00", { timeZone: "Asia/Tokyo" });
    expect(r.text).toContain("episode 8 airs Fri, Nov 20 at 11:00 PM (in 3 days)");
  });

  test("no AniList zone falls back to the server's", async () => {
    const r = await apothecary(null);
    const serverZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(r.text).toContain(`episode 8 airs ${formatAirTime(EP8_AIRS, NOW, serverZone)}`);
  });

  test("on the hosted server, no AniList zone means UTC, named, with a note (not the host's zone)", async () => {
    const { fake, call } = await connect(null, NOW, true);
    fake.seed([{ anime: APOTHECARY_S3, status: "CURRENT", progress: 7 }]);
    const one = await call("whats_next", { anime: "apothecary diaries" });
    expect(one.text).toContain("Next: episode 8 airs Fri, Nov 20 at 2:00 PM UTC (in 3 days).");
    expect(one.text).toEndWith("Times and days are in UTC, as the user's time zone is unknown (none is set on AniList): to see them in theirs, call again with timeZone.");
    const all = await call("whats_next", {});
    expect(all.text).toContain("episode 8 airs Fri, Nov 20 at 2:00 PM UTC (in 3 days)");
    expect(all.text).toContain("Times and days are in UTC");
  });

  test("on the hosted server, a zone from AniList or the call needs no note", async () => {
    for (const [zone, args] of [["Asia/Tokyo", {}], [null, { timeZone: "Asia/Tokyo" }]] as const) {
      const { fake, call } = await connect(zone, NOW, true);
      fake.seed([{ anime: APOTHECARY_S3, status: "CURRENT", progress: 7 }]);
      const r = await call("whats_next", { anime: "apothecary diaries", ...args });
      expect(r.text).toContain("episode 8 airs Fri, Nov 20 at 11:00 PM (in 3 days)");
      expect(r.text).not.toContain("Times and days are in UTC");
    }
  });

  test("the setting costs no extra request", async () => {
    const withZone = await apothecary("-05:00");
    const withArg = await apothecary("-05:00", { timeZone: "UTC" });
    expect(withZone.requests).toBe(withArg.requests);
  });
});

test("formatAirTime days count in an offset zone", () => {
  // 01:00 UTC on Nov 18 is still Nov 17 in UTC-05:00: "today".
  expect(formatAirTime(Date.parse("2026-11-18T01:00:00Z") / 1000, Date.parse("2026-11-17T12:00:00Z"), "-05:00")).toBe(
    "Tue, Nov 17 at 8:00 PM UTC-05:00 (today)",
  );
});

describe("watch_history on the hosted server with no time zone known", () => {
  // 03:00 UTC on Nov 18 is still Nov 17 in the Americas: "today" is the UTC day, and says so.
  const NOW = Date.parse("2026-11-18T03:00:00Z");

  test("days are UTC days, named, with a note", async () => {
    const { call } = await connect(null, NOW, true);
    const r = await call("watch_history", { period: "today" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("Wed, Nov 18, 2026, UTC");
    expect(r.text).toEndWith("call again with timeZone.");
  });

  test("a timeZone argument is used instead, with no note", async () => {
    const { call } = await connect(null, NOW, true);
    const r = await call("watch_history", { period: "today", timeZone: "America/New_York" });
    expect(r.text).toContain("Tue, Nov 17, 2026, America/New_York");
    expect(r.text).not.toContain("Times and days are in UTC");
  });

  test("the local server keeps using its own zone, with no note", async () => {
    const { call } = await connect(null, NOW);
    const r = await call("watch_history", { period: "today" });
    expect(r.text).not.toContain("Times and days are in UTC");
  });
});

describe("fixed-offset fast path matches Intl.DateTimeFormat identically", () => {
  function intlParts(ms: number, timeZone: string) {
    const fields = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }).formatToParts(ms);
    const get = (type: Intl.DateTimeFormatPartTypes) => fields.find((f) => f.type === type)?.value ?? "";
    return {
      weekday: get("weekday"),
      month: get("month"),
      day: Number(get("day")),
      year: Number(get("year")),
      time: `${get("hour")}:${get("minute")} ${get("dayPeriod")}`,
    };
  }

  function intlFuzzy(now: Date, timeZone: string) {
    const fields = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
    }).formatToParts(now);
    const get = (type: Intl.DateTimeFormatPartTypes) => Number(fields.find((f) => f.type === type)?.value);
    return { year: get("year"), month: get("month"), day: get("day") };
  }

  test("edge hours (midnight, noon, 12:05, 1:05), half-hour/negative/UTC offsets, and leap days", () => {
    const zones = ["UTC", "+00:00", "-00:00", "-05:00", "+05:30", "+05:45", "-03:30", "+14:00", "-12:00"];
    const timestamps = [
      Date.parse("2024-02-28T23:30:00Z"),
      Date.parse("2024-02-29T00:00:00Z"),
      Date.parse("2024-02-29T00:05:00Z"),
      Date.parse("2024-02-29T12:00:00Z"),
      Date.parse("2024-02-29T12:05:00Z"),
      Date.parse("2024-02-29T13:05:00Z"),
      Date.parse("2024-02-29T18:30:00Z"), // midnight in +05:30
      Date.parse("2024-02-29T23:59:59Z"),
      Date.parse("2026-12-31T18:30:00Z"), // Jan 1 2027 12:00 AM in +05:30
      Date.parse("2026-12-31T23:59:00Z"),
      Date.parse("2026-01-01T00:00:00Z"),
      Date.parse("2026-01-01T04:59:00Z"), // Dec 31 2025 11:59 PM in -05:00
    ];

    for (const tz of zones) {
      for (const ms of timestamps) {
        expect(parts(ms, tz)).toEqual(intlParts(ms, tz));
        const fuzzy = todayFuzzy(new Date(ms), tz);
        expect(fuzzy).toEqual(intlFuzzy(new Date(ms), tz));
        expect(dayOf(ms, tz)).toEqual({ year: fuzzy.year!, month: fuzzy.month!, day: fuzzy.day! });
      }
    }

    // Spot-check exact 12-hour clock formatting on UTC
    expect(parts(Date.parse("2024-02-29T00:00:00Z"), "UTC").time).toBe("12:00 AM");
    expect(parts(Date.parse("2024-02-29T00:05:00Z"), "UTC").time).toBe("12:05 AM");
    expect(parts(Date.parse("2024-02-29T12:00:00Z"), "UTC").time).toBe("12:00 PM");
    expect(parts(Date.parse("2024-02-29T12:05:00Z"), "UTC").time).toBe("12:05 PM");
    expect(parts(Date.parse("2024-02-29T13:05:00Z"), "UTC").time).toBe("1:05 PM");
    // Half-hour offset crossing midnight on a leap day
    expect(parts(Date.parse("2024-02-29T18:30:00Z"), "+05:30")).toEqual({
      weekday: "Fri",
      month: "Mar",
      day: 1,
      year: 2024,
      time: "12:00 AM",
    });
    // startOf for fixed offsets
    expect(startOf({ year: 2024, month: 2, day: 29 }, "UTC")).toBe(Date.parse("2024-02-29T00:00:00Z"));
    expect(startOf({ year: 2024, month: 2, day: 29 }, "-05:00")).toBe(Date.parse("2024-02-29T05:00:00Z"));
    expect(startOf({ year: 2024, month: 2, day: 29 }, "+05:30")).toBe(Date.parse("2024-02-28T18:30:00Z"));
  });

  test("fixed offsets and UTC skip Intl.DateTimeFormat completely", () => {
    const RealDTF = Intl.DateTimeFormat;
    let constructed = 0;
    const SpyDTF = function (this: unknown, ...args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
      constructed++;
      return new RealDTF(...args);
    } as unknown as typeof Intl.DateTimeFormat;
    SpyDTF.supportedLocalesOf = RealDTF.supportedLocalesOf;
    Intl.DateTimeFormat = SpyDTF;
    try {
      const ms = Date.parse("2024-02-29T12:05:00Z");
      for (const tz of ["UTC", "-05:00", "+05:30", "+14:00"]) {
        checkTimeZone(tz);
        parts(ms, tz);
        todayFuzzy(new Date(ms), tz);
        dayOf(ms, tz);
        startOf({ year: 2024, month: 2, day: 29 }, tz);
      }
      expect(constructed).toBe(0);
    } finally {
      Intl.DateTimeFormat = RealDTF;
    }
  });
});

describe("bounded Intl.DateTimeFormat cache", () => {
  test("evicts oldest entries at capacity and never caches invalid zones", () => {
    const cache = createFormatterCache((timeZone) => new Intl.DateTimeFormat("en-US", { timeZone }), 3);
    const a = cache.get("America/New_York");
    expect(cache.get("America/New_York")).toBe(a);
    expect(cache.size).toBe(1);

    expect(() => cache.get("Mars/Olympus")).toThrow();
    expect(() => cache.get("+24:00")).toThrow();
    expect(cache.size).toBe(1);

    const b = cache.get("Europe/London");
    const c = cache.get("Asia/Tokyo");
    expect(cache.size).toBe(3);

    // Adding a 4th zone evicts the oldest ("America/New_York") while keeping size bounded at 3.
    cache.get("Australia/Sydney");
    expect(cache.size).toBe(3);
    expect(cache.get("Europe/London")).toBe(b);
    expect(cache.get("Asia/Tokyo")).toBe(c);
    expect(cache.get("America/New_York")).not.toBe(a);
    expect(cache.size).toBe(3);
  });

  test("reuses formatters for IANA zones, evicts past MAX_ZONE_CACHE, and never caches invalid zones", () => {
    const RealDTF = Intl.DateTimeFormat;
    let constructed = 0;
    const SpyDTF = function (this: unknown, ...args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
      constructed++;
      return new RealDTF(...args);
    } as unknown as typeof Intl.DateTimeFormat;
    SpyDTF.supportedLocalesOf = RealDTF.supportedLocalesOf;
    Intl.DateTimeFormat = SpyDTF;
    try {
      const supported = Intl.supportedValuesOf("timeZone").filter((z) => z !== "UTC");
      const batch = supported.slice(0, MAX_ZONE_CACHE + 1);
      const ms = Date.parse("2026-11-17T12:00:00Z");

      // Warm every zone in batch[0..MAX_ZONE_CACHE-1]
      for (let i = 0; i < MAX_ZONE_CACHE; i++) {
        parts(ms, batch[i]!);
      }
      const afterFill = constructed;
      // Calling all MAX_ZONE_CACHE zones again should be 100% cache hits
      for (let i = 0; i < MAX_ZONE_CACHE; i++) {
        parts(ms, batch[i]!);
        checkTimeZone(batch[i]!);
      }
      expect(constructed).toBe(afterFill);

      // Invalid zones throw the exact error and do not evict cached entries
      expect(() => checkTimeZone("Mars/Olympus")).toThrow('Unknown time zone "Mars/Olympus". Use an IANA name like "America/New_York".');
      expect(() => checkTimeZone("+24:00")).toThrow('Unknown time zone "+24:00"');
      expect(() => checkTimeZone("+05:60")).toThrow('Unknown time zone "+05:60"');
      const afterInvalid = constructed;
      parts(ms, batch[0]!);
      expect(constructed).toBe(afterInvalid);

      // Inserting one more valid IANA zone evicts batch[0], so re-querying batch[0] constructs a new formatter
      parts(ms, batch[MAX_ZONE_CACHE]!);
      const afterOverflow = constructed;
      expect(afterOverflow).toBe(afterInvalid + 1);
      parts(ms, batch[0]!);
      expect(constructed).toBe(afterOverflow + 1);
    } finally {
      Intl.DateTimeFormat = RealDTF;
    }
  });
});
