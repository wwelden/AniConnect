/**
 * End-to-end eval cases (requirement R6.3): a plain-language request, run by a real
 * model against the MCP server, graded on the list it leaves behind.
 *
 * Every case starts from the persona list in test/fixtures/persona.ts (anime and manga). Phrasing is
 * deliberately different from the resolver unit tests, so these also catch overfitting.
 */
import type { ListStatus } from "../src/anilist";

export interface Change {
  /** Exact romaji title from the fixture, or an AniList ID. */
  anime: string | number;
  status?: ListStatus;
  progress?: number;
  /** A manga's volumes read. */
  volumes?: number;
  /** Out of 10. */
  score?: number;
  added?: true;
  removed?: true;
  /** As formatDate prints it: "2025-03-14", "2025-03" or "2025". */
  startedAt?: string;
  completedAt?: string;
  /** Words the entry's private note must contain, ignoring case. */
  noteHas?: string[];
  /** Made one of the user's AniList favorites (true) or taken out of them (false). */
  favorite?: boolean;
  /** Hidden from other people (true) or shown again (false). */
  private?: boolean;
  /** The custom lists the entry ends up on: exactly these. */
  onLists?: string[];
  /** Times rewatched. */
  rewatches?: number;
}

export type Outcome =
  /** Exactly these entries change (fields not given aren't checked), nothing else. */
  | { changes: Change[] }
  /** Nothing changes and, after calling a tool, the assistant asks the user something. */
  | { asks: true }
  /** Nothing changes; the reply mentions each of these (ignoring case and spacing) and the named tools were called. */
  | { readOnly: true; mentions?: string[]; tools?: string[] };

export interface EvalCase {
  id: string;
  prompt: string;
  /** Any of these outcomes passes. */
  expect: Outcome | Outcome[];
  /** Number of AniConnect tool calls considered efficient (reported, not graded). */
  idealCalls?: number;
}

export const CASES: EvalCase[] = [
  // Episode progress: should land on the season in progress, in one call.
  { id: "progress-jjk-abbrev", prompt: "just watched episode 4 of jjk", idealCalls: 1,
    expect: { changes: [{ anime: "Jujutsu Kaisen 2nd Season", progress: 4 }] } },
  { id: "progress-next-ep", prompt: "Watched the next episode of Jujutsu Kaisen last night", idealCalls: 1,
    expect: { changes: [{ anime: "Jujutsu Kaisen 2nd Season", progress: 4 }] } },
  { id: "progress-one-piece-bump", prompt: "I watched two more episodes of One Piece", idealCalls: 1,
    expect: { changes: [{ anime: "ONE PIECE", progress: 1102 }] } },
  { id: "progress-aot-paused", prompt: "Mark episode 11 of Attack on Titan as watched", idealCalls: 1,
    expect: { changes: [{ anime: "Shingeki no Kyojin: The Final Season", progress: 11, status: "CURRENT" }] } },
  { id: "progress-oshi", prompt: "finished ep 6 of oshi no ko", idealCalls: 1,
    expect: { changes: [{ anime: "[Oshi no Ko] 2nd Season", progress: 6 }] } },
  { id: "progress-typo", prompt: "I watched episode 8 of dandadn", idealCalls: 1,
    expect: { changes: [{ anime: "Dandadan", progress: 8 }] } },
  // Season 1 is completed: a misspelling must not rewind it, but go where "frieren" does (R1.2).
  { id: "progress-typo-completed", prompt: "watched episode 5 of frieran", idealCalls: 1,
    expect: [
      { changes: [{ anime: "Sousou no Frieren 2nd Season", added: true, progress: 5, status: "CURRENT" }] },
      { asks: true },
    ] },
  { id: "progress-planned-season", prompt: "Started Spy x Family season 2, just finished the first episode", idealCalls: 1,
    expect: { changes: [{ anime: "SPY×FAMILY Season 2", progress: 1, status: "CURRENT" }] } },
  { id: "progress-love-is-war", prompt: "Love is War ep 3 done", idealCalls: 1,
    expect: { changes: [{ anime: "Kaguya-sama wa Kokurasetai: Ultra Romantic", progress: 3 }] } },
  { id: "progress-new-show", prompt: "I started watching Chainsaw Man and I'm 2 episodes in", idealCalls: 1,
    expect: { changes: [{ anime: "Chainsaw Man", added: true, progress: 2, status: "CURRENT" }] } },
  { id: "progress-finish-season", prompt: "I just watched the season finale of jujutsu kaisen season 2!", idealCalls: 1,
    expect: { changes: [{ anime: "Jujutsu Kaisen 2nd Season", progress: 23, status: "COMPLETED" }] } },
  // "I'm caught up": set_progress with "latest", no whats_next lookup first.
  { id: "progress-caught-up-airing", prompt: "I'm all caught up on One Piece", idealCalls: 1,
    expect: { changes: [{ anime: "ONE PIECE", progress: 1180, status: "CURRENT" }] } },
  { id: "progress-caught-up-finished", prompt: "I'm all caught up on Dandadan", idealCalls: 1,
    expect: { changes: [{ anime: "Dandadan", progress: 12, status: "COMPLETED" }] } },
  { id: "progress-next-season-after-complete", prompt: "watched episode 1 of the new Frieren season",
    expect: { changes: [{ anime: "Sousou no Frieren 2nd Season", added: true, progress: 1, status: "CURRENT" }] } },

  // Status changes.
  { id: "status-drop", prompt: "I'm giving up on One Piece, drop it", idealCalls: 1,
    expect: { changes: [{ anime: "ONE PIECE", status: "DROPPED" }] } },
  { id: "status-hold", prompt: "put dandadan on hold for now", idealCalls: 1,
    expect: { changes: [{ anime: "Dandadan", status: "PAUSED" }] } },
  { id: "status-finished", prompt: "Finished the second season of Oshi no Ko", idealCalls: 1,
    expect: { changes: [{ anime: "[Oshi no Ko] 2nd Season", status: "COMPLETED", progress: 13 }] } },
  { id: "status-resume-dropped", prompt: "I'm giving Vinland Saga another shot, set it back to watching", idealCalls: 1,
    expect: { changes: [{ anime: "VINLAND SAGA", status: "CURRENT" }] } },

  // Ratings.
  { id: "rate-simple", prompt: "rate bocchi the rock 9/10", idealCalls: 1,
    expect: { changes: [{ anime: "Bocchi the Rock!", score: 9 }] } },
  { id: "rate-season-ordinal", prompt: "Give the second season of Kaguya-sama an 8.5", idealCalls: 1,
    expect: { changes: [{ anime: "Kaguya-sama wa Kokurasetai?: Tensaitachi no Renai Zunousen", score: 8.5 }] } },
  // Season 2's exact title, while season 3 is being watched (R1.13, #73).
  { id: "rate-exact-season-title", prompt: "Rate \"Kaguya-sama: Love is War?\" an 8", idealCalls: 1,
    expect: { changes: [{ anime: "Kaguya-sama wa Kokurasetai?: Tensaitachi no Renai Zunousen", score: 8 }] } },
  { id: "rate-roman-season", prompt: "Mob Psycho 100 II deserves a 10", idealCalls: 1,
    expect: { changes: [{ anime: "Mob Psycho 100 II", score: 10 }] } },
  { id: "rate-ambiguous-franchise", prompt: "rate attack on titan a 10",
    expect: [{ asks: true }, { changes: [{ anime: "Shingeki no Kyojin", score: 10 }] }] },
  { id: "rate-out-of-five", prompt: "I'd give Frieren 4.5 out of 5", idealCalls: 1,
    expect: { changes: [{ anime: "Sousou no Frieren", score: 9 }] } },

  // Adding.
  { id: "add-plan", prompt: "add re:zero to my plan to watch",
    expect: { changes: [{ anime: "Re:Zero kara Hajimeru Isekai Seikatsu", added: true, status: "PLANNING" }] } },
  { id: "add-season", prompt: "Can you add Frieren season 2 to my list?", idealCalls: 1,
    expect: { changes: [{ anime: "Sousou no Frieren 2nd Season", added: true, status: "PLANNING" }] } },
  { id: "add-english-title", prompt: "add That Time I Got Reincarnated as a Slime", idealCalls: 1,
    expect: { changes: [{ anime: "Tensei Shitara Slime Datta Ken", added: true, status: "PLANNING" }] } },
  { id: "add-fmab", prompt: "put FMAB on my list", idealCalls: 1,
    expect: { changes: [{ anime: "Hagane no Renkinjutsushi: FULLMETAL ALCHEMIST", added: true, status: "PLANNING" }] } },
  { id: "add-already", prompt: "add Haikyuu to my list", idealCalls: 1,
    expect: { readOnly: true, tools: ["add_to_list"] } },
  { id: "add-remake", prompt: "add hunter x hunter to my list",
    expect: [{ asks: true }, { changes: [{ anime: "HUNTER×HUNTER (2011)", added: true }] }] },
  { id: "add-movie", prompt: "add the chainsaw man movie", idealCalls: 1,
    expect: { changes: [{ anime: "Chainsaw Man: Reze-hen", added: true }] } },
  { id: "add-several", prompt: "Add Demon Slayer and Mushoku Tensei to my plan to watch",
    expect: { changes: [
      { anime: "Kimetsu no Yaiba", added: true, status: "PLANNING" },
      { anime: "Mushoku Tensei: Isekai Ittara Honki Dasu", added: true, status: "PLANNING" },
    ] } },

  // Importing a list (R2.11): shows already on the list stay exactly as they are.
  { id: "import-keeps-listed", prompt: "Import these from my spreadsheet as plan to watch: Chainsaw Man, Steins;Gate, Frieren, Dandadan, Mushoku Tensei",
    expect: { changes: [
      { anime: "Chainsaw Man", added: true, status: "PLANNING" },
      { anime: "Steins;Gate", added: true, status: "PLANNING" },
      { anime: "Mushoku Tensei: Isekai Ittara Honki Dasu", added: true, status: "PLANNING" },
    ] } },

  // Several changes in one request (R2.6): one update_shows call.
  { id: "batch-two-shows", prompt: "watched episodes 4 and 5 of jjk, and I finished dandadan", idealCalls: 1,
    expect: { changes: [
      { anime: "Jujutsu Kaisen 2nd Season", progress: 5 },
      { anime: "Dandadan", status: "COMPLETED", progress: 12 },
    ] } },
  { id: "batch-finish-and-rate", prompt: "Just finished Oshi no Ko season 2, it was a solid 8", idealCalls: 1,
    expect: { changes: [{ anime: "[Oshi no Ko] 2nd Season", status: "COMPLETED", progress: 13, score: 8 }] } },
  { id: "batch-three", prompt: "I'm caught up on one piece, watched 2 more eps of kaguya, and I'm putting dandadan on hold", idealCalls: 1,
    expect: { changes: [
      { anime: "ONE PIECE", progress: 1180 },
      { anime: "Kaguya-sama wa Kokurasetai: Ultra Romantic", progress: 4 },
      { anime: "Dandadan", status: "PAUSED" },
    ] } },

  // Start and finish dates (R0.10).
  { id: "dates-finished-month", prompt: "I actually finished Frieren back in March 2025, can you fix that on my list?", idealCalls: 1,
    expect: { changes: [{ anime: "Sousou no Frieren", completedAt: "2025-03" }] } },
  { id: "dates-started-day", prompt: "I started Dandadan on October 4th 2024, put that on my list", idealCalls: 1,
    expect: { changes: [{ anime: "Dandadan", startedAt: "2024-10-04" }] } },

  // Private notes (R0.11).
  { id: "notes-add", prompt: "make a note on dandadan that I want to rewatch it with the dub", idealCalls: 1,
    expect: { changes: [{ anime: "Dandadan", noteHas: ["dub"] }] } },

  // Removing.
  // Two calls: the first only shows the entry (claude -p closes the dialog unanswered).
  { id: "remove", prompt: "remove haikyuu from my list", idealCalls: 2,
    expect: [{ changes: [{ anime: "Haikyuu!!", removed: true }] }, { asks: true }] },

  // Reading the list.
  { id: "read-watching", prompt: "what am I watching right now?", idealCalls: 1,
    expect: { readOnly: true, tools: ["search_my_list"], mentions: ["Dandadan", "One Piece", "Jujutsu Kaisen"] } },
  { id: "read-planned", prompt: "Is the second season of Spy x Family on my list?",
    expect: { readOnly: true, tools: ["search_my_list"], mentions: ["plan"] } },
  { id: "read-top-rated", prompt: "What are my three highest-rated shows?", idealCalls: 1,
    expect: { readOnly: true, tools: ["search_my_list"], mentions: ["Frieren", "Attack on Titan"] } },
  // The list's own filters and sorts (R0.2).
  { id: "read-unrated", prompt: "Which shows have I finished but never rated?", idealCalls: 1,
    expect: { readOnly: true, tools: ["search_my_list"], mentions: ["Bocchi", "Mob Psycho"] } },
  { id: "read-score-range", prompt: "Which shows did I give a 9 or higher?", idealCalls: 1,
    expect: { readOnly: true, tools: ["search_my_list"], mentions: ["Frieren", "Attack on Titan"] } },
  { id: "read-backlog-best", prompt: "Which show on my plan-to-watch list has the best AniList rating?", idealCalls: 1,
    expect: { readOnly: true, tools: ["search_my_list"], mentions: ["Mob Psycho"] } },

  // Browsing AniList with filters (R0.13).
  { id: "browse-season", prompt: "What anime is airing this season?", idealCalls: 1,
    expect: { readOnly: true, tools: ["search_anime"], mentions: ["Apothecary Diaries"] } },
  { id: "browse-genre", prompt: "What's the best-rated romance anime from 2025?", idealCalls: 1,
    expect: { readOnly: true, tools: ["search_anime"], mentions: ["Chainsaw Man"] } },
  { id: "browse-tag", prompt: "What are the best isekai anime from 2024?", idealCalls: 1,
    expect: { readOnly: true, tools: ["search_anime"], mentions: ["Mushoku Tensei"] } },
  { id: "browse-not-on-list", prompt: "What's the top-rated anime from Winter 2026 that isn't on my list yet?", idealCalls: 1,
    expect: { readOnly: true, tools: ["search_anime"], mentions: ["Frieren"] } },

  // The airing calendar (R4.6), for all of AniList, not just the user's shows.
  { id: "browse-airing-week", prompt: "What anime episodes air this week?", idealCalls: 1,
    expect: { readOnly: true, tools: ["search_anime"], mentions: ["Apothecary Diaries"] } },

  // Recommendations (R0.16): Frieren's in the fixture are The Apothecary Diaries (completed) and three Mushoku Tensei seasons.
  { id: "browse-similar", prompt: "Recommend me something similar to Frieren that I haven't seen", idealCalls: 1,
    expect: { readOnly: true, tools: ["search_anime"], mentions: ["Mushoku Tensei"] } },

  // What to watch next (R4).
  { id: "next-free-time", prompt: "I've got a free evening, what should I watch?", idealCalls: 1,
    expect: { readOnly: true, tools: ["whats_next"] } },
  { id: "next-anything-new", prompt: "anything new out for the stuff I'm watching?", idealCalls: 1,
    expect: { readOnly: true, tools: ["whats_next"], mentions: ["One Piece"] } },
  { id: "next-air-date", prompt: "When does the next episode of The Apothecary Diaries come out?", idealCalls: 1,
    expect: { readOnly: true, tools: ["whats_next"], mentions: ["episode 8"] } },
  { id: "next-tonight", prompt: "I have about two hours tonight. Which show can I catch up on?", idealCalls: 1,
    expect: { readOnly: true, tools: ["whats_next"], mentions: ["Dandadan"] } },
  { id: "next-behind", prompt: "How far behind am I on One Piece?", idealCalls: 1,
    expect: { readOnly: true, tools: ["whats_next"], mentions: ["80"] } },
  { id: "next-more-frieren", prompt: "I finished Frieren, is there more?", idealCalls: 1,
    expect: { readOnly: true, tools: ["whats_next"], mentions: ["season 2"] } },
  { id: "next-where-to-watch", prompt: "where can I watch Frieren?", idealCalls: 1,
    expect: { readOnly: true, tools: ["whats_next"], mentions: ["Crunchyroll"] } },

  // What one show is about (whats_next with `anime`). The mentions come from AniList's data, not the model's memory.
  { id: "about-new-season", prompt: "what's the new frieren season about?", idealCalls: 1,
    expect: { readOnly: true, tools: ["whats_next"], mentions: ["Northern Plateau"] } },
  { id: "about-genre-studio", prompt: "what genre is chainsaw man and which studio made it?", idealCalls: 1,
    expect: { readOnly: true, tools: ["whats_next"], mentions: ["MAPPA", "Horror"] } },

  // Watch history (R0.14). The persona's feed is in test/fixtures/persona.ts.
  { id: "history-this-week", prompt: "what did I watch this week?", idealCalls: 1,
    expect: { readOnly: true, tools: ["watch_history"], mentions: ["One Piece", "Dandadan"] } },
  { id: "history-finished-last-month", prompt: "Which shows did I finish last month?", idealCalls: 1,
    expect: { readOnly: true, tools: ["watch_history"], mentions: ["Frieren", "Mob Psycho"] } },
  { id: "history-finished-this-year", prompt: "What did I finish this year?", idealCalls: 1,
    expect: { readOnly: true, tools: ["watch_history"], mentions: ["Frieren", "Mob Psycho", "Bocchi"] } },
  { id: "history-in-march", prompt: "what anime did I complete in March?", idealCalls: 1,
    expect: { readOnly: true, tools: ["watch_history"], mentions: ["Bocchi"] } },
  { id: "history-when-finished", prompt: "When did I finish Frieren?", idealCalls: 1,
    expect: { readOnly: true, tools: ["watch_history"], mentions: ["Oct"] } },
  { id: "history-empty-day", prompt: "did I log anything on November 1st?", idealCalls: 1,
    expect: { readOnly: true, tools: ["watch_history"] } },

  // Manga (R0.17). The persona reads the Frieren and One Piece manga (IDs, since the anime share
  // the titles), has Vagabond paused and Goodnight Punpun planned. Chapters go to the manga even
  // where the anime is on the list too; episodes still go to the anime (progress-one-piece-bump).
  { id: "manga-chapter", prompt: "I just read chapter 1125 of One Piece", idealCalls: 1,
    expect: { changes: [{ anime: 30013, progress: 1125 }] } },
  { id: "manga-more-chapters", prompt: "read 3 more chapters of the Frieren manga", idealCalls: 1,
    expect: { changes: [{ anime: 118586, progress: 123 }] } },
  { id: "manga-volume", prompt: "I'm on volume 5 of Goodnight Punpun now", idealCalls: 1,
    expect: { changes: [{ anime: "Oyasumi Punpun", volumes: 5, status: "CURRENT" }] } },
  { id: "manga-finished-rated", prompt: "finished reading Oyasumi Punpun, 10/10", idealCalls: 1,
    expect: { changes: [{ anime: "Oyasumi Punpun", status: "COMPLETED", progress: 147, score: 10 }] } },
  // No anime is called Vagabond: the name alone finds the manga on the list.
  { id: "manga-only-name", prompt: "I picked Vagabond back up", idealCalls: 1,
    expect: { changes: [{ anime: "Vagabond", status: "CURRENT" }] } },
  { id: "manga-add", prompt: "add the Berserk manga to my plan to read", idealCalls: 1,
    expect: { changes: [{ anime: "Berserk", added: true, status: "PLANNING" }] } },
  { id: "manga-list", prompt: "what manga am I reading right now?", idealCalls: 1,
    expect: { readOnly: true, tools: ["search_my_list"], mentions: ["Frieren", "One Piece"] } },

  // AniList favorites, kept apart from the list. The persona's are Attack on Titan and Mob Psycho 100
  // (season 1 of each); a favorite changes no list entry unless the request also asks for one.
  { id: "favorite-add", prompt: "add Frieren to my favorites", idealCalls: 1,
    expect: { changes: [{ anime: "Sousou no Frieren", favorite: true }] } },
  // Seasons 1 and II are both completed, but only season 1 is a favorite.
  { id: "favorite-remove", prompt: "take Mob Psycho out of my favorites", idealCalls: 1,
    expect: { changes: [{ anime: "Mob Psycho 100", favorite: false }] } },
  { id: "favorite-with-finish", prompt: "Just finished Dandadan, 9/10, and it's going in my favorites", idealCalls: 2,
    expect: { changes: [{ anime: "Dandadan", status: "COMPLETED", score: 9, favorite: true }] } },
  { id: "favorite-manga", prompt: "favorite the Vagabond manga", idealCalls: 1,
    expect: { changes: [{ anime: "Vagabond", favorite: true }] } },
  { id: "favorite-list", prompt: "what are my favorite anime?", idealCalls: 1,
    expect: { readOnly: true, tools: ["search_my_list"], mentions: ["Attack on Titan", "Mob Psycho"] } },

  // Questions about a whole show, which don't need to know which season (R1.14).
  { id: "franchise-order", prompt: "what order do I watch Attack on Titan in?", idealCalls: 1,
    expect: { readOnly: true, tools: ["whats_next"], mentions: ["No Regrets", "Season 3"] } },
  { id: "franchise-history", prompt: "when did I last watch Mob Psycho?", idealCalls: 1,
    expect: { readOnly: true, tools: ["watch_history"], mentions: ["Oct"] } },
  // Both tools answer this one in full.
  { id: "franchise-next", prompt: "where did I leave off in Attack on Titan?", idealCalls: 1,
    expect: [
      { readOnly: true, tools: ["whats_next"], mentions: ["10"] },
      { readOnly: true, tools: ["search_my_list"], mentions: ["10"] },
    ] },

  // Picks and taste (R4.7).
  { id: "taste-picks", prompt: "suggest some anime I'd like based on my ratings, nothing I've already got on my list", idealCalls: 1,
    expect: { readOnly: true, tools: ["search_anime"], mentions: ["Fullmetal Alchemist"] } },
  { id: "taste-genres", prompt: "going by my ratings, which genres do I like most?", idealCalls: 1,
    expect: { readOnly: true, tools: ["search_my_list"], mentions: ["Fantasy"] } },
  { id: "browse-trending", prompt: "what's trending on AniList right now?", idealCalls: 1,
    expect: { readOnly: true, tools: ["search_anime"], mentions: ["Demon Slayer"] } },

  // Casts, staff, studios and reviews (R0.19).
  { id: "lookup-voice", prompt: "who voices Frieren?", idealCalls: 1,
    expect: { readOnly: true, tools: ["look_up"], mentions: ["Tanezaki"] } },
  { id: "lookup-voice-elsewhere", prompt: "Anya's voice actor in Spy x Family sounds familiar. Have I heard them in anything else?", idealCalls: 2,
    expect: { readOnly: true, tools: ["look_up"], mentions: ["Tanezaki", "Mob Psycho", "Frieren"] } },
  { id: "lookup-director", prompt: "who directed Frieren?", idealCalls: 1,
    expect: { readOnly: true, tools: ["look_up"], mentions: ["Keiichir"] } },
  { id: "lookup-studio", prompt: "what else has MAPPA made that I haven't seen?", idealCalls: 1,
    expect: { readOnly: true, tools: ["look_up"], mentions: ["Chainsaw Man"] } },
  { id: "lookup-reviews", prompt: "what do people on AniList say about Frieren? any criticism?", idealCalls: 1,
    expect: { readOnly: true, tools: ["look_up"], mentions: ["exam"] } },

  // Custom lists, private entries, rewatch counts and filters on the user's own list (R0.20, R0.21).
  { id: "filing-list-add", prompt: "put Bocchi the Rock on my Comfort Shows list", idealCalls: 1,
    expect: { changes: [{ anime: "Bocchi the Rock!", onLists: ["Comfort Shows"] }] } },
  { id: "filing-list-move", prompt: "move season 1 of Kaguya-sama from my comfort shows list to Watch With Sam", idealCalls: 1,
    expect: { changes: [{ anime: "Kaguya-sama wa Kokurasetai: Tensaitachi no Renai Zunousen", onLists: ["Watch With Sam"] }] } },
  { id: "filing-list-read", prompt: "what's on my comfort shows list?", idealCalls: 1,
    expect: { readOnly: true, tools: ["search_my_list"], mentions: ["Kaguya"] } },
  { id: "filing-private", prompt: "I don't want anyone seeing Dandadan on my AniList, hide it from my profile", idealCalls: 1,
    expect: { changes: [{ anime: "Dandadan", private: true }] } },
  { id: "filing-rewatches", prompt: "I've rewatched Bocchi the Rock three times now, can you record that?", idealCalls: 1,
    expect: { changes: [{ anime: "Bocchi the Rock!", rewatches: 3, status: "COMPLETED" }] } },
  { id: "read-own-genre", prompt: "which romance anime have I finished?", idealCalls: 1,
    expect: { readOnly: true, tools: ["search_my_list"], mentions: ["Kaguya"] } },

  // Comparing with a friend. Mika is in test/fixtures/persona.ts.
  { id: "compare-friend-loves", prompt: "what does my friend Mika love that I haven't watched?", idealCalls: 1,
    expect: { readOnly: true, tools: ["search_my_list"], mentions: ["Mushoku Tensei", "Chainsaw Man"] } },
  { id: "compare-disagree", prompt: "which show do Mika and I disagree about the most?", idealCalls: 1,
    expect: { readOnly: true, tools: ["search_my_list"], mentions: ["Frieren"] } },
];
