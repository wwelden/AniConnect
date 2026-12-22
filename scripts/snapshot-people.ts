#!/usr/bin/env bun
/**
 * Snapshots the casts, staff and score spread of a few shows in the other fixtures into
 * test/fixtures/people.json, for the fake AniList, and each tag's category into
 * test/fixtures/tag-categories.json. Uses only public, unauthenticated queries.
 *
 *   bun scripts/snapshot-people.ts
 */
import { ANILIST_ENDPOINT } from "../src/anilist";
import manga from "../test/fixtures/manga.json";
import catalog from "../test/fixtures/media.json";

/** Frieren, Attack on Titan, Jujutsu Kaisen, Mob Psycho 100, Chainsaw Man, Bocchi, Spy x Family, Dandadan, and two manga. */
const SHOWS = [154587, 16498, 113415, 21507, 127230, 130003, 140960, 171018, 105778, 118586];
const CHARACTERS = 8;
const STAFF = 12;

type Person = { id: number; [key: string]: unknown };
type Show = {
  id: number;
  characters: { edges: { role: string; node: Person; japanese: Person[]; english: Person[] }[] };
  staff: { edges: { role: string; node: Person }[] };
  stats: { scoreDistribution: { score: number; amount: number }[] };
};

const PERSON = "id name { full native alternative } siteUrl favourites";
const res = await fetch(ANILIST_ENDPOINT, {
  method: "POST",
  headers: { "Content-Type": "application/json", Accept: "application/json" },
  body: JSON.stringify({
    query: `query ($ids: [Int]) {
      MediaTagCollection { name category }
      Page(perPage: 50) { media(id_in: $ids) {
        id
        characters(sort: [ROLE, RELEVANCE], perPage: ${CHARACTERS}) { edges { role
          node { ${PERSON} description gender age }
          japanese: voiceActors(language: JAPANESE) { ${PERSON} primaryOccupations languageV2 }
          english: voiceActors(language: ENGLISH) { ${PERSON} primaryOccupations languageV2 }
        } }
        staff(sort: [RELEVANCE], perPage: ${STAFF}) { edges { role node { ${PERSON} primaryOccupations languageV2 } } }
        stats { scoreDistribution { score amount } }
      } }
    }`,
    variables: { ids: SHOWS },
  }),
});
const body = (await res.json()) as { data?: { Page: { media: Show[] }; MediaTagCollection: { name: string; category: string }[] }; errors?: unknown };
if (!body.data) throw new Error(JSON.stringify(body.errors));

const characters: Record<string, Person> = {};
const staff: Record<string, Person> = {};
/** Keeps a person once, a character's description cut to what a test can use. */
const keep = (to: Record<string, Person>, p: Person): number => {
  to[p.id] = { ...p, ...(typeof p.description === "string" && { description: p.description.slice(0, 300) }) };
  return p.id;
};
const shows = Object.fromEntries(
  body.data.Page.media.map((m) => [
    m.id,
    {
      characters: m.characters.edges.map((e) => ({ role: e.role, id: keep(characters, e.node), voiceActors: [...e.japanese, ...e.english].map((v) => keep(staff, v)) })),
      staff: m.staff.edges.map((e) => ({ role: e.role, id: keep(staff, e.node) })),
      scoreDistribution: m.stats.scoreDistribution,
    },
  ]),
);
const write = (name: string, value: unknown) => Bun.write(new URL(`../test/fixtures/${name}`, import.meta.url), `${JSON.stringify(value, null, 1)}\n`);
await write("people.json", { shows, characters, staff });

const used = new Set([...catalog, ...manga].flatMap((m) => ("tags" in m ? (m.tags ?? []) : [])).map((t) => t.name));
await write("tag-categories.json", Object.fromEntries(body.data.MediaTagCollection.filter((t) => used.has(t.name)).map((t) => [t.name, t.category])));
console.log(`${Object.keys(shows).length} shows, ${Object.keys(characters).length} characters, ${Object.keys(staff).length} people`);
