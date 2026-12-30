/**
 * The hosted server (R7.2) over real HTTP: the MCP SDK's own OAuth client discovers it,
 * registers, signs in through a stand-in for AniList's sign-in page, and calls tools.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { configFromEnv, createHttpApp, IDLE_MS, MAX_BODY_BYTES, MAX_SESSIONS, SERVE_OPTIONS, shutdown } from "../src/http";
import { LIST_TTL_MS, RateLimiter } from "../src/anilist";
import pkg from "../package.json";
import { ANILIST_AUTHORIZE, ANILIST_TOKEN, SIGNIN_EXCHANGES_PER_MINUTE } from "../src/oauth";
import * as tokenModule from "../src/token";
import { MASTER_SEALED } from "./fixtures/master-sealed";
import { PERSONA } from "./fixtures/persona";
import { FakeAniList, findMedia } from "./support/fake-anilist";

const START = Date.UTC(2026, 10, 17, 12);
const YEAR_S = 365 * 24 * 3600;
const REDIRECT = "http://localhost:9999/callback";
const DANDADAN = findMedia("Dandadan").id;

/** An AniList-style token: a JWT whose `exp` says when it expires. */
function anilistToken(user: string, expSeconds = START / 1000 + YEAR_S): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${part({ alg: "RS256" })}.${part({ sub: user, exp: expSeconds })}.sig`;
}

let fake: FakeAniList;
let clock: number;
let server: ReturnType<typeof Bun.serve>;
let app: Awaited<ReturnType<typeof createHttpApp>>;
let base: string;
/** AniList's side of sign-in: which code gives which token, and the exchanges it saw. */
let anilistCodes: Map<string, string>;
let exchanges: Record<string, string>[];
/** AniList tokens AniList no longer accepts (the user revoked the app), and how AniList says so. */
let revoked: Map<string, "errors" | "bare">;
/** Delays AniList's answer to writes, so two of them overlap. */
let slowWrites: boolean;
/** Called when a delayed write reaches AniList. */
let onSlowWrite: (() => void) | undefined;
/** Builds the app with the test settings, plus `extra`; tests call it again to restart the server. */
let restart: (extra?: Partial<Parameters<typeof createHttpApp>[0]>, http?: Parameters<typeof createHttpApp>[1]) => Promise<void>;

beforeEach(async () => {
  clock = START;
  fake = new FakeAniList("POINT_10_DECIMAL").seed(PERSONA);
  fake.clock = () => clock;
  anilistCodes = new Map([
    ["code-alice", anilistToken("alice")],
    ["code-bob", anilistToken("bob")],
  ]);
  exchanges = [];
  revoked = new Map();
  slowWrites = false;
  onSlowWrite = undefined;
  const fetchFn = async (url: string, init: RequestInit) => {
    if (url === ANILIST_TOKEN) {
      const body = JSON.parse(init.body as string) as Record<string, string>;
      exchanges.push(body);
      const token = anilistCodes.get(body.code!);
      if (!token) return Response.json({ error: "invalid_request", message: "The authorization code is invalid." }, { status: 400 });
      return Response.json({ token_type: "Bearer", expires_in: YEAR_S, access_token: token, refresh_token: "unused" });
    }
    const refusal = revoked.get(new Headers(init.headers).get("Authorization")!.slice(7));
    if (refusal === "errors") return Response.json({ errors: [{ message: "Invalid token", status: 401 }], data: null }, { status: 401 });
    if (refusal === "bare") return new Response("Unauthorized", { status: 401 });
    if (slowWrites && /^\s*mutation/.test(JSON.parse(init.body as string).query)) {
      onSlowWrite?.();
      await Bun.sleep(50);
    }
    return fake.fetch(url, init);
  };
  // Bind first so PUBLIC_URL can name the real port.
  let handler: (req: Request, ip?: string) => Promise<Response> = async () => new Response(null, { status: 503 });
  server = Bun.serve({ ...SERVE_OPTIONS, port: 0, fetch: (req, srv) => handler(req, srv.requestIP(req)?.address) });
  base = `http://localhost:${server.port}`;
  restart = async (extra = {}, http = {}) => {
    app = await createHttpApp(
      {
        publicUrl: base,
        anilistClientId: "4242",
        anilistClientSecret: "anilist-secret",
        authSecret: "test-secret-that-is-at-least-32-characters",
        ...extra,
      },
      { fetch: fetchFn, now: () => clock, ...http },
    );
    handler = app.fetch;
  };
  await restart();
});

afterEach(() => {
  server.stop(true);
});

/** What the MCP client app keeps between runs, in memory. */
class MemoryProvider implements OAuthClientProvider {
  info?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
  verifier = "";
  authorizationUrl?: URL;
  get redirectUrl() {
    return REDIRECT;
  }
  get clientMetadata() {
    return { client_name: "Test client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" };
  }
  state() {
    return "client-state-1";
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(info: OAuthClientInformationMixed) {
    this.info = info;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(tokens: OAuthTokens) {
    this.saved = tokens;
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }
  codeVerifier() {
    return this.verifier;
  }
}

/** The consent page for an /authorize URL: its sealed sign-in and the cookie that goes with it. */
async function consent(authorizationUrl: URL | string) {
  const res = await fetch(authorizationUrl, { redirect: "manual" });
  expect(res.status).toBe(200);
  const html = await res.text();
  const pending = /name="pending" value="([^"]+)"/.exec(html)![1]!;
  const cookie = res.headers.get("Set-Cookie")!.split(";")[0]!;
  return { html, pending, cookie, res };
}

function answer(pending: string, action: string, cookie?: string) {
  return fetch(`${base}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...(cookie ? { Cookie: cookie } : {}) },
    body: new URLSearchParams({ pending, action }),
  });
}

/**
 * The consent form's answer, followed as a browser does: a 303 to AniConnect's hand-off page,
 * which sends the browser on with a refresh. Returns where the page sends it.
 */
async function handedOffTo(res: Response): Promise<URL> {
  expect(res.status).toBe(303);
  expect(res.headers.get("Location")!).toStartWith("/oauth/continue?");
  const page = await openHandOff(res);
  expect(page.status).toBe(200);
  const html = await page.text();
  const to = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(html)![1]!.replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)));
  // The link for a browser that doesn't follow the refresh goes to the same place.
  expect(html).toContain(`<a href="${/content="0;url=([^"]+)"/.exec(html)![1]!}">Continue</a>`);
  return new URL(to);
}

/** Opens the hand-off page the consent form's answer points at, with the cookies that answer set for it. */
function openHandOff(res: Response): Promise<Response> {
  const cookie = res.headers
    .getSetCookie()
    .filter((c) => /;\s*Path=\/oauth\/continue(;|$)/i.test(c))
    .map((c) => c.split(";")[0]!)
    .join("; ");
  return fetch(new URL(res.headers.get("Location")!, base), { redirect: "manual", headers: cookie ? { Cookie: cookie } : {} });
}

/** The browser approves AniConnect and is sent on to AniList: the state AniList carries, and the browser's cookie. */
async function toAniList(authorizationUrl: URL | string) {
  const { pending, cookie } = await consent(authorizationUrl);
  const res = await answer(pending, "approve", cookie);
  const at = await handedOffTo(res);
  return { state: at.searchParams.get("state")!, cookie: res.headers.get("Set-Cookie")!.split(";")[0]!, pending };
}

/** AniList sending the browser back to AniConnect. */
function fromAniList(state: string, params: Record<string, string>, cookie?: string) {
  return fetch(`${base}/oauth/callback?${new URLSearchParams({ state, ...params })}`, {
    redirect: "manual",
    headers: cookie ? { Cookie: cookie } : {},
  });
}

/** The browser: approves AniConnect, goes on to AniList, "approves" with `anilistCode`, and comes back. */
async function approve(authorizationUrl: URL | string, anilistCode: string | null): Promise<URL> {
  const { pending, cookie } = await consent(authorizationUrl);
  const toAniList = await answer(pending, "approve", cookie);
  const signInCookie = toAniList.headers.get("Set-Cookie")!.split(";")[0]!;
  const atAniList = await handedOffTo(toAniList);
  expect(`${atAniList.origin}${atAniList.pathname}`).toBe(ANILIST_AUTHORIZE);
  expect(atAniList.searchParams.get("client_id")).toBe("4242");
  expect(atAniList.searchParams.get("redirect_uri")).toBe(`${base}/oauth/callback`);
  expect(atAniList.searchParams.get("response_type")).toBe("code");
  const back = new URL(`${base}/oauth/callback`);
  back.searchParams.set("state", atAniList.searchParams.get("state")!);
  if (anilistCode) back.searchParams.set("code", anilistCode);
  else back.searchParams.set("error", "access_denied");
  const toClient = await fetch(back, { redirect: "manual", headers: { Cookie: signInCookie } });
  expect(toClient.status).toBe(302);
  return new URL(toClient.headers.get("Location")!);
}

/** Signs in the way an MCP client app does, then returns a connected client. */
async function connectSignedIn(anilistCode = "code-alice") {
  const provider = new MemoryProvider();
  const first = new Client({ name: "test", version: "0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider });
  await expect(first.connect(transport)).rejects.toBeInstanceOf(UnauthorizedError);
  const back = await approve(provider.authorizationUrl!, anilistCode);
  expect(back.searchParams.get("state")).toBe("client-state-1");
  await transport.finishAuth(back.searchParams.get("code")!);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider }));
  return { client, provider };
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  return { text: result.content.map((c) => c.text).join("\n"), isError: Boolean(result.isError) };
}

/** Registration plus sign-in by hand, for the cases the SDK client won't produce. */
async function register(metadata: Record<string, unknown> = {}) {
  const res = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", ...metadata }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}

async function challengeFor(verifier: string) {
  return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
}

async function codeFor(clientId: string, verifier = "verifier-0123456789-0123456789-0123456789", anilistCode = "code-alice") {
  const url = new URL(`${base}/authorize`);
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: await challengeFor(verifier),
    code_challenge_method: "S256",
  }).toString();
  return (await approve(url, anilistCode)).searchParams.get("code")!;
}

function swap(params: Record<string, string>, headers: Record<string, string> = {}) {
  return fetch(`${base}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams({ grant_type: "authorization_code", redirect_uri: REDIRECT, ...params }),
  });
}

describe("sign-in", () => {
  test("an MCP client signs in with AniList and uses the tools on the user's list", async () => {
    const { client, provider } = await connectSignedIn();
    // AniConnect swapped AniList's code with its own client credentials and callback.
    expect(exchanges).toEqual([
      {
        grant_type: "authorization_code",
        client_id: "4242",
        client_secret: "anilist-secret",
        redirect_uri: `${base}/oauth/callback`,
        code: "code-alice",
      },
    ]);
    // The client holds AniConnect's token, not the AniList one inside it.
    expect(provider.saved!.access_token).not.toContain(anilistToken("alice"));
    expect(provider.saved!.expires_in).toBe(YEAR_S);

    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toContain("update_shows");
    const watching = await call(client, "search_my_list", { status: "CURRENT" });
    expect(watching.isError).toBe(false);
    expect(watching.text).toContain("DAN DA DAN");
    // AniList saw the user's own token.
    const write = await call(client, "set_progress", { anime: DANDADAN, episodes: 9 });
    expect(write.isError).toBe(false);
    expect(fake.entries.get(DANDADAN)?.progress).toBe(9);
    await client.close();
  });

  test("logs nothing while users sign in and use their lists (README, Privacy)", async () => {
    const logged: unknown[][] = [];
    const spies = (["log", "info", "warn", "error", "debug", "trace"] as const).map((level) =>
      spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args)),
    );
    try {
      const { client } = await connectSignedIn();
      expect((await call(client, "search_my_list", { status: "CURRENT" })).isError).toBe(false);
      expect((await call(client, "set_progress", { anime: DANDADAN, episodes: 9 })).isError).toBe(false);
      expect((await call(client, "update_shows", { updates: [{ anime: DANDADAN, notes: "a private note" }] })).isError).toBe(false);
      expect((await call(client, "undo")).isError).toBe(false);
      // A sign-in AniList refuses, and a token AniList stops accepting.
      expect(await codeFor((await register()).body.client_id!, undefined, "code-nobody")).toBeNull();
      revoked.set(anilistToken("alice"), "errors");
      clock += 2 * 60_000; // past the list cache, so the read reaches AniList
      expect((await call(client, "search_my_list", {})).isError).toBe(true);
      await client.close().catch(() => {});
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(logged).toEqual([]);
  });

  test("advertises how to sign in, and turns away requests without a valid token", async () => {
    const resource = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(resource).toMatchObject({ resource: `${base}/mcp`, authorization_servers: [base] });
    const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    expect(meta).toMatchObject({
      issuer: base,
      registration_endpoint: `${base}/register`,
      code_challenge_methods_supported: ["S256"],
    });

    const anonymous = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("WWW-Authenticate")).toBe(
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
    );
    // An AniList token isn't accepted directly: only tokens AniConnect issued.
    const passthrough = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${anilistToken("alice")}` },
      body: "{}",
    });
    expect(passthrough.status).toBe(401);
    expect(passthrough.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  test("a cancelled AniList sign-in goes back to the client as access_denied", async () => {
    const { body } = await register();
    const url = new URL(`${base}/authorize`);
    url.search = new URLSearchParams({
      client_id: body.client_id!,
      redirect_uri: REDIRECT,
      response_type: "code",
      code_challenge: await challengeFor("v"),
      code_challenge_method: "S256",
      state: "s1",
    }).toString();
    const back = await approve(url, null);
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("s1");
    expect(back.searchParams.get("code")).toBeNull();
  });

  test("a failed AniList code exchange goes back to the client as server_error", async () => {
    const { body } = await register();
    const url = new URL(`${base}/authorize`);
    url.search = new URLSearchParams({
      client_id: body.client_id!,
      response_type: "code",
      code_challenge: await challengeFor("v"),
      code_challenge_method: "S256",
    }).toString();
    const result = await approve(url, "code-nobody");
    expect(result.searchParams.get("error")).toBe("server_error");
    expect(result.searchParams.get("error_description")).toContain("The authorization code is invalid.");
  });
});

describe("authorization checks", () => {
  test("only safe redirect URIs can be registered", async () => {
    expect((await register({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] })).status).toBe(201);
    expect((await register({ redirect_uris: ["http://127.0.0.1:33418/callback"] })).status).toBe(201);
    expect((await register({ redirect_uris: ["cursor://anysphere.cursor-mcp/oauth/callback"] })).status).toBe(201);
    for (const uri of ["http://evil.example/callback", "javascript:alert(1)", "https://x.example/cb#frag", "not a url"]) {
      const { status, body } = await register({ redirect_uris: [uri] });
      expect(status).toBe(400);
      expect(body.error).toBe("invalid_redirect_uri");
    }
    expect((await register({ redirect_uris: [] })).status).toBe(400);
  });

  test("bodies over 1 MB are refused before they are read", async () => {
    const pad = "x".repeat(1024 * 1024);
    const post = (path: string, body: string | ReadableStream, type = "application/json") =>
      fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": type }, body });
    expect((await post("/register", JSON.stringify({ redirect_uris: [REDIRECT], pad }))).status).toBe(413);
    expect((await post("/token", `grant_type=refresh_token&pad=${pad}`, "application/x-www-form-urlencoded")).status).toBe(413);
    expect((await post("/mcp", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", pad }))).status).toBe(413);
    // Sent chunked, with no Content-Length for Bun to check up front.
    const chunked = (text: string) =>
      new ReadableStream({
        start(c) {
          for (let i = 0; i < text.length; i += 64 * 1024) c.enqueue(new TextEncoder().encode(text.slice(i, i + 64 * 1024)));
          c.close();
        },
      });
    // Just under the limit is still served, chunked or not, including on a connection that
    // just carried an oversized chunked body (answering that one mid-upload broke the next request).
    const fits = JSON.stringify({ redirect_uris: [REDIRECT], pad: pad.slice(0, -1000) });
    for (let i = 0; i < 5; i++) {
      expect((await post("/register", chunked(JSON.stringify({ redirect_uris: [REDIRECT], pad })))).status).toBe(413);
      expect((await post("/register", fits)).status).toBe(201);
    }
    expect((await post("/register", chunked(fits))).status).toBe(201);
  });

  test("serves /favicon.svg from memory with a 1-day public Cache-Control header", async () => {
    const expected = await Bun.file(new URL("../assets/icon.svg", import.meta.url)).text();
    // Warm the in-memory cache in case this test runs in isolation.
    const first = await fetch(`${base}/favicon.svg`);
    expect(first.status).toBe(200);
    expect(first.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(first.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(await first.text()).toBe(expected);

    const fileSpy = spyOn(Bun, "file");
    try {
      const [second, third] = await Promise.all([fetch(`${base}/favicon.svg`), fetch(`${base}/favicon.svg`)]);
      for (const res of [second, third]) {
        expect(res.status).toBe(200);
        expect(res.headers.get("Content-Type")).toBe("image/svg+xml");
        expect(res.headers.get("Cache-Control")).toBe("public, max-age=86400");
        expect(await res.text()).toBe(expected);
      }
      expect(fileSpy).not.toHaveBeenCalled();
    } finally {
      fileSpy.mockRestore();
    }
  });

  test("serves pre-serialized OAuth discovery metadata with identical payloads and headers", async () => {
    const expectedResource = {
      resource: `${base}/mcp`,
      authorization_servers: [base],
      bearer_methods_supported: ["header"],
      resource_name: "AniConnect",
    };
    const expectedServer = {
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    };

    const stringifySpy = spyOn(JSON, "stringify");
    try {
      for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
        const res = await fetch(`${base}${path}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("Content-Type")).toBe("application/json");
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        expect(await res.json()).toEqual(expectedResource);
      }
      const meta = await fetch(`${base}/.well-known/oauth-authorization-server`);
      expect(meta.status).toBe(200);
      expect(meta.headers.get("Content-Type")).toBe("application/json");
      expect(meta.headers.get("Cache-Control")).toBe("no-store");
      expect(await meta.json()).toEqual(expectedServer);
      expect(stringifySpy).not.toHaveBeenCalled();
    } finally {
      stringifySpy.mockRestore();
    }
  });

  test("capBody avoids Buffer.concat for single-chunk bodies and drains oversized Content-Length without buffering", async () => {
    // Single-chunk body using a subarray view with a non-zero byteOffset.
    const payload = new TextEncoder().encode(JSON.stringify({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }));
    const padded = new Uint8Array(payload.byteLength + 16);
    padded.set(payload, 8);
    const slice = padded.subarray(8, 8 + payload.byteLength);
    const singleChunkStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(slice);
        controller.close();
      },
    });
    const concatSpy = spyOn(Buffer, "concat");
    try {
      const singleRes = await app.fetch(
        new Request(`${base}/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Content-Length": String(slice.byteLength) },
          body: singleChunkStream,
        }),
      );
      expect(singleRes.status).toBe(201);
      expect(((await singleRes.json()) as { redirect_uris: string[] }).redirect_uris).toEqual([REDIRECT]);
      expect(concatSpy).not.toHaveBeenCalled();

      // Oversized numeric Content-Length: drains every chunk to EOF without buffering or cancelling, then returns 413.
      let chunksPulled = 0;
      let cancelled = false;
      const totalChunks = 4;
      const oversizedStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunksPulled < totalChunks) {
            chunksPulled++;
            controller.enqueue(new Uint8Array(1024));
          } else {
            controller.close();
          }
        },
        cancel() {
          cancelled = true;
        },
      });
      const oversizedRes = await app.fetch(
        new Request(`${base}/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Content-Length": String(MAX_BODY_BYTES + 1) },
          body: oversizedStream,
        }),
      );
      expect(oversizedRes.status).toBe(413);
      expect(chunksPulled).toBe(totalChunks);
      expect(cancelled).toBe(false);
      expect(concatSpy).not.toHaveBeenCalled();

      // Exact MAX_BODY_BYTES Content-Length is not rejected early when the actual body fits.
      const exactRes = await app.fetch(
        new Request(`${base}/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Content-Length": String(MAX_BODY_BYTES) },
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(payload);
              controller.close();
            },
          }),
        }),
      );
      expect(exactRes.status).toBe(201);
    } finally {
      concatSpy.mockRestore();
    }
  });

  test("decodes the JWT user ID at most once per /mcp request while preserving auth, revocation, and anilistToken()", async () => {
    const { body } = await register();
    const verifier = "verifier-0123456789-0123456789-0123456789";
    const code = await codeFor(body.client_id!, verifier, "code-alice");
    const accessToken = ((await (await swap({ client_id: body.client_id!, code, code_verifier: verifier })).json()) as { access_token: string }).access_token;

    // Backwards compatibility of oauth.anilistToken()
    expect(await app.oauth.anilistToken(accessToken)).toBe(anilistToken("alice"));
    expect(await app.oauth.anilistToken("not-a-valid-token")).toBeNull();
    expect(await app.oauth.anilistToken(null)).toBeNull();

    const initBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
    });
    const tokenUserSpy = spyOn(tokenModule, "tokenUser");
    try {
      // Valid /mcp request decodes tokenUser exactly once.
      const ok = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: initBody,
      });
      expect(ok.status).toBe(200);
      await ok.text();
      expect(tokenUserSpy).toHaveBeenCalledTimes(1);

      // Missing and invalid bearer tokens do not decode any JWT.
      tokenUserSpy.mockClear();
      expect((await fetch(`${base}/mcp`, { method: "POST", body: "{}" })).status).toBe(401);
      expect(
        (await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: "Bearer invalid-token" }, body: "{}" })).status,
      ).toBe(401);
      expect(tokenUserSpy).toHaveBeenCalledTimes(0);

      // Revoked user: refused with 401 and decodes tokenUser once; anilistToken() returns null.
      await restart({ revokedUsers: ["alice"] });
      tokenUserSpy.mockClear();
      const refused = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body: "{}",
      });
      expect(refused.status).toBe(401);
      expect(refused.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
      expect(tokenUserSpy).toHaveBeenCalledTimes(1);
      expect(await app.oauth.anilistToken(accessToken)).toBeNull();
    } finally {
      tokenUserSpy.mockRestore();
    }

    // Non-JWT opaque AniList tokens still work and get independent accounts.
    await restart();
    anilistCodes.set("code-opaque-1", "opaque-token-1");
    anilistCodes.set("code-opaque-2", "opaque-token-2");
    const opaque1 = await connectSignedIn("code-opaque-1");
    const opaque2 = await connectSignedIn("code-opaque-2");
    expect(app.stats()).toEqual({ sessions: 2, accounts: 2, rejected: 0 });
    await opaque1.client.close();
    await opaque2.client.close();
  });

  test("forwards decoded JWT sub from /mcp to AniListClient without re-decoding", async () => {
    const { body } = await register();
    const verifier = "verifier-0123456789-0123456789-0123456789";
    const initBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
    });

    // Opaque token: oauth.anilistAuth decodes once (null) and AniListClient skips tokenUser.
    anilistCodes.set("code-opaque", "opaque-anilist-token");
    const opaqueCode = await codeFor(body.client_id!, verifier, "code-opaque");
    const opaqueAccess = ((await (await swap({ client_id: body.client_id!, code: opaqueCode, code_verifier: verifier })).json()) as { access_token: string })
      .access_token;

    const tokenUserSpy = spyOn(tokenModule, "tokenUser");
    try {
      const initRes = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${opaqueAccess}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: initBody,
      });
      expect(initRes.status).toBe(200);
      await initRes.text();
      expect(tokenUserSpy).toHaveBeenCalledTimes(1);
    } finally {
      tokenUserSpy.mockRestore();
    }

    // Track AniList RTT waves on cold-start search_my_list through /mcp.
    let waves = 0;
    let inFlight = 0;
    const origFetch = fake.fetch;
    fake.fetch = async (url: string, init: RequestInit) => {
      if (inFlight === 0) waves++;
      inFlight++;
      await Bun.sleep(10);
      try {
        return await origFetch(url, init);
      } finally {
        inFlight--;
      }
    };

    try {
      // Numeric JWT sub populates AniListClient.viewerId() directly (1 RTT wave for Viewer + MediaListCollection).
      await restart();
      anilistCodes.set("code-numeric", anilistToken("1"));
      const numeric = await connectSignedIn("code-numeric");
      try {
        fake.calls.length = 0;
        waves = 0;
        const r = await call(numeric.client, "search_my_list", {});
        expect(r.isError).toBe(false);
        expect(fake.calls).toHaveLength(2);
        expect(waves).toBe(1);
      } finally {
        await numeric.client.close();
      }

      // Opaque token passes null into AniListClient and falls back to getViewer() (2 RTT waves).
      await restart();
      const opaque = await connectSignedIn("code-opaque");
      try {
        fake.calls.length = 0;
        waves = 0;
        const r = await call(opaque.client, "search_my_list", {});
        expect(r.isError).toBe(false);
        expect(fake.calls).toHaveLength(2);
        expect(waves).toBe(2);
      } finally {
        await opaque.client.close();
      }
    } finally {
      fake.fetch = origFetch;
    }
  });

  test("an unregistered redirect URI gets an error page, never a redirect", async () => {
    const { body } = await register();
    const url = new URL(`${base}/authorize`);
    url.search = new URLSearchParams({
      client_id: body.client_id!,
      redirect_uri: "https://evil.example/steal",
      response_type: "code",
      code_challenge: "x",
      code_challenge_method: "S256",
    }).toString();
    const res = await fetch(url, { redirect: "manual" });
    expect(res.status).toBe(400);
    expect(res.headers.get("Location")).toBeNull();

    const forged = await fetch(`${base}/authorize?client_id=made-up&response_type=code`, { redirect: "manual" });
    expect(forged.status).toBe(400);
  });

  test("AniList's return works once, only in the browser that approved, and only after approval", async () => {
    const { body } = await register({ redirect_uris: ["https://evil.example/cb"] });
    const url = `${base}/authorize?${new URLSearchParams({
      client_id: body.client_id!,
      response_type: "code",
      code_challenge: "x",
      code_challenge_method: "S256",
    })}`;
    const { state, cookie, pending } = await toAniList(url);
    expect(cookie).toMatch(/^aniconnect_signin_/);
    // Someone takes the consent page's state, or an approved one, and sends another person to AniList with it.
    expect((await fromAniList(pending, { code: "code-alice" })).status).toBe(400);
    expect((await fromAniList(state, { code: "code-alice" })).status).toBe(403);
    expect((await fromAniList(state, { code: "code-alice" }, "aniconnect_signin_other=1")).status).toBe(403);
    expect(exchanges).toEqual([]);
    // The browser that approved comes back once.
    const ok = await fromAniList(state, { code: "code-alice" }, cookie);
    expect(new URL(ok.headers.get("Location")!).origin).toBe("https://evil.example");
    expect(ok.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect((await fromAniList(state, { code: "code-alice" }, cookie)).status).toBe(400);
    expect(exchanges.length).toBe(1);
  });

  test("a bad request gets an error page, never a redirect to the registered URI", async () => {
    const { body } = await register();
    const good = {
      client_id: body.client_id!,
      redirect_uri: REDIRECT,
      response_type: "code",
      code_challenge: "x",
      code_challenge_method: "S256",
      state: "s",
    };
    for (const bad of <Record<string, string>[]>[
      { code_challenge: "" }, // PKCE is required
      { code_challenge_method: "plain" },
      { response_type: "token" },
      { resource: "https://elsewhere.example/mcp" },
      { state: "s".repeat(1025) },
    ]) {
      const res = await fetch(`${base}/authorize?${new URLSearchParams({ ...good, ...bad })}`, { redirect: "manual" });
      expect(res.status).toBe(400);
      expect(res.headers.get("Location")).toBeNull();
    }
  });

  test("the user approves the app on AniConnect's own page before AniList", async () => {
    const { body } = await register({ client_name: "<b>Evil</b> app", redirect_uris: ["https://evil.example/cb"] });
    const url = `${base}/authorize?${new URLSearchParams({
      client_id: body.client_id!,
      response_type: "code",
      code_challenge: "x",
      code_challenge_method: "S256",
      state: "s",
    })}`;
    const { html, pending, cookie, res } = await consent(url);
    expect(html).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg">');
    // The page's look loads nothing from another site, which its CSP would block: no web fonts, images or scripts.
    expect(html).toContain('<img src="/favicon.svg"');
    expect(html).not.toMatch(/url\(|@import|<script|https?:\/\/(?!evil\.example)/);
    // A long app name with no spaces wraps inside the card instead of being clipped on a phone.
    expect(html).toMatch(/main\{[^}]*overflow-wrap:anywhere/);
    // What a sign-in can change, all of it: the manga list and favorites too (#109).
    expect(html).toContain("wants to manage your AniList anime and manga lists and your favorites through AniConnect");
    const favicon = await fetch(`${base}/favicon.svg`);
    expect(favicon.status).toBe(200);
    expect(favicon.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(favicon.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(await favicon.text()).toContain("<svg");
    // Names where the user goes back to; the app's name is escaped.
    expect(html).toContain("https://evil.example");
    expect(html).toContain("&#60;b&#62;Evil&#60;/b&#62; app");
    expect(html).not.toContain("<b>Evil</b>");
    expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("Set-Cookie")).toContain("SameSite=Strict");

    // Another site posting the form for the user (no cookie, or someone else's) gets nowhere.
    expect((await answer(pending, "approve")).status).toBe(403);
    expect((await answer(pending, "approve", "aniconnect_consent_guess=1")).status).toBe(403);
    // Cancel goes back to the app with access_denied, and forgets this page's cookie.
    const denied = await answer(pending, "deny", cookie);
    expect(denied.headers.getSetCookie()).toContain(`${cookie.split("=")[0]}=; Path=/authorize; Max-Age=0; HttpOnly; SameSite=Strict`);
    const back = await handedOffTo(denied);
    expect(back.origin).toBe("https://evil.example");
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("s");
    expect(back.searchParams.get("code")).toBeNull();
  });

  test("the consent form only answers with AniConnect's hand-off page, or an app's own scheme", async () => {
    // Chrome checks form-action against every redirect that answers the form. Once AniList has
    // approved AniConnect, it answers at once, so a direct redirect chain ran AniList, the callback,
    // the app's redirect URI and wherever the app forwards next (Grok's goes to another site), and
    // was blocked there: the user was left on the consent page. The hand-off page's own navigation
    // isn't bound by form-action, so for a web app the policy names no other site.
    const cases: [string, string][] = [
      ["https://claude.ai/api/mcp/auth_callback", "'self'"],
      ["https://grok.com/oauth/callback", "'self'"],
      [REDIRECT, "'self'"],
      ["http://[::1]:9999/callback", "'self'"],
      ["https://a;sandbox,x.example/cb", "'self'"],
      // An app's own scheme is sent straight on, as browsers may not open it after a chain with no click.
      ["cursor://anysphere.cursor-mcp/oauth/callback", "'self' https://anilist.co cursor:"],
    ];
    for (const [redirectUri, app] of cases) {
      const { body } = await register({ redirect_uris: [redirectUri] });
      const url = `${base}/authorize?${new URLSearchParams({
        client_id: body.client_id!,
        response_type: "code",
        code_challenge: "x",
        code_challenge_method: "S256",
      })}`;
      const { res } = await consent(url);
      expect(res.headers.get("Content-Security-Policy")).toBe(
        `default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action ${app}; frame-ancestors 'none'`,
      );
    }
  });

  /** A consent page for a client with `redirectUri`, and the client's `state`. */
  async function consentFor(redirectUri: string, state?: string) {
    const { body } = await register({ redirect_uris: [redirectUri] });
    const url = `${base}/authorize?${new URLSearchParams({
      client_id: body.client_id!,
      response_type: "code",
      code_challenge: "x",
      code_challenge_method: "S256",
      ...(state !== undefined ? { state } : {}),
    })}`;
    return { url, ...(await consent(url)) };
  }

  test("the hand-off page sends the browser on, only where AniConnect sealed, and keeps the URL to itself", async () => {
    const { pending, cookie } = await consentFor("https://grok.com/oauth/callback");
    const location = (await answer(pending, "approve", cookie)).headers.get("Location")!;
    const page = await fetch(new URL(location, base), { redirect: "manual" });
    expect(page.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'",
    );
    expect(page.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(page.headers.get("Cache-Control")).toBe("no-store");
    const html = await page.text();
    expect(html).toContain("<code>https://anilist.co</code>");
    // Styled like the consent page, with nothing loaded from another site.
    expect(html).toContain("<main>");
    expect(html.replace(/https:\/\/anilist\.co[^"<]*/g, "")).not.toMatch(/url\(|@import|<script|https?:\/\//);
    // Reloading it is harmless: it goes to the same place.
    expect(await (await fetch(new URL(location, base))).text()).toBe(html);

    // Only sealed values of the right kind go anywhere: not made up, altered, or another kind.
    const signin = new URL(location, base).searchParams.get("signin")!;
    for (const params of <Record<string, string>[]>[
      { signin: "https://evil.example" },
      { cancel: "https://evil.example" },
      { to: "https://evil.example" },
      { signin: `${signin.slice(0, -4)}AAAA` },
      // The consent page's own sealed value isn't a sign-in, and a sign-in isn't a cancel.
      { signin: pending },
      { cancel: signin },
      {},
    ]) {
      const res = await fetch(`${base}/oauth/continue?${new URLSearchParams(params)}`, { redirect: "manual" });
      expect(res.status).toBe(400);
      expect(res.headers.get("Location")).toBeNull();
      expect(await res.text()).not.toContain("http-equiv");
    }
  });

  test("cancelling a web app goes back to it through the hand-off page, its state escaped", async () => {
    const state = `"><script>alert(1)</script>`;
    const { pending, cookie } = await consentFor("https://grok.com/oauth/callback", state);
    const denied = await answer(pending, "deny", cookie);
    const back = await handedOffTo(denied);
    expect(`${back.origin}${back.pathname}`).toBe("https://grok.com/oauth/callback");
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe(state);
    const html = await (await openHandOff(denied)).text();
    expect(html).not.toContain("<script>");
    // The URL is HTML-escaped in the page (its & as &#38;), and the state percent-encoded inside it.
    expect(html).toContain(`content="0;url=https://grok.com/oauth/callback?error=access_denied&#38;`);
    expect(html).toContain("&#38;state=%22%3E%3Cscript%3Ealert%281%29%3C%2Fscript%3E");
  });

  test("a cancel link works only in the browser that cancelled, so it can't be passed on as a redirect", async () => {
    // Anyone can register a client with their own callback and cancel in their own browser; the
    // link that gives them mustn't send someone else there through AniConnect.
    const { pending, cookie } = await consentFor("https://evil.example/landing", "s");
    const denied = await answer(pending, "deny", cookie);
    const set = denied.headers.getSetCookie().find((c) => c.startsWith("aniconnect_cancel_"))!;
    expect(set).toMatch(/^aniconnect_cancel_[0-9a-f-]{36}=1; Path=\/oauth\/continue; Max-Age=600; HttpOnly; SameSite=Lax$/);
    // Cancelling late, the cookie lasts only as long as the link does.
    const late = await consentFor(REDIRECT);
    clock += 9 * 60_000;
    const lateSet = (await answer(late.pending, "deny", late.cookie)).headers.getSetCookie().find((c) => c.startsWith("aniconnect_cancel_"))!;
    expect(lateSet).toContain("; Max-Age=60;");
    clock -= 9 * 60_000;
    const link = new URL(denied.headers.get("Location")!, base);
    // The attacker's other cancel, in their browser: its cookie isn't this link's.
    const other = await consentFor(REDIRECT);
    const otherSet = (await answer(other.pending, "deny", other.cookie)).headers.getSetCookie();
    const otherCookie = otherSet.find((c) => c.startsWith("aniconnect_cancel_"))!.split(";")[0]!;
    for (const headers of <Record<string, string>[]>[{}, { Cookie: otherCookie }, { Cookie: "aniconnect_cancel_=1" }]) {
      const res = await fetch(link, { redirect: "manual", headers });
      expect(res.status).toBe(403);
      expect(res.headers.get("Location")).toBeNull();
      const text = await res.text();
      expect(text).not.toContain("http-equiv");
      expect(text).not.toContain("evil.example");
    }
    // The browser that cancelled is sent back, and again if it reloads.
    expect((await handedOffTo(denied)).origin).toBe("https://evil.example");
    expect((await openHandOff(denied)).status).toBe(200);
  });

  test("a long client state still gets through the hand-off page, approving or cancelling", async () => {
    // The longest state /authorize takes, in characters that grow most when sealed and encoded.
    for (const state of ["漢".repeat(1024), "\u0001".repeat(800)]) {
      const approving = await consentFor("https://grok.com/oauth/callback", state);
      expect((await handedOffTo(await answer(approving.pending, "approve", approving.cookie))).origin).toBe("https://anilist.co");
      const cancelling = await consentFor("https://grok.com/oauth/callback", state);
      const back = await handedOffTo(await answer(cancelling.pending, "deny", cancelling.cookie));
      expect(back.searchParams.get("state")).toBe(state);
    }
  });

  test("a hand-off expires with the consent page", async () => {
    const { pending, cookie } = await consentFor(REDIRECT);
    const approved = (await answer(pending, "approve", cookie)).headers.get("Location")!;
    const second = await consentFor(REDIRECT);
    const cancelled = await answer(second.pending, "deny", second.cookie);
    clock += 10 * 60_000;
    expect((await fetch(new URL(approved, base))).status).toBe(400);
    // Even in the browser that cancelled, with its cookie.
    expect((await openHandOff(cancelled)).status).toBe(400);
  });

  test("an app with its own scheme is sent straight on, to AniList or back to the app", async () => {
    const { url, pending, cookie } = await consentFor("cursor://anysphere.cursor-mcp/oauth/callback", "s");
    const denied = await answer(pending, "deny", cookie);
    expect(denied.status).toBe(302);
    const back = new URL(denied.headers.get("Location")!);
    expect(back.protocol).toBe("cursor:");
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("s");
    // Approving goes straight to AniList, so the chain back to cursor:// starts with the click.
    const again = await consent(url);
    const approved = await answer(again.pending, "approve", again.cookie);
    expect(approved.status).toBe(302);
    const atAniList = new URL(approved.headers.get("Location")!);
    expect(`${atAniList.origin}${atAniList.pathname}`).toBe(ANILIST_AUTHORIZE);
    expect(approved.headers.getSetCookie().some((c) => c.startsWith("aniconnect_signin_"))).toBe(true);
  });

  test("opening the consent page twice leaves both pages able to approve", async () => {
    const { body } = await register();
    const url = `${base}/authorize?${new URLSearchParams({
      client_id: body.client_id!,
      response_type: "code",
      code_challenge: "x",
      code_challenge_method: "S256",
    })}`;
    const first = await consent(url);
    const second = await consent(url);
    expect(first.cookie).not.toBe(second.cookie);
    // The browser holds both pages' cookies, and each page is checked against its own.
    const jar = `${first.cookie}; ${second.cookie}`;
    const one = await answer(first.pending, "approve", jar);
    expect((await handedOffTo(one)).origin).toBe("https://anilist.co");
    expect((await answer(second.pending, "approve", jar)).status).toBe(303);
    // One page's cookie doesn't approve the other page.
    expect((await answer(first.pending, "approve", second.cookie)).status).toBe(403);
  });

  test("a code works once, with the right verifier, for the client it was issued to", async () => {
    const verifier = "verifier-0123456789-0123456789-0123456789";
    const alice = (await register()).body.client_id!;
    const other = (await register()).body.client_id!;
    const code = await codeFor(alice, verifier);

    const wrongVerifier = await swap({ client_id: alice, code, code_verifier: `${verifier}x` });
    expect(wrongVerifier.status).toBe(400);
    expect(((await wrongVerifier.json()) as { error: string }).error).toBe("invalid_grant");
    const wrongClient = await swap({ client_id: other, code, code_verifier: verifier });
    expect(((await wrongClient.json()) as { error: string }).error).toBe("invalid_grant");
    const wrongRedirect = await swap({ client_id: alice, code, code_verifier: verifier, redirect_uri: "http://localhost:1/x" });
    expect(((await wrongRedirect.json()) as { error: string }).error).toBe("invalid_grant");

    const ok = await swap({ client_id: alice, code, code_verifier: verifier });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toBe("no-store");
    expect(((await ok.json()) as { token_type: string }).token_type).toBe("Bearer");
    const again = await swap({ client_id: alice, code, code_verifier: verifier });
    expect(((await again.json()) as { error: string }).error).toBe("invalid_grant");
  });

  test("codes expire after five minutes", async () => {
    const verifier = "verifier-0123456789-0123456789-0123456789";
    const id = (await register()).body.client_id!;
    const code = await codeFor(id, verifier);
    clock += 5 * 60_000 + 1;
    const late = await swap({ client_id: id, code, code_verifier: verifier });
    expect(((await late.json()) as { error: string }).error).toBe("invalid_grant");
  });

  test("a confidential client must send its secret, by Basic auth or in the form", async () => {
    const verifier = "verifier-0123456789-0123456789-0123456789";
    const { body } = await register({ token_endpoint_auth_method: "client_secret_basic" });
    expect(body.client_secret).toBeTruthy();
    const noSecret = await swap({ client_id: body.client_id!, code: await codeFor(body.client_id!, verifier), code_verifier: verifier });
    expect(noSecret.status).toBe(401);
    const otherSecret = (await register({ token_endpoint_auth_method: "client_secret_post" })).body.client_secret!;
    const wrong = await swap({
      client_id: body.client_id!,
      client_secret: otherSecret,
      code: await codeFor(body.client_id!, verifier),
      code_verifier: verifier,
    });
    expect(wrong.status).toBe(401);
    const basic = Buffer.from(`${body.client_id}:${body.client_secret}`).toString("base64");
    const ok = await swap(
      { code: await codeFor(body.client_id!, verifier), code_verifier: verifier },
      { Authorization: `Basic ${basic}` },
    );
    expect(ok.status).toBe(200);
  });

  test("one kind of sealed value can't stand in for another", async () => {
    const verifier = "verifier-0123456789-0123456789-0123456789";
    const id = (await register()).body.client_id!;
    const code = await codeFor(id, verifier);
    // A code (or a client ID) used as an access token.
    for (const bearer of [code, id]) {
      const res = await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${bearer}` }, body: "{}" });
      expect(res.status).toBe(401);
    }
    // An access token used as a client ID.
    const token = ((await (await swap({ client_id: id, code, code_verifier: verifier })).json()) as { access_token: string }).access_token;
    const res = await fetch(`${base}/authorize?client_id=${token}&response_type=code`, { redirect: "manual" });
    expect(res.status).toBe(400);
  });

  test("an access token stops working when the AniList token inside it expires", async () => {
    anilistCodes.set("code-short", anilistToken("carol", START / 1000 + 3600));
    const verifier = "verifier-0123456789-0123456789-0123456789";
    const id = (await register()).body.client_id!;
    const res = await swap({ client_id: id, code: await codeFor(id, verifier, "code-short"), code_verifier: verifier });
    const { access_token, expires_in } = (await res.json()) as { access_token: string; expires_in: number };
    expect(expires_in).toBe(3600);
    clock += 3600_000;
    const late = await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${access_token}` }, body: "{}" });
    expect(late.status).toBe(401);
    expect(late.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  test.each(["errors", "bare"] as const)("when AniList stops accepting the token (%s 401), the tool says to sign in again and the client is signed out", async (refusal) => {
    const { client, provider } = await connectSignedIn();
    revoked.set(anilistToken("alice"), refusal);
    const result = await call(client, "search_my_list", { status: "CURRENT" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("sign in with AniList again: reconnect AniConnect");
    expect(result.text).not.toContain("ANILIST_TOKEN");
    // The next request is refused with invalid_token, which makes the client sign in again.
    const next = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${provider.saved!.access_token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(next.status).toBe(401);
    expect(next.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
    expect(app.stats()).toEqual({ sessions: 0, accounts: 0, rejected: 1 });
    await client.close().catch(() => {});
    // The refusal is forgotten once idle; a retry after that would ask AniList again.
    clock += IDLE_MS;
    await app.sweep();
    expect(app.stats().rejected).toBe(0);
  });

  test("each address gets a few AniList code exchanges a minute; a sign-in over that can be finished by reloading", async () => {
    // AniList limits its token endpoint per server IP, and anyone can start a sign-in.
    // The address comes from X-Real-IP, which a proxy such as Railway's sets.
    const id = (await register()).body.client_id!;
    const url = new URL(`${base}/authorize`);
    url.search = new URLSearchParams({
      client_id: id,
      response_type: "code",
      code_challenge: await challengeFor("v"),
      code_challenge_method: "S256",
    }).toString();
    const signIns = await Promise.all(Array.from({ length: SIGNIN_EXCHANGES_PER_MINUTE + 1 }, () => toAniList(url)));
    const back = (s: (typeof signIns)[number], ip: string) =>
      fetch(`${base}/oauth/callback?${new URLSearchParams({ state: s.state, code: "code-alice" })}`, {
        redirect: "manual",
        headers: { Cookie: s.cookie, "X-Real-IP": ip },
      });
    for (const s of signIns.slice(0, -1)) expect((await back(s, "203.0.113.7")).status).toBe(302);
    const last = signIns.at(-1)!;
    const refused = await back(last, "203.0.113.7");
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toBe("60");
    expect(await refused.text()).toContain("reload this page");
    expect(exchanges.length).toBe(SIGNIN_EXCHANGES_PER_MINUTE);
    // Another address isn't held up.
    expect((await back(await toAniList(url), "198.51.100.2")).status).toBe(302);
    // Not used up: a minute later, reloading finishes it.
    clock += 60_000;
    const later = await back(last, "203.0.113.7");
    expect(later.status).toBe(302);
    expect(new URL(later.headers.get("Location")!).searchParams.get("code")).toBeTruthy();
  });

  test("another header can be named, the last address in a list is used, and without it the connection's own address is", async () => {
    await restart({ clientIpHeader: "X-Forwarded-For" });
    const id = (await register()).body.client_id!;
    const url = new URL(`${base}/authorize`);
    url.search = new URLSearchParams({
      client_id: id,
      response_type: "code",
      code_challenge: await challengeFor("v"),
      code_challenge_method: "S256",
    }).toString();
    const signIns = await Promise.all(Array.from({ length: SIGNIN_EXCHANGES_PER_MINUTE + 1 }, () => toAniList(url)));
    const back = (s: (typeof signIns)[number], headers: Record<string, string>) =>
      fetch(`${base}/oauth/callback?${new URLSearchParams({ state: s.state, code: "code-alice" })}`, {
        redirect: "manual",
        headers: { Cookie: s.cookie, ...headers },
      }).then((res) => res.status);
    const statuses: number[] = [];
    // The client's own entries come first; the proxy adds the real address last. X-Real-IP is now ignored.
    for (const s of signIns) statuses.push(await back(s, { "X-Forwarded-For": `203.0.113.${statuses.length}, 198.51.100.9`, "X-Real-IP": `192.0.2.${statuses.length}` }));
    expect(statuses).toEqual([...Array(SIGNIN_EXCHANGES_PER_MINUTE).fill(302), 429]);
    // Without the header: the connection's address (127.0.0.1 here), which has its own allowance.
    const more = await Promise.all(Array.from({ length: SIGNIN_EXCHANGES_PER_MINUTE + 1 }, () => toAniList(url)));
    const direct: number[] = [];
    for (const s of more) direct.push(await back(s, {}));
    expect(direct).toEqual([...Array(SIGNIN_EXCHANGES_PER_MINUTE).fill(302), 429]);
  });
});

describe("rotating AUTH_SECRET", () => {
  const OLD = "test-secret-that-is-at-least-32-characters";
  const NEW = "a-new-secret-that-is-also-32-characters-long";
  const VERIFIER = "verifier-0123456789-0123456789-0123456789";

  /**
   * Whether each kind of value the server sealed before this change (test/fixtures/master-sealed.ts)
   * still works where it is used: access token, client registration and secret, consent form,
   * sign-in state and code.
   */
  async function masterValuesWork(): Promise<Record<string, boolean>> {
    const g = MASTER_SEALED;
    const mcp = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${g.access}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } }),
    });
    const authorize = await fetch(
      `${base}/authorize?${new URLSearchParams({ client_id: g.clientId, response_type: "code", code_challenge: await challengeFor(VERIFIER), code_challenge_method: "S256" })}`,
      { redirect: "manual" },
    );
    const consentForm = await answer(g.pending, "approve", "aniconnect_consent_golden-consent=1");
    const callback = await fromAniList(g.signin, { code: "code-alice" }, "aniconnect_signin_golden-signin=1");
    const publicSwap = await swap({ client_id: g.clientId, code: g.code, code_verifier: VERIFIER });
    const confidentialSwap = await swap({
      client_id: g.confidentialClientId,
      client_secret: g.clientProof,
      code: g.confidentialCode,
      code_verifier: VERIFIER,
    });
    return {
      accessToken: mcp.status === 200,
      clientId: authorize.status === 200,
      pending: consentForm.status === 303 && (await handedOffTo(consentForm)).href.startsWith(ANILIST_AUTHORIZE),
      signin: callback.status === 302 && new URL(callback.headers.get("Location")!).searchParams.has("code"),
      code: publicSwap.status === 200,
      confidentialCode: confidentialSwap.status === 200,
    };
  }
  const allWork = { accessToken: true, clientId: true, pending: true, signin: true, code: true, confidentialCode: true };

  test("with AUTH_SECRET unchanged, everything the server issued before this change still works", async () => {
    expect(await masterValuesWork()).toEqual(allWork);
  });

  test("AUTH_SECRET_PREVIOUS keeps the old secret's sign-ins working; new ones use the new secret", async () => {
    await restart({ authSecret: NEW, authSecretPrevious: OLD });
    expect(await masterValuesWork()).toEqual(allWork);

    // What the server issues now is sealed with the new secret: it still works once the old one is dropped.
    const { client, provider } = await connectSignedIn("code-bob");
    await client.close();
    await restart({ authSecret: NEW });
    const again = new Client({ name: "test", version: "0" });
    await again.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider }));
    expect((await call(again, "search_my_list", { status: "CURRENT" })).isError).toBe(false);
    await again.close();

    // Without AUTH_SECRET_PREVIOUS, the old secret's values are refused.
    expect(await masterValuesWork()).toEqual({
      accessToken: false,
      clientId: false,
      pending: false,
      signin: false,
      code: false,
      confidentialCode: false,
    });
  });
});

test("the front page names everything AniConnect manages (#109)", async () => {
  const res = await fetch(`${base}/`);
  expect(await res.text()).toContain("an MCP server for your AniList anime and manga lists and favorites.");
});

describe("private metrics", () => {
  const token = "metrics-only-test-token-32-characters";
  const read = (bearer = token) => fetch(`${base}/metrics`, { headers: { Authorization: `Bearer ${bearer}` } });

  test("disabled by default and requires a separate operator credential", async () => {
    expect((await read()).status).toBe(404);
    await expect(restart({}, { metricsToken: "short" })).rejects.toThrow("METRICS_TOKEN");
    await restart({}, { metricsToken: token });
    const { client, provider } = await connectSignedIn();
    expect((await fetch(`${base}/metrics`)).status).toBe(401);
    expect((await read(provider.saved!.access_token)).status).toBe(401);
    expect((await read("wrong")).status).toBe(401);
    await client.close();
  });

  test("concurrent calls keep independent request counts and the shared limiter", async () => {
    const limiter = new RateLimiter(30);
    await restart({}, { metricsToken: token, limiter });
    const { client } = await connectSignedIn();
    await call(client, "search_my_list", {});
    slowWrites = true;
    await Promise.all([
      call(client, "mark_episodes_watched", { anime: DANDADAN }),
      call(client, "search_my_list", { query: "frieren" }),
    ]);
    expect(await (await read()).json()).toMatchObject({
      tools: {
        mark_episodes_watched: { calls: 1, errors: 0, requests: 2 },
        search_my_list: { calls: 2, errors: 0, requests: 2 },
      },
    });
    expect(limiter.snapshot(clock).used).toBe(4);
    await client.close();
  });

  test("counts completed handlers, real upstream attempts and OAuth stages without storing inputs", async () => {
    await restart({}, { metricsToken: token });
    const { client } = await connectSignedIn();
    await call(client, "search_my_list", { query: "dandadan" });
    await call(client, "search_my_list", { query: "frieren" });
    expect((await call(client, "set_progress", { anime: DANDADAN, episodes: 999 })).isError).toBe(true);
    await call(client, "rate_anime", { anime: "attack on titan", score: 10 });
    const before = fake.calls.length;
    const response = await read();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      startedAt: START,
      oauth: { consentPages: 1, tokensIssued: 1 },
      tools: {
        search_my_list: { calls: 2, errors: 0, ambiguities: 0, durationMs: expect.any(Number), requests: 2 },
        rate_anime: { calls: 1, errors: 1, ambiguities: 1, durationMs: expect.any(Number), requests: expect.any(Number) },
        set_progress: { calls: 1, errors: 1, ambiguities: 0, durationMs: expect.any(Number), requests: 1 },
      },
    });
    expect(await (await fetch(`${base}/health`)).text()).not.toContain("search_my_list");
    expect(fake.calls.length).toBe(before);
    await client.close();
  });
});

describe("health", () => {
  test("/health reports the server's state with no user data and no AniList request", async () => {
    const limiter = new RateLimiter(30);
    await restart({}, { limiter });
    const { client } = await connectSignedIn();
    expect((await call(client, "search_my_list", { status: "CURRENT" })).isError).toBe(false); // viewer and list
    const before = fake.calls.length;
    clock += 5_000;
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await res.json();
    expect(body).toEqual({
      status: "ok",
      version: pkg.version,
      uptimeSeconds: 5,
      sessions: 1,
      accounts: 1,
      rateLimit: { limit: 30, usedLastMinute: 2, pausedForSeconds: 0, refused: 0, rateLimited: 0 },
    });
    expect(fake.calls.length).toBe(before);
    expect(JSON.stringify(body)).not.toMatch(/alice|Bearer|token/i);
    await client.close();
  });
});

describe("revoking one user", () => {
  test("a listed user's access token is refused and they can't sign in again; others are unaffected", async () => {
    const alice = await connectSignedIn("code-alice");
    const bob = await connectSignedIn("code-bob");
    await alice.client.close();
    await bob.client.close();
    await restart({ revokedUsers: ["alice"] });

    const refused = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.provider.saved!.access_token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');

    // Signing in again goes back to the client with access_denied, and no code.
    const provider = new MemoryProvider();
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider });
    await expect(new Client({ name: "test", version: "0" }).connect(transport)).rejects.toBeInstanceOf(UnauthorizedError);
    const back = await approve(provider.authorizationUrl!, "code-alice");
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("error_description")).toContain("has been revoked");
    expect(back.searchParams.get("code")).toBeNull();

    // Bob's sign-in from before the restart still works.
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: bob.provider }));
    expect((await call(client, "search_my_list", { status: "CURRENT" })).isError).toBe(false);
    await client.close();

    // Taken off the list, Alice's old sign-in works again, and so does signing in.
    await restart();
    const old = new Client({ name: "test", version: "0" });
    await old.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: alice.provider }));
    expect((await call(old, "search_my_list", { status: "CURRENT" })).isError).toBe(false);
    await old.close();
    const again = await connectSignedIn("code-alice");
    expect((await call(again.client, "search_my_list", { status: "CURRENT" })).isError).toBe(false);
    await again.client.close();
  });
});

describe("sessions", () => {
  test("shutting down lets a write in progress finish, then closes every session", async () => {
    const { client } = await connectSignedIn();
    slowWrites = true;
    const atAniList = new Promise<void>((resolve) => (onSlowWrite = resolve));
    const write = call(client, "mark_episodes_watched", { anime: "dandadan" });
    await atAniList; // the write is now waiting on AniList
    const started = Date.now();
    // The client's open notification stream is ended, so this doesn't wait out the grace period.
    await shutdown(server, app, 10_000);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect((await write).isError).toBe(false);
    expect(fake.entries.get(DANDADAN)?.progress).toBe(8);
    expect(app.stats().sessions).toBe(0);
    await client.close();
  });

  test("shutting down refuses new notification streams but still answers tool calls", async () => {
    const provider = (await connectSignedIn()).provider;
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider });
    const client = new Client({ name: "test", version: "0" });
    await client.connect(transport);
    app.endStreams();
    const reopen = await fetch(`${base}/mcp`, {
      headers: {
        Authorization: `Bearer ${provider.saved!.access_token}`,
        Accept: "text/event-stream",
        "Mcp-Session-Id": transport.sessionId!,
      },
    });
    expect(reopen.status).toBe(503);
    expect((await call(client, "search_my_list", { status: "CURRENT" })).isError).toBe(false);
    await client.close();
  });

  test("every user's requests count against one rate limit, since AniList's is per server IP", async () => {
    await restart({}, { limiter: new RateLimiter(3) });
    const alice = await connectSignedIn("code-alice");
    const bob = await connectSignedIn("code-bob");
    expect((await call(alice.client, "search_my_list", { status: "CURRENT" })).isError).toBe(false); // viewer and list
    const refused = await call(bob.client, "search_my_list", { status: "CURRENT" }); // viewer, then no slot for the list
    expect(refused.text).toContain("AniList rate limit hit (3 requests a minute). Try again in 60 seconds.");
    clock += 60_000;
    expect((await call(bob.client, "search_my_list", { status: "CURRENT" })).isError).toBe(false);
    await alice.client.close();
    await bob.client.close();
  });

  test("a user's conversations share one undo history", async () => {
    const first = await connectSignedIn();
    expect((await call(first.client, "set_progress", { anime: DANDADAN, episodes: 9 })).isError).toBe(false);
    await first.client.close();
    // A second conversation (new session, same sign-in) can undo it.
    const second = new Client({ name: "test", version: "0" });
    await second.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: first.provider }));
    const undone = await call(second, "undo");
    expect(undone.isError).toBe(false);
    expect(fake.entries.get(DANDADAN)?.progress).toBe(7);
    await second.close();
  });

  test("parallel writes from two conversations take turns, so no episode is lost", async () => {
    const first = await connectSignedIn();
    const second = new Client({ name: "test", version: "0" });
    await second.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: first.provider }));
    await call(first.client, "search_my_list", { status: "CURRENT" }); // both start from the cached list
    slowWrites = true;
    const results = await Promise.all([
      call(first.client, "mark_episodes_watched", { anime: "dandadan" }),
      call(second, "mark_episodes_watched", { anime: "dandadan" }),
    ]);
    expect(results.map((r) => r.isError)).toEqual([false, false]);
    expect(fake.entries.get(DANDADAN)?.progress).toBe(9);
    await first.client.close();
    await second.close();
  });

  test("a user signed in from two apps has one account: one undo history and one write order", async () => {
    // Each app's sign-in gets its own AniList token for the same user; the second, made later, lasts longer.
    anilistCodes.set("code-alice-2", anilistToken("alice", START / 1000 + YEAR_S + 60));
    const web = await connectSignedIn("code-alice");
    const code = await connectSignedIn("code-alice-2");
    expect(web.provider.saved!.access_token).not.toBe(code.provider.saved!.access_token);
    expect(app.stats()).toEqual({ sessions: 2, accounts: 1, rejected: 0 });

    // One app can undo the other's change.
    expect((await call(web.client, "set_progress", { anime: DANDADAN, episodes: 9 })).isError).toBe(false);
    expect((await call(code.client, "undo")).isError).toBe(false);
    expect(fake.entries.get(DANDADAN)?.progress).toBe(7);

    // Writes from both apps to one show take turns, so neither is lost.
    await call(web.client, "search_my_list", { status: "CURRENT" });
    slowWrites = true;
    const results = await Promise.all([
      call(web.client, "mark_episodes_watched", { anime: "dandadan" }),
      call(code.client, "mark_episodes_watched", { anime: "dandadan" }),
    ]);
    expect(results.map((r) => r.isError)).toEqual([false, false]);
    expect(fake.entries.get(DANDADAN)?.progress).toBe(9);
    await web.client.close();
    await code.client.close();
  });

  test("each app calls AniList with its own sign-in, and only it can use its sessions", async () => {
    const second = anilistToken("alice", START / 1000 + YEAR_S + 60);
    anilistCodes.set("code-alice-2", second);
    const used: string[] = [];
    const seen = fake.fetch.bind(fake);
    fake.fetch = (url, init) => {
      used.push(new Headers(init.headers).get("Authorization")!.slice(7));
      return seen(url, init);
    };
    const web = await connectSignedIn("code-alice");
    const code = await connectSignedIn("code-alice-2");
    expect((await call(web.client, "set_progress", { anime: DANDADAN, episodes: 9 })).isError).toBe(false);
    expect(new Set(used)).toEqual(new Set([anilistToken("alice")]));
    used.length = 0;
    expect((await call(code.client, "set_progress", { anime: DANDADAN, episodes: 10 })).isError).toBe(false);
    expect(new Set(used)).toEqual(new Set([second]));
    // One app's sign-in can't use the other's session.
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${code.provider.saved!.access_token}`,
        "Mcp-Session-Id": (web.client.transport as StreamableHTTPClientTransport).sessionId!,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "undo", arguments: {} } }),
    });
    expect(res.status).toBe(404);
    await web.client.close();
    await code.client.close();
  });

  test("an app whose token AniList stops accepting stays signed out after the user signs in again elsewhere", async () => {
    const web = await connectSignedIn("code-alice");
    // The user revokes AniConnect on AniList, then signs in again from another app.
    revoked.set(anilistToken("alice"), "errors");
    expect((await call(web.client, "search_my_list", { status: "CURRENT" })).isError).toBe(true);
    await web.client.close().catch(() => {});
    anilistCodes.set("code-alice-2", anilistToken("alice", START / 1000 + YEAR_S + 60));
    const code = await connectSignedIn("code-alice-2");
    await code.client.close();
    // Once the refusal is forgotten, the old sign-in can open a session in the user's new
    // account, but AniList is asked about its own token before it gets anything, and refuses it again.
    clock += IDLE_MS;
    await app.sweep();
    expect(app.stats().rejected).toBe(0);
    const again = new Client({ name: "test", version: "0" });
    await again.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: code.provider }));
    const old = new Client({ name: "test", version: "0" });
    await old.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: web.provider }));
    expect(app.stats()).toEqual({ sessions: 2, accounts: 1, rejected: 0 });
    // Not even from what the new sign-in just fetched.
    expect((await call(again, "search_my_list", { status: "CURRENT" })).isError).toBe(false);
    const refused = await call(old, "search_my_list", { status: "CURRENT" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("sign in with AniList again");
    const next = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${web.provider.saved!.access_token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(next.status).toBe(401);
    // The new sign-in carries on, with its session and the account.
    expect(app.stats()).toEqual({ sessions: 1, accounts: 1, rejected: 1 });
    expect((await call(again, "search_my_list", { status: "CURRENT" })).isError).toBe(false);
    await old.close().catch(() => {});
    await again.close();
  });

  test("a sign-in that hasn't called AniList since the user revoked can't read what another one cached", async () => {
    anilistCodes.set("code-alice-2", anilistToken("alice", START / 1000 + YEAR_S + 60));
    const web = await connectSignedIn("code-alice");
    const code = await connectSignedIn("code-alice-2");
    clock += LIST_TTL_MS; // web's sign-in was last accepted a while ago
    expect((await call(code.client, "search_my_list", { status: "CURRENT" })).isError).toBe(false);
    // The user revokes AniConnect on AniList; code finds out first and is signed out.
    revoked.set(anilistToken("alice"), "errors");
    revoked.set(anilistToken("alice", START / 1000 + YEAR_S + 60), "errors");
    expect((await call(code.client, "whats_next")).isError).toBe(true);
    const out = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${code.provider.saved!.access_token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(out.status).toBe(401);
    await code.client.close().catch(() => {});
    expect(app.stats()).toEqual({ sessions: 1, accounts: 1, rejected: 1 });
    // web is now the account's only sign-in, but the list in the cache was fetched by code.
    const refused = await call(web.client, "search_my_list", { status: "CURRENT" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("sign in with AniList again");
    await web.client.close().catch(() => {});
  });

  test("a user's oldest session closes when they open too many", async () => {
    const { client, provider } = await connectSignedIn();
    const others: Client[] = [];
    for (let i = 0; i < MAX_SESSIONS; i++) {
      clock += 1000;
      const c = new Client({ name: "test", version: "0" });
      await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider }));
      others.push(c);
    }
    expect(app.stats().sessions).toBe(MAX_SESSIONS);
    await expect(client.listTools()).rejects.toThrow();
    expect((await others.at(-1)!.listTools()).tools.length).toBeGreaterThan(0);
    await Promise.all(others.map((c) => c.close()));
    await client.close().catch(() => {});
  });

  test("one user can't use another user's session", async () => {
    const alice = await connectSignedIn("code-alice");
    const bob = await connectSignedIn("code-bob");
    expect(app.stats()).toEqual({ sessions: 2, accounts: 2, rejected: 0 });
    const aliceSession = (alice.client.transport as StreamableHTTPClientTransport).sessionId!;
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bob.provider.saved!.access_token}`,
        "Mcp-Session-Id": aliceSession,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "undo", arguments: {} } }),
    });
    expect(res.status).toBe(404);
    await alice.client.close();
    await bob.client.close();
  });

  test("idle sessions and users are dropped", async () => {
    const { client } = await connectSignedIn();
    expect(app.stats()).toEqual({ sessions: 1, accounts: 1, rejected: 0 });
    clock += IDLE_MS;
    await app.sweep();
    expect(app.stats()).toEqual({ sessions: 0, accounts: 0, rejected: 0 });
    await client.close().catch(() => {});
  });

  test("a request with no session must be an initialize request", async () => {
    const { provider } = await connectSignedIn();
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${provider.saved!.access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(400);
  });
});

describe("forms", () => {
  /** A client that sends only POSTs and reads each answer's own stream, with no GET stream open. */
  async function postOnlyClient() {
    const { body } = await register();
    const code = await codeFor(body.client_id!);
    const token = (await (await swap({ client_id: body.client_id!, code, code_verifier: "verifier-0123456789-0123456789-0123456789" })).json()) as { access_token: string };
    let session = "";
    const post = (message: unknown) =>
      fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token.access_token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(session ? { "Mcp-Session-Id": session, "Mcp-Protocol-Version": "2025-06-18" } : {}),
        },
        body: JSON.stringify(message),
      });
    const init = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: { elicitation: {} }, clientInfo: { name: "post-only", version: "0" } },
    });
    session = init.headers.get("Mcp-Session-Id")!;
    await init.text();
    await (await post({ jsonrpc: "2.0", method: "notifications/initialized" })).text();
    return post;
  }

  /** Reads server-sent messages off a response until `stop` says so. */
  async function* messages(res: Response) {
    const reader = res.body!.getReader();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += new TextDecoder().decode(value);
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const event = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = event.split("\n").find((l) => l.startsWith("data: "));
        if (data) yield JSON.parse(data.slice(6)) as { id?: number | string; method?: string; result?: { content: { text: string }[] } };
      }
    }
  }

  test("a removal's confirmation goes out on the tool call's own stream, so a client without a GET stream gets it", async () => {
    const post = await postOnlyClient();
    const res = await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "remove_from_list", arguments: { anime: DANDADAN } } });
    const stream = messages(res);
    const form = (await stream.next()).value!;
    expect(form.method).toBe("elicitation/create");
    await (await post({ jsonrpc: "2.0", id: form.id, result: { action: "accept", content: { confirm: true } } })).text();
    const done = (await stream.next()).value!;
    expect(done.id).toBe(2);
    expect(done.result!.content[0]!.text).toBe("Removed DAN DA DAN from your list.");
    expect(fake.entries.has(DANDADAN)).toBe(false);
  });
});

describe("settings", () => {
  const env = {
    PUBLIC_URL: "https://aniconnect.example.com",
    ANILIST_CLIENT_ID: "1",
    ANILIST_CLIENT_SECRET: "s",
    AUTH_SECRET: "x".repeat(32),
  };
  test("reads the environment", () => {
    expect(configFromEnv(env)).toEqual({
      publicUrl: "https://aniconnect.example.com",
      anilistClientId: "1",
      anilistClientSecret: "s",
      authSecret: "x".repeat(32),
    });
  });
  test("names what's missing or unsafe", () => {
    expect(() => configFromEnv({ ...env, ANILIST_CLIENT_SECRET: "", AUTH_SECRET: undefined })).toThrow(
      "Set ANILIST_CLIENT_SECRET, AUTH_SECRET",
    );
    expect(() => configFromEnv({ ...env, AUTH_SECRET: "short" })).toThrow("at least 32 characters");
    expect(() => configFromEnv({ ...env, PUBLIC_URL: "http://aniconnect.example.com" })).toThrow("must be https");
    expect(() => configFromEnv({ ...env, PUBLIC_URL: "http://localhost:3000" })).not.toThrow();
    expect(() => configFromEnv({ ...env, PUBLIC_URL: "http://[::1]:3000" })).not.toThrow();
  });
  test("REVOKED_USERS lists AniList user IDs", () => {
    expect(configFromEnv({ ...env, REVOKED_USERS: " 123, 456 789 " }).revokedUsers).toEqual(["123", "456", "789"]);
    expect(configFromEnv({ ...env, REVOKED_USERS: "" }).revokedUsers).toBeUndefined();
    expect(() => configFromEnv({ ...env, REVOKED_USERS: "123,someone" })).toThrow('not "someone"');
  });
  test("AUTH_SECRET_PREVIOUS and CLIENT_IP_HEADER are optional", () => {
    expect(configFromEnv({ ...env, AUTH_SECRET_PREVIOUS: " " + "y".repeat(32) }).authSecretPrevious).toBe("y".repeat(32));
    expect(configFromEnv({ ...env, AUTH_SECRET_PREVIOUS: "" }).authSecretPrevious).toBeUndefined();
    expect(() => configFromEnv({ ...env, AUTH_SECRET_PREVIOUS: "short" })).toThrow("AUTH_SECRET_PREVIOUS must be at least 32 characters");
    expect(configFromEnv({ ...env, CLIENT_IP_HEADER: "X-Real-IP" }).clientIpHeader).toBe("X-Real-IP");
    expect(() => configFromEnv({ ...env, CLIENT_IP_HEADER: "X-Real-IP: 1.2.3.4" })).toThrow("takes a header name");
  });
});
