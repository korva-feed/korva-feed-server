/**
 * The player-career reader, checked without the network.
 *
 * The fixtures are the real infobox shapes: Salah Mohsen's career ends at Al Masry,
 * Bencharki's article states two fees in prose, and Ahmed Atef's table ends at ZED -
 * the case where the article does not confirm the club we hold, so the career must be
 * withheld rather than printed against a different club.
 *
 * Run: node scripts/test-wiki-career.mjs
 */
import assert from 'node:assert/strict';
import { parseCareer, parseFees, moneyIn, endsAtClub, careerFor, careerNote, forgetCareer } from '../server/wiki-career.mjs';

const SALAH = `{{Infobox football biography
| name = Salah Mohsen
| years1 = 2016–2018 | clubs1 = [[ENPPI Club|ENPPI]] | caps1 = 34 | goals1 = 7
| years2 = 2018–2024 | clubs2 = [[Al Ahly SC|Al Ahly]] | caps2 = 60 | goals2 = 12
| years3 = 2019–2020 | clubs3 = → [[Smouha SC|Smouha]] (loan) | caps3 = 12 | goals3 = 3
| years4 = 2022–2023 | clubs4 = → [[Ceramica Cleopatra FC|Ceramica]] (loan) | caps4 = 9 | goals4 = 1
| years5 = 2024– | clubs5 = [[Al Masry SC|Al Masry]] | caps5 = 20 | goals5 = 7
}}
Salah Mohsen is an Egyptian footballer.`;

const BENCHARKI = `{{Infobox football biography
| name = Achraf Bencharki
| years1 = 2014–2016 | clubs1 = [[MAS Fez]]
| years2 = 2016–2017 | clubs2 = [[Wydad AC]]
| years3 = 2018–2019 | clubs3 = [[Al-Hilal FC|Al-Hilal]]
| years4 = 2025– | clubs4 = [[Al Ahly SC|Al Ahly]]
}}
In 2016, he moved to [[Wydad AC|Wydad Casablanca]] for a reported transfer fee of 300 million [[Moroccan dirham]].
In January 2018, Bencharki joined [[Al-Hilal FC|Al-Hilal]] for a $9&nbsp;million transfer fee.
The 2018 move made him the most expensive signing of the window.`;

const ATEF = `{{Infobox football biography
| name = Ahmed Atef
| years1 = 2022– | clubs1 = [[Pyramids FC]]
| years2 = 2022–2023 | clubs2 = → [[Al Mokawloon Al Arab SC|Mokawloon]] (loan)
| years3 = 2023–2024 | clubs3 = → [[ZED FC|ZED]] (loan)
}}
Ahmed Atef is an Egyptian footballer.`;

// --- the parser reads years, clubs and loans, and ignores youth rows
const salah = parseCareer(SALAH);
assert.equal(salah.length, 5, 'five senior rows');
assert.equal(salah[0].club.en, 'ENPPI Club');
assert.equal(salah[0].club.display, 'ENPPI');
assert.equal(salah[0].from, '2016');
assert.equal(salah[0].to, '2018');
assert.equal(salah[1].club.en, 'Al Ahly SC');
assert.equal(salah[2].loan, true, 'the arrow marks a loan');
assert.equal(salah[4].to, null, 'an open-ended row has no end year');

// --- the identity gate: the last senior row decides
assert.equal(endsAtClub(salah, 'Al Masry SC'), true);
assert.equal(endsAtClub(salah, 'Ceramica Cleopatra FC'), false, 'a club he left is not where he is');
assert.equal(endsAtClub(parseCareer(ATEF), 'ZED FC'), false, 'the last row is a loan, so it cannot confirm a club');
assert.equal(endsAtClub(parseCareer(ATEF), 'Pyramids FC'), true);

// --- money, in the shapes articles write it
assert.deepEqual(moneyIn('for a $9&nbsp;million transfer fee'), { amount: 9_000_000, currency: 'USD', text: '$9 million' });
assert.equal(moneyIn('a reported fee of 300 million dirham').currency, 'MAD');
assert.equal(moneyIn('no money here'), null, 'a sentence with no amount yields nothing');

// --- fees are tied to the row whose club and year the sentence names
const bencharki = parseCareer(BENCHARKI);
const fees = parseFees(BENCHARKI, bencharki);
assert.equal(fees.length, 2, 'two stated fees');
assert.equal(fees[0].entry.club.en, 'Wydad AC');
assert.equal(fees[0].fee.amount, 300_000_000);
assert.equal(fees[0].fee.currency, 'MAD');
assert.equal(fees[1].entry.club.en, 'Al-Hilal FC');
assert.equal(fees[1].fee.amount, 9_000_000);

// --- a sentence that names no club of ours is not attached to a row
const loose = parseFees('They paid a fee of €4 million in 2018.', bencharki);
assert.equal(loose.length, 0, 'an unattached fee is dropped, not guessed');

// --- end to end with a stubbed wiki
const stub = (body) => async (url) => ({
  ok: true,
  status: 200,
  json: async () => ({
    query: {
      pages: [{
        title: 'Salah Mohsen',
        revisions: [{ revid: 1234, slots: { main: { content: body } } }],
      }],
    },
  }),
});
forgetCareer();
const good = await careerFor({
  enName: 'Salah Mohsen',
  currentClubEn: 'Al Masry SC',
  clubArabic: async (en) => (en === 'ENPPI Club' ? 'نادي إنبي' : null),
  fetchImpl: stub(SALAH),
});
assert.ok(good.career, 'a confirmed career is returned');
assert.equal(good.career.entries[4].club.ar, null, 'an unresolved Arabic name is left empty, never invented');
assert.equal(good.career.entries[4].club.display, 'Al Masry');
assert.equal(good.career.entries[0].club.ar, 'نادي إنبي');
assert.equal(good.career.source.licence, 'CC BY-SA 4.0');
assert.equal(good.career.source.revision, 1234);
assert.equal(good.career.transfers.length, 4, 'one transfer per move');
assert.equal(good.career.transfers[0].fee, null, 'no stated fee means null, never a guess');
assert.equal(good.career.transfers[1].loan, true);

// --- the same article against the wrong club is withheld
forgetCareer();
const wrong = await careerFor({
  enName: 'Salah Mohsen',
  currentClubEn: 'ZED FC',
  clubArabic: async () => null,
  fetchImpl: stub(SALAH),
});
assert.equal(wrong.career, null);
assert.equal(wrong.reason, 'unconfirmed-club');
assert.match(careerNote(wrong.reason).ar, /مفيش/);

console.log('wiki-career: all checks passed');
