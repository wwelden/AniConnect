# AniList MCP native tool comparison

Measured 2026-12-12 with the AniConnect 0.3.0 development checkout, Bun 1.4.5 and Node 22.22.1. Run from the repository root with Node, npm and Bun on PATH.

```sh
bun install --frozen-lockfile
bun run benchmark
```

The harness launches each server over stdio. It uses npx to run the three pinned npm packages and a separate simulated AniList account for each server. No AniList credentials or model credits are required. The simulator validates queries against the repository's AniList schema snapshot. It lacks some metadata, including cover images and trailers. The runner reports missing fields and failed tool responses on stderr.

## Results

Each server searches for the anime Dandadan and advances it from episode 7 to 8. It then searches for the Frieren manga and advances it from chapter 120 to 121. The second case reuses the connection.

| Server | Case | Search | Progress | API requests |
|---|---|---|---|---|
| aniconnect | Dandadan | pass | pass | 4 |
| aniconnect | Frieren | pass | pass | 3 |
| ani-mcp@0.15.7 | Dandadan | pass | pass | 6 |
| ani-mcp@0.15.7 | Frieren | pass | pass | 3 |
| anilist-mcp@1.4.0 | Dandadan | pass | fail | 1 |
| anilist-mcp@1.4.0 | Frieren | pass | fail | 1 |
| anilist-mcp-server@0.12.0 | Dandadan | pass | pass | 2 |
| anilist-mcp-server@0.12.0 | Frieren | pass | pass | 2 |

A search passes when it returns the expected numeric AniList ID with no writes or changes to the list. A progress call passes when the server reports no MCP error, the simulator records one write and the target reaches the requested progress. The runner provides the known media or entry ID for each update. Request counts include both operations and can reflect caching and different validation steps.

The yuna0x0 server's update schema required a complete options object including nested dates. With those fields supplied, version 1.4.0 returned `Error: Provided object has a nested value!` before either mutation reached the simulator. This finding applies to that adapter and version. The smaller request count includes only its successful search.

## Scope

These checks measure four specific tool operations per server. They cannot establish conversational accuracy, production latency, recommendation quality or overall product rankings. Cotlet's local client forwards calls to its hosted service, so the isolated run excludes it. For model-driven scenarios, see [the separate evaluation instructions](../README.md#evals). Those runs consume Claude usage or API credits.

The [runner](../evals/compare.ts) records the exact arguments. [Server definitions](../evals/servers.ts) pin versions. The [persona](../test/fixtures/persona.ts) defines starting progress and scores.
