#!/usr/bin/env bun
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AniListClient } from "./anilist";
import { Journal } from "./undo";
import { journalStorage } from "./storage";
import { createServer, UserState } from "./server";

const token = process.env.ANILIST_TOKEN?.trim();
if (!token) {
  console.error(
    "ANILIST_TOKEN is not set. See the README for how to get a personal access token from AniList.",
  );
  process.exit(1);
}

const client = new AniListClient(token);
const storage = journalStorage();
const user = storage ? new UserState(new Journal(storage("user:" + (await client.getViewer()).id))) : undefined;
const server = createServer(client, { user });
await server.connect(new StdioServerTransport());
