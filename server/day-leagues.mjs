/**
 * Which competitions make up a day, and in what order.
 *
 * The home day view is one list across competitions, so the list has to be
 * chosen, not discovered: every extra competition is another vendor call per
 * cache window, and a group that never fills is worse than a competition that
 * never appears. This file is that choice, with the reason each one is in or
 * out, so it can be argued with instead of guessed at.
 *
 * The rule held throughout: a competition appears only if the server can
 * actually reach it, it has a real Arabic name and a real competition logo, and
 * it is not one of the ambiguous English-only catalogue rows. Anything else
 * simply does not appear - the app never draws a header with nothing under it.
 *
 * Verified against the live server on 21 Dec 2026 by asking /api/league for
 * each competition and counting its fixtures.
 *
 * IN (11 extras, after Egypt, Saudi and the big five - 18 competitions a day):
 *   كأس مصر, دوري الدرجة الثانية أ, Championship, Turkish, Greek, Belgian,
 *   Dutch, Portuguese, Danish, Polish, Croatian.
 *
 * OUT, and why:
 *   - King's Cup, Copa del Rey, Coppa Italia, DFB Pokal, Coupe de France,
 *     FA Cup, Carabao Cup: not in the catalogue at all, so there is no id to
 *     fetch. They can be added the day a provider carries them.
 *   - كأس سوبر مصر: reachable but the vendor returns zero fixtures.
 *   - كأس رابطة مصر: reachable, but the catalogue row has no logo, and a
 *     letter badge next to real crests reads as a broken card.
 *   - LaLiga2, Serie B, 2. Bundesliga, Ligue 2: reachable, trimmed by the cap -
 *     the second tiers go first when the day is too wide. Championship and the
 *     Egyptian second division stay because they are the two second tiers the
 *     reference day screen showed.
 *   - Scottish (Premiership) and Swiss (Super League): only the ambiguous
 *     English-only catalogue rows, no Arabic name.
 *   - Austrian Bundesliga: its row's Arabic name says "الدوري الألماني"
 *     (German), and Brazilian Serie A's says "الدوري الإيطالي" (Italian). A
 *     wrong Arabic name is worse than no competition.
 *   - Norwegian, Swedish, MLS, Argentine, Chilean, Colombian, Japanese, Korean:
 *     /api/league returns 502 for them right now - the provider does not serve
 *     them. They are dropped rather than shown empty.
 *   - Serbian, Ukrainian, Russian, Emirati: not in the catalogue.
 */

import { DAY_ORDER } from './dayfeed.mjs';

/** Total competitions in a day, fixed seven included. */
export const DAY_LEAGUE_CAP = 18;

/** The fixed part of the day: Egypt, Saudi, the big five, in this order. */
export const DAY_FIXED = ['egy', 'ksa', 'pl', 'pd', 'sa', 'bl1', 'fl1'];

/**
 * Extras, in the order they should sit under the big five. `vendorId` is the
 * provider id from /api/leagues; the names and logos come from that catalogue
 * row, so a competition is never shown with a made-up name or badge.
 */
export const DAY_LEAGUES_DEFAULT = [
  {
    provider: 'goalapi',
    vendorId: 'cmr77dwd000isrx066z98kmq5',
    name: { ar: 'كأس مصر', en: 'Egypt Cup' },
    country: { ar: 'مصر', en: 'Egypt' },
    logoUrl: 'https://media.goal-api.com/badges/logo_leagues/508_cup.png',
  },
  {
    provider: 'goalapi',
    vendorId: 'cmr77dwd000iurx06wwusub10',
    name: { ar: 'دوري الدرجة الثانية أ', en: 'Second Division A' },
    country: { ar: 'مصر', en: 'Egypt' },
    logoUrl: 'https://media.goal-api.com/badges/logo_leagues/701_second-division-a.png',
  },
  {
    provider: 'pitchapi',
    vendorId: 'l_4DWyTT',
    name: { ar: 'دوري البطولة الإنجليزية', en: 'Championship' },
    country: { ar: 'إنجلترا', en: 'England' },
    logoUrl: 'https://cdn.pitchapi.dev/images/leagues/34bf3a6db2bfe574206f0626e3a0379c0444c577e394d2d4ba728dbc9b474127.webp',
  },
  {
    provider: 'pitchapi',
    vendorId: 'l_0S1uaf',
    name: { ar: 'الدوري التركي', en: 'Super Lig' },
    country: { ar: 'تركيا', en: 'Turkey' },
    logoUrl: 'https://cdn.pitchapi.dev/images/leagues/d5970027bace5c4d9d323de8cb7d4d10359bfeccc0f38cb85c353c3373a79325.webp',
  },
  {
    provider: 'pitchapi',
    vendorId: 'l_3xwVF2',
    name: { ar: 'الدوري اليوناني', en: 'Super League 1' },
    country: { ar: 'اليونان', en: 'Greece' },
    logoUrl: 'https://cdn.pitchapi.dev/images/leagues/aa6a914490792f6f8c2e59184934e3b1913f63d8becaa4a50c8a4e32c297eaf2.webp',
  },
  {
    provider: 'pitchapi',
    vendorId: 'l_2L6d1F',
    name: { ar: 'الدوري البلجيكي', en: 'First Division A' },
    country: { ar: 'بلجيكا', en: 'Belgium' },
    logoUrl: 'https://cdn.pitchapi.dev/images/leagues/4e1b52473f2533fc6ee7ab9cc8c4f75bea3a214ad590a0153937427ec835f554.webp',
  },
  {
    provider: 'pitchapi',
    vendorId: 'l_4H43wr',
    name: { ar: 'الدوري الهولندي', en: 'Eredivisie' },
    country: { ar: 'هولندا', en: 'Netherlands' },
    logoUrl: 'https://cdn.pitchapi.dev/images/leagues/cd4ca82beee5e39109d10d15ddc619df0948f8cb4af588820111ec4e210db9b3.webp',
  },
  {
    provider: 'pitchapi',
    vendorId: 'l_4QexZg',
    name: { ar: 'الدوري البرتغالي', en: 'Liga Portugal' },
    country: { ar: 'البرتغال', en: 'Portugal' },
    logoUrl: 'https://cdn.pitchapi.dev/images/leagues/77c078948ff67bf4bf3b7f156f4dbbd4c46d6eb043a3563098a11b432aa39117.webp',
  },
  {
    provider: 'pitchapi',
    vendorId: 'l_49Zmno',
    name: { ar: 'الدوري الدنماركي', en: 'Superligaen' },
    country: { ar: 'الدنمارك', en: 'Denmark' },
    logoUrl: 'https://cdn.pitchapi.dev/images/leagues/5c273f66850d887ea9dade57eab4c8d9fa99c6cf67c2ca4b6e05874d5f605397.webp',
  },
  {
    provider: 'pitchapi',
    vendorId: 'l_214sqK',
    name: { ar: 'الدوري البولندي', en: 'Ekstraklasa' },
    country: { ar: 'بولندا', en: 'Poland' },
    logoUrl: 'https://cdn.pitchapi.dev/images/leagues/2289755df60e9dd84b250dab0fe6d1927b7c92f7ad81e1b311c633b8e234af22.webp',
  },
  {
    provider: 'pitchapi',
    vendorId: 'l_2tFk9k',
    name: { ar: 'الدوري الكرواتي', en: 'HNL' },
    country: { ar: 'كرواتيا', en: 'Croatia' },
    logoUrl: 'https://cdn.pitchapi.dev/images/leagues/4465aea105839a24f2d53ead9c53bda99ad9ac5ef046d92dd47db55804698e1a.webp',
  },
];

/** Extras allowed once the fixed seven are counted. */
export const DAY_EXTRA_CAP = DAY_LEAGUE_CAP - DAY_FIXED.length;

/** The configured extras, trimmed to the cap. */
export function dayLeagues(list = DAY_LEAGUES_DEFAULT) {
  return list.slice(0, DAY_EXTRA_CAP);
}

/**
 * Display order for the day assembler: Egypt, Saudi, the big five, then the
 * extras exactly as listed above. The extras are named by vendor id, which is
 * what their parts carry once a provider prefixes it (`pa-l_4DWyTT`); the
 * assembler strips the prefix before matching.
 */
export function dayPriority(list = DAY_LEAGUES_DEFAULT) {
  return [...DAY_ORDER, ...dayLeagues(list).map((l) => l.vendorId)];
}
