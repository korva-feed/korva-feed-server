/**
 * The Egyptian league's top scorers, from FilGoal's own scorers page.
 *
 * No free API carries this list: GOAL owns it and refuses us for hours at a time,
 * and ESPN has no Egyptian competition at all. FilGoal publishes it as a server
 * rendered page, and its robots.txt allows these pages, so the page is read as it
 * is served - one request, no rendering, no scripts.
 *
 * The page's own row markup is the contract: each row is a .fg_rw holding the
 * player's name and club in one cell and two numbers beside it. The parser is
 * deliberately strict - a row that does not yield a name and a goal count is
 * dropped rather than guessed - and the caller keeps the last list it read, so a
 * change in their markup shows as a stale list, not as zeros.
 *
 * Their photographs are not used: those are their images, not freely licensed
 * ones, and a face is not worth a licensing problem.
 */
const PAGE = 'https://www.filgoal.com/championships/1667/scorers/';

const UA = 'korva-feed/1.0 (football feed; one request every six hours)';

const strip = (s) => String(s ?? '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

export async function fetchFilgoalEgyptScorers({ fetchImpl = fetch, limit = 20 } = {}) {
  const res = await fetchImpl(PAGE, { headers: { 'user-agent': UA, accept: 'text/html' } });
  if (!res.ok) throw new Error(`filgoal ${res.status}`);
  const html = await res.text();
  // Anchor on the heading rather than on a class attribute: the markup around it
  // has changed spelling once already, and the heading is what says this is the
  // scorers table.
  const start = html.indexOf('قائمة الهدافين');
  const body = start >= 0 ? html.slice(start) : '';
  if (!body) throw new Error('filgoal: scorers table not found');
  // Two layouts are served depending on the user agent: a table of .fg_rw rows and
  // a list of <li> rows. Both put the player's own link, the club's link and then
  // the numbers in the same order, so the parser reads the links rather than the
  // class names, which is the part that changes.
  const chunks = body.split(/<li[ >]|<div class="fg_rw">/).slice(1);
  const out = [];
  for (const chunk of chunks) {
    const person = /href="[^"]*\/players\/(\d+)\/[^"]*"[^>]*>([^<]+)<\/a>/.exec(chunk)
      ?? /<b>([^<]+)<\/b>\s*([^<]*)/.exec(chunk);
    const playerId = /\/players\/(\d+)\//.exec(chunk)?.[1] ?? null;
    const nameFromAnchor = /href="[^"]*\/players\/\d+\/[^"]*"[^>]*>\s*([^<]+?)\s*<\/a>/.exec(chunk)?.[1] ?? null;
    const club = /href="[^"]*\/teams\/\d+\/[^"]*"[^>]*>\s*([^<]+?)\s*<\/a>/.exec(chunk)?.[1] ?? null;
    const bold = /<b>([^<]+)<\/b>\s*([^<]*)/.exec(chunk);
    const name = strip(nameFromAnchor ?? bold?.[1] ?? '');
    const clubName = strip(club ?? bold?.[2] ?? '');
    if (!name || /الإسم|الاسم/.test(name)) continue;
    // The numbers after the links: goals first, then matches.
    const numbers = [...chunk.replace(/<a[\s\S]*?<\/a>/g, ' ').matchAll(/>\s*(\d{1,3})\s*</g)].map((m) => Number(m[1]));
    if (!numbers.length) continue;
    out.push({ name, club: clubName, goals: numbers[0], apps: numbers[1] ?? null, filgoalPersonId: playerId ?? person?.[1] ?? null });
  }
  if (!out.length) throw new Error('filgoal: no rows parsed');
  return out.slice(0, limit);
}
