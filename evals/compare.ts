/** Repeatable native tool checks. Each server gets an independent copy of the same synthetic account. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { serveFake } from "./fake-http";
import { personaFake } from "./persona";
import { serverNamed } from "./servers";

const cases = [
  { name: "Dandadan", type: "ANIME", id: 171018, progress: 8 },
  { name: "Frieren", type: "MANGA", id: 118586, progress: 121 },
];
type Call = [string, Record<string, unknown>];
function calls(server: string, { name, type, id, progress }: (typeof cases)[number], entry: number): [Call, Call] {
  const manga = type === "MANGA";
  switch (server) {
    case "aniconnect":
      return [
        ["search_anime", { query: name, type: type.toLowerCase() }],
        ["set_progress", { anime: id, ...(manga ? { chapters: progress } : { episodes: progress }) }],
      ];
    case "ani-mcp":
      return [
        ["anilist_search", { query: name, type }],
        ["anilist_update_progress", { mediaId: id, progress }],
      ];
    case "anilist-mcp":
      return [
        [manga ? "search_manga" : "search_anime", { term: name }],
        [
          "update_list_entry",
          {
            id: entry,
            options: {
              id: entry,
              mediaId: id,
              status: "CURRENT",
              score: 0,
              scoreRaw: 0,
              progress,
              progressVolumes: 0,
              repeat: 0,
              priority: 0,
              private: false,
              notes: "",
              hiddenFromStatusLists: false,
              customLists: [],
              advancedScores: [],
              startedAt: { year: 0, month: 0, day: 0 },
              completedAt: { year: 0, month: 0, day: 0 },
            },
          },
        ],
      ];
    case "grinv":
      return [
        ["search_media", { term: name, type }],
        ["update_list_entry", { listEntryId: entry, progress }],
      ];
    default:
      throw new Error(server);
  }
}
console.log("| Server | Case | Search | Progress | API requests |");
console.log("|---|---|---|---|---|");
for (const name of ["aniconnect", "ani-mcp", "anilist-mcp", "grinv"]) {
  const spec = serverNamed(name);
  const fake = personaFake();
  const http = serveFake(fake);
  const client = new Client({ name: "compare", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: spec.command,
        args: spec.args,
        env: { PATH: process.env.PATH!, ...spec.env(http.url) },
        stderr: "inherit",
      }),
    );
    for (const item of cases) {
      const before = fake.calls.length;
      const entry = fake.entries.get(item.id)!;
      const results: string[] = [];
      for (const [tool, args] of calls(name, item, entry.id)) {
        const writes = fake.writes.length;
        const snapshot = JSON.stringify([...fake.entries.values()]);
        const result = await client.callTool({ name: tool, arguments: args });
        const body = JSON.stringify(result.content);
        const ok =
          !result.isError &&
          (results.length === 0
            ? new RegExp(`\\b${item.id}\\b`).test(body) &&
              fake.writes.length === writes &&
              JSON.stringify([...fake.entries.values()]) === snapshot
            : fake.entries.get(item.id)?.progress === item.progress && fake.writes.length === writes + 1);
        if (!ok) console.error(name, tool, body.slice(0, 320));
        results.push(ok ? "pass" : "fail");
      }
      console.log(
        `| ${spec.args.find((a) => a.includes("@")) ?? name} | ${item.name} | ${results.join(" | ")} | ${fake.calls.length - before} |`,
      );
    }
    if (fake.unmodeled.size) console.error(name, "Unmodeled:", [...fake.unmodeled].join(", "));
  } finally {
    await client.close();
    http.stop();
  }
}
