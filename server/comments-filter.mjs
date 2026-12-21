/**
 * The profanity filter: Arabic and English, two tiers.
 *
 *   block  - refused. Sexual terms, slurs, threats. The comment is not stored.
 *   mask   - stored with the word starred out. The everyday insults of a
 *            football crowd, which are worth softening and not worth refusing:
 *            refusing them would turn a lively thread into an empty one.
 *
 * Matching runs two passes because people evade filters in two different ways:
 *
 *   1. token pass  - the text split into words, each word normalized and
 *                    compared whole. Catches a plain word, and never catches it
 *                    inside a longer one: "نيك" is a word, "نيكولاس" is a name.
 *   2. squash pass - every non-letter removed, so spacing and dots cannot hide
 *                    a word ("ش ر م و ط", "ش.ر.م.و.ط"), repeated letters folded
 *                    to one, and the Arabic chat digits mapped back to the
 *                    letters they stand for (3=ع, 7=ح, 5=خ, 2=ء, 6=ط, 9=ص,
 *                    4=غ). Only terms of four letters or more take part, so a
 *                    short word cannot match inside an innocent long one.
 *
 * The lists are data. They live here so Ahmed, or whoever he asks, can add a
 * word without reading any of the logic above.
 */
const BLOCK_AR = [
  'شرموط', 'شرموطة', 'شراميط', 'عرص', 'عرصة', 'معرص', 'قحبة', 'قحب', 'عاهرة', 'عاهرات',
  'زانية', 'زاني', 'نيك', 'نياك', 'متناك', 'ينيك', 'انيك', 'منيك', 'خول', 'خولات',
  'لوطي', 'لواط', 'طيز', 'طيزك',
  'اقتلك', 'هقتلك', 'اموتك', 'هموتك', 'اقطعك', 'اهدر دمك',
];

const MASK_AR = [
  'كلب', 'كلبة', 'كلاب', 'حمار', 'حمارة', 'حمير', 'غبي', 'غبية', 'أغبياء',
  'شاذ', 'شواذ',
  'اهبل', 'هبلة', 'حقير', 'حقيرة', 'وسخ', 'وسخة', 'زبالة', 'تافه', 'تافهة',
  'خنزير', 'خنزيرة', 'معفن', 'فاشل', 'فاشلة', 'جبان', 'جبانة', 'قذر', 'قذرة',
];

const BLOCK_EN = [
  'faggot', 'fagot', 'nigger', 'nigga', 'cunt', 'whore', 'slut', 'rape', 'rapist',
  'kill yourself', 'kys', 'retard', 'tranny',
];

const MASK_EN = [
  'fuck', 'fucking', 'fucked', 'shit', 'shitty', 'bitch', 'asshole', 'bastard',
  'dick', 'prick', 'motherfucker', 'wanker', 'twat', 'idiot', 'moron',
];

/** Arabic folding: what a reader sees as the same word must compare as one. */
export function foldArabic(input) {
  return String(input ?? '')
    .normalize('NFKC')
    // harakat, Quranic marks, superscript alef, and the tatweel that stretches
    // a word across the screen
    .replace(/[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/[ىي]/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/ة/g, 'ه')
    .toLowerCase();
}

const AR_LETTER = /\p{Script=Arabic}/u;

/** Arabic text with everything that is not a letter removed, digits mapped. */
function squashArabic(input) {
  return foldArabic(input)
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .replace(/3/g, 'ع')
    .replace(/7/g, 'ح')
    .replace(/5/g, 'خ')
    .replace(/2/g, 'ء')
    .replace(/6/g, 'ط')
    .replace(/9/g, 'ص')
    .replace(/4/g, 'غ')
    .replace(/(.)\1{2,}/gu, '$1');
}

/** Latin text, lowercased, leetspeak undone, everything but letters removed. */
function squashLatin(input) {
  return String(input ?? '')
    .toLowerCase()
    .replace(/[0@]/g, 'o')
    .replace(/1|!/g, 'i')
    .replace(/3/g, 'e')
    .replace(/4/g, 'a')
    .replace(/5|\$/g, 's')
    .replace(/7/g, 't')
    .replace(/[^a-z]+/g, '')
    .replace(/(.)\1{2,}/g, '$1');
}

const prepare = (words) => words.map((raw) => {
  const arabic = AR_LETTER.test(raw);
  const folded = arabic ? foldArabic(raw).trim() : raw.toLowerCase().trim();
  const squashed = arabic ? squashArabic(raw) : squashLatin(raw);
  return { raw, folded, squashed, arabic };
});

const BLOCK = [...prepare(BLOCK_AR), ...prepare(BLOCK_EN)];
const MASK = [...prepare(MASK_AR), ...prepare(MASK_EN)];

const tokenize = (text) => String(text ?? '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);

function findTerm(text, terms) {
  const tokens = tokenize(text).map((t) => (AR_LETTER.test(t) ? foldArabic(t) : t.toLowerCase()));
  const arSquash = squashArabic(text);
  const enSquash = squashLatin(text);

  for (const term of terms) {
    // Pass 1: the word on its own.
    if (tokens.includes(term.folded)) return term;
    // Pass 2: the word with its shape removed, for terms long enough that a
    // match cannot be an accident.
    if (term.squashed.length >= 4) {
      const hay = term.arabic ? arSquash : enSquash;
      if (hay.includes(term.squashed)) return term;
    }
  }
  return null;
}

/** Star out a masked word, keeping its first letter so the sentence still reads. */
function starToken(token, terms) {
  const arabic = AR_LETTER.test(token);
  const folded = arabic ? foldArabic(token) : token.toLowerCase();
  const hit = terms.some((t) => t.folded === folded);
  if (!hit) return token;
  const first = [...token][0] ?? '';
  return `${first}${'*'.repeat(Math.max(1, [...token].length - 1))}`;
}

/**
 * Run the filter over one comment body.
 *
 * @returns {{blocked: boolean, body: string, masked: boolean, term: string|null}}
 *   `term` is the matched word, for the moderator's log only. It is never sent
 *   back to the person who wrote it: telling someone which word tripped the
 *   filter is a spelling lesson in getting past it.
 */
export function filterBody(text) {
  const body = String(text ?? '');
  const blocked = findTerm(body, BLOCK);
  if (blocked) return { blocked: true, body, masked: false, term: blocked.raw };

  let masked = false;
  const out = body.replace(/\S+/g, (token) => {
    const replaced = starToken(token, MASK);
    if (replaced !== token) masked = true;
    return replaced;
  });
  return { blocked: false, body: masked ? out : body, masked, term: null };
}

/** For tests and for the admin page: what the lists hold, without the logic. */
export const filterSize = { block: BLOCK.length, mask: MASK.length };
