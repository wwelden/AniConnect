import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AniListClient, type RateLimiter } from "../../src/anilist";
import { createServer } from "../../src/server";
import type { FakeAniList } from "./fake-anilist";

/** When the fixture was captured, which most tests take as now: Tuesday 2026-11-17. */
export const NOW = Date.parse("2026-11-17T12:00:00Z");

export interface Connected {
  /** Calls a tool and joins its text. */
  call(name: string, args?: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
  mcp: Client;
}

/**
 * An MCP client connected to AniConnect over a fake AniList. With a `limiter`, waits for the rate
 * limit move the fake's clock instead of taking real time.
 */
export async function connect(fake: FakeAniList, limiter?: RateLimiter): Promise<Connected> {
  let t = NOW;
  fake.clock = () => t;
  const client = new AniListClient("test-token", fake.fetch, undefined, limiter);
  client.sleep = async (ms) => {
    t += ms;
  };
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "0" });
  await Promise.all([createServer(client, { now: () => t }).connect(st), mcp.connect(ct)]);
  return {
    mcp,
    async call(name, args = {}) {
      const r = (await mcp.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
      return { text: r.content.map((c) => c.text).join("\n"), isError: Boolean(r.isError) };
    },
  };
}
