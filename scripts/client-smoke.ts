/** Local client checks with disposable config and a simulated account. No model calls or real tokens. */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { personaFake } from "../evals/persona";
import { serveFake } from "../evals/fake-http";

const home = await mkdtemp(join(tmpdir(), "aniconnect-clients-"));
const fake = personaFake();
const http = serveFake(fake);
const env = { PATH: process.env.PATH!, HOME: home, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home, DISABLE_TELEMETRY: "1" };
const server = {
  command: "bun",
  args: [join(import.meta.dir, "../evals/fake-server.ts")],
  env: { ANILIST_URL: http.url },
};
async function codex() {
  await writeFile(
    join(home, "config.toml"),
    `[mcp_servers.aniconnect]
command = "bun"
args = ${JSON.stringify(server.args)}
[mcp_servers.aniconnect.env]
ANILIST_URL = "${http.url}"
`,
  );
  const child = spawn("codex", ["app-server"], { cwd: home, env, stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let seq = 0;
  async function rpc(method: string, params: object) {
    const id = ++seq;
    child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    for (;;) {
      const line = await lines.next();
      if (line.done) throw new Error("Codex disconnected during " + method);
      const obj = JSON.parse(line.value);
      if (obj.id !== id) continue;
      if (obj.error) throw new Error(JSON.stringify(obj.error));
      return obj.result;
    }
  }
  const timer = setTimeout(() => child.kill(), 45000);
  try {
    await rpc("initialize", {
      clientInfo: { name: "aniconnect_checks", version: "1" },
      capabilities: { experimentalApi: true },
    });
    child.stdin.write('{"method":"initialized"}\n');
    const start = await rpc("thread/start", { ephemeral: true, cwd: home });
    const threadId = start.thread.id;
    const status = await rpc("mcpServerStatus/list", { threadId, serverName: "aniconnect" });
    const tools = Object.keys(status.data[0]?.tools ?? {});
    if (tools.length !== 13) throw new Error("Codex discovery: " + JSON.stringify(status).slice(0, 300));
    const call = async (tool: string, args: object, contains: string) => {
      const r = await rpc("mcpServer/tool/call", { threadId, server: "aniconnect", tool, arguments: args });
      if (r.isError || !JSON.stringify(r.content).includes(contains))
        throw new Error(JSON.stringify(r.content).slice(0, 300));
      console.log("Codex passed", tool);
    };
    await call("search_anime", { type: "manga", query: "Frieren" }, "118586");
    await call("search_my_list", { report: "stats" }, "Mean score");
    await call("set_progress", { anime: 171018, episodes: 8 }, "7 -> 8");
    if (fake.entries.get(171018)?.progress !== 8) throw new Error("Wrong progress");
    await call("undo", {}, "Undid");
    if (fake.entries.get(171018)?.progress !== 7) throw new Error("Undo did not restore progress");
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}
async function claude() {
  const run = async (...args: string[]) => {
    const child = Bun.spawn(["claude", "mcp", ...args], { env, cwd: home, stderr: "inherit", timeout: 30000 });
    const out = await new Response(child.stdout).text();
    if (await child.exited) throw new Error(out);
    return out;
  };
  await run("add-json", "--scope", "user", "aniconnect", JSON.stringify({ type: "stdio", ...server }));
  const result = await run("list");
  if (!/aniconnect:.*\bConnected\b/i.test(result)) throw new Error(result);
  console.log("Claude Code connected to AniConnect");
}
try {
  const checks = await Promise.allSettled([codex(), claude()]);
  for (const check of checks)
    if (check.status === "rejected") {
      console.error(check.reason);
      process.exitCode = 1;
    }
} finally {
  http.stop();
  await rm(home, { recursive: true, force: true });
}
