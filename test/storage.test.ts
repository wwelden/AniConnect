import { test, expect } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { personaFake } from "../evals/persona";
import { AniListClient } from "../src/anilist";
import { createServer, UserState } from "../src/server";
import { journalStorage } from "../src/storage";
import { Journal } from "../src/undo";

test("encrypted undo survives restart, isolates users and rejects damaged data", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ani-undo-"));
  try {
    const store = journalStorage({ ANICONNECT_UNDO_DIR: dir, ANICONNECT_UNDO_KEY: "x".repeat(32) })!;
    const fake = personaFake();
    const run = async (name: string, args: Record<string, unknown> = {}) => {
      const user = new UserState(new Journal(store("user:1")));
      const server = createServer(new AniListClient("token", fake.fetch), { user });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "test", version: "0" });
      await Promise.all([server.connect(st), client.connect(ct)]);
      try {
        return await client.callTool({ name, arguments: args });
      } finally {
        await client.close();
      }
    };
    expect((await run("set_progress", { anime: 171018, episodes: 8 })).isError).toBeFalsy();
    expect(fake.entries.get(171018)?.progress).toBe(8);
    const path = join(dir, (await readdir(dir))[0]!);
    const data = await readFile(path);
    expect(data.toString()).not.toContain("Dandadan");
    expect(await store("user:2").load()).toEqual([]);
    await writeFile(path, data.subarray(0, 40));
    expect((await run("undo")).isError).toBe(true);
    expect(fake.entries.get(171018)?.progress).toBe(8);
    await writeFile(path, data);
    expect((await run("undo")).isError).toBeFalsy();
    expect(fake.entries.get(171018)?.progress).toBe(7);
    expect(await readdir(dir)).toEqual([]);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("persistence requires explicit configuration", () => {
  expect(journalStorage({})).toBeUndefined();
  expect(() => journalStorage({ ANICONNECT_UNDO_DIR: "data" })).toThrow("ANICONNECT_UNDO_KEY");
});

test("hosted duplicate reads share a request only while it is in flight", async () => {
  const fake = personaFake();
  const client = new AniListClient("token", fake.fetch);
  client.owner = "user:1";
  await Promise.all([client.getMedia(171018), client.getMedia(171018)]);
  expect(fake.calls).toHaveLength(1);
  await client.getMedia(171018);
  expect(fake.calls).toHaveLength(2);
});

test("a concurrent save retains the pending undo until its result is known", async () => {
  const checkpoints: string[][] = [];
  const journal = new Journal({
    async load() { return []; },
    async save(groups) { checkpoints.push(groups.map(g => g.tool)); },
  });
  await journal.ready();
  const favorite = { mediaId: 1, type: "ANIME" as const, title: { romaji: "A", native: null, english: null },
    favorite: { before: false, after: true } };
  journal.record("first", [favorite]);
  await journal.flush();
  const selected = journal.latest(1);
  journal.record("second", [{ ...favorite, mediaId: 2 }]);
  await journal.flush();
  journal.finishUndo(selected, []);
  await journal.flush();
  expect(checkpoints).toEqual([["first"], ["first", "second"], ["second"]]);
});
