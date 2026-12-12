# MCP client compatibility

These results distinguish an actual client connection from configuration instructions. Local checks on 2026-12-11 and 2026-12-12 used a test token and a fake AniList for all list operations.

| Client | Transport | Verified | Still to verify |
|---|---|---|---|
| Codex CLI 0.177.1 and 0.177.3 | stdio, Bun source and Node bundle | App server discovered all 13 tools in both. Version 0.177.3 verified manga search, stats, progress and undo from source. With the bundle 0.177.1 searched for Frieren, advanced Dandadan from 7 to 8 and restored 7 with undo | Hosted sign-in and dialogs |
| Claude Code 2.1.346 | Hosted HTTP and stdio | The hosted connector reported “Needs authentication” as expected. A clean local profile confirmed the stdio connection via `claude mcp list`. Earlier model evals used the source server. | Complete hosted sign-in and check the installed package in a trusted workspace |
| Claude.ai | Hosted HTTP | Previously used as a connector, recorded in [R7.2](REQUIREMENTS.md#r7-distribution) | Repeat the checklist on the release candidate and mobile |
| MCP TypeScript SDK | Hosted HTTP and stdio | Automated HTTP OAuth, session isolation, reads and writes. Installed Node package discovery and search, Bun discovery. | Live AniList round trip |
| ChatGPT, Cursor, VS Code | Hosted HTTP | Setup instructions only | Client sign-in, discovery and supported operations |

Run `bun run smoke:clients` for the local Codex and Claude Code checks with temporary profiles and a simulated account. The script sends no model prompts.

## Repeatable client check

Use a test account for writes. Record the client version, transport and failures without including account data or credentials.

1. Connect from a clean client profile. For HTTP, complete OAuth and verify that reconnecting works.
2. List tools and check for all 13, subject to client restrictions. Ask for the current watch list.
3. For clients with writes, record a test entry's initial progress. Advance it one episode, then undo and verify the original progress.
4. Ask to remove a test entry. Decline the dialog or stop after the preview. Verify the entry remains. Confirm that the client asks for clarification for a genuinely ambiguous title.
5. Start a fresh session and repeat the read. Record unsupported operations separately from failures.

Run `bun test test/http.test.ts test/elicitation.test.ts` for the automated protocol tests and `bun run smoke:package` for the installed package. These do not exercise third-party client interfaces.
