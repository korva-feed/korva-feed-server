/**
 * Arabic player names, from a table built offline.
 *
 * Every vendor gives one Latin name per player, even in the Arabic app, so a
 * pitch full of "Abdo Yehia" is what the reader sees. The player id is the same
 * one the lineup, the timeline and the scorers already carry, so this is a lookup
 * with a cache, not a scrape.
 *
 * The table is built by scripts/harvest-player-names.py, and a name in it was
 * accepted only when the Wikidata candidate's own description says footballer,
 * its label agrees with the Latin name we hold, and the entity has an Arabic
 * Wikipedia article - that article's title IS the name. Nothing here is
 * transliterated: a player with no Arabic name keeps his Latin one, because a
 * made-up Arabic spelling is worse than the Latin.
 */
import { readFileSync } from 'node:fs';

let TABLE = null;

function table() {
  if (TABLE) return TABLE;
  TABLE = new Map();
  try {
    const raw = JSON.parse(readFileSync(new URL('./player-names-ar.json', import.meta.url), 'utf8'));
    for (const [id, row] of Object.entries(raw ?? {})) {
      if (id && row?.ar) TABLE.set(id, String(row.ar));
    }
  } catch { /* no table means Latin names, not a broken boot */ }
  return TABLE;
}

export function arabicPlayerName(playerId) {
  if (!playerId) return null;
  return table().get(String(playerId)) ?? null;
}

/** Set the ar half of a {ar, en} name when the table knows this player. */
function applyTo(player, playerId) {
  const ar = arabicPlayerName(playerId);
  if (ar && player?.name) player.name = { ...player.name, ar };
}

/** Lineups and the timeline, in place. */
export function applyArabicPlayerNames({ lineups, events }) {
  for (const side of lineups ?? []) {
    for (const p of [...(side.starters ?? []), ...(side.bench ?? [])]) applyTo(p, p.playerId);
  }
  for (const e of events ?? []) {
    if (e?.playerId && e.player) {
      const ar = arabicPlayerName(e.playerId);
      if (ar) e.player = { ...e.player, ar };
    }
  }
}

export function arabicNameCount() {
  return table().size;
}
