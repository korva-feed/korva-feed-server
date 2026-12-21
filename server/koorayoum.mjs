/**
 * koorayoum.com: the Arabic source for the Egypt Cup and the Saudi King's Cup.
 *
 * Not wired yet. The fixture list there is server-rendered HTML (no JSON), so
 * it needs its own parser, and it is deliberately last in the build order: the
 * ESPN cups come first and end to end.
 */
export async function koorayoumCupBody() {
  throw new Error('koorayoum cup source is not wired yet');
}
