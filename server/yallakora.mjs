/**
 * The Egyptian league's full scorers list, from Yalla Kora.
 *
 * FilGoal publishes only the top four; Yalla Kora publishes the whole list on one
 * page (157 rows when this was written). Its robots.txt ends with `Allow: /` and
 * disallows only search, login and internal paths, none of which this page is.
 *
 * The page is read once every six hours and the result stored, so the site sees
 * four requests a day at most and a change in its markup leaves the last good list
 * in place. Rows whose name or goals cannot be read are dropped rather than
 * guessed, and their photographs are not used - those are their images.
 */
const UA = 'korva-feed/1.0 (football feed; one request every six hours)';
const PAGE = 'https://www.yallakora.com/tour-scorers/160/%D9%87%D8%AF%D8%A7%D9%81%D9%8A%D9%86-%D8%A7%D9%84%D8%AF%D9%88%D8%B1%D9%8A-%D8%A7%D9%84%D9%85%D8%B5%D8%B1%D9%8A';

const strip = (s) => String(s ?? '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const unescape = (s) => String(s ?? '')
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

export async function fetchYallaKoraEgyptScorers({ fetchImpl = fetch, limit = 20 } = {}) {
  const res = await fetchImpl(PAGE, { headers: { 'user-agent': UA, accept: 'text/html' } });
  if (!res.ok) throw new Error(`yallakora ${res.status}`);
  const html = await res.text();
  const rows = html.split('<div class="wRow item').slice(1);
  if (!rows.length) throw new Error('yallakora: no rows in the page');
  const out = [];
  for (const row of rows) {
    const name = /class="item team player">\s*<a title="([^"]+)"/.exec(row)?.[1] ?? null;
    const club = /class="teamMob"[^>]*title="([^"]+)"|title="([^"]+)"[^>]*class="teamMob"/.exec(row);
    const goals = /<div class="item dtls">\s*(\d+)\s*<\/div>/.exec(row)?.[1] ?? null;
    const playerId = /\/player\/(\d+)\//.exec(row)?.[1] ?? null;
    if (!name || goals === null) continue;
    out.push({
      name: unescape(strip(name)),
      club: unescape(strip(club?.[1] ?? club?.[2] ?? '')),
      goals: Number(goals),
      apps: null,
      yallakoraPlayerId: playerId,
    });
  }
  if (!out.length) throw new Error('yallakora: no rows parsed');
  return out.slice(0, limit);
}
