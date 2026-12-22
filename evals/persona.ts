/** The list every eval starts from, in a fake AniList. */
import { CUSTOM_LISTS, HISTORY, MANGA_PERSONA, MIKA, ON_COMFORT_SHOWS, PERSONA, PERSONA_FAVORITES } from "../test/fixtures/persona";
import { FakeAniList, findMedia } from "../test/support/fake-anilist";

/** The fixture's airing schedule was captured on 2026-11-17; evals keep the clock there. */
export const NOW = Date.parse("2026-11-17T12:00:00Z");

export function personaFake(): FakeAniList {
  const fake = new FakeAniList("POINT_10_DECIMAL", "tester").seed([...PERSONA, ...MANGA_PERSONA]).seedActivity(HISTORY).seedFavorites(PERSONA_FAVORITES).seedFriend("Mika", MIKA);
  fake.customLists = structuredClone(CUSTOM_LISTS);
  fake.entries.get(findMedia(ON_COMFORT_SHOWS).id)!.customLists = ["Comfort Shows"];
  fake.clock = () => NOW;
  return fake;
}
