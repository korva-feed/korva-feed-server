#!/usr/bin/env python3
"""
Build server/player-names-ar.json: player id -> Arabic name, harvested offline.

Why a table: every name the vendors give us is Latin, even in the Arabic app. The
player id is the same one the lineup, the timeline and the scorers already carry,
so this is a lookup problem with a cache, not a scraping problem.

How a name is decided, and why it is allowed to fail:
  1. Wikidata search for the Latin name. A candidate is kept only when its
     description says it is a footballer - a researcher with the same name is not
     a candidate, and a wrong man's Arabic name is worse than no Arabic name.
  2. the candidate's label has to agree with the name we hold, token by token, so
     "Kiki Kouyaté" does not become the article for "Boubakar Kouyaté".
  3. the entity has to have an Arabic Wikipedia sitelink; that title IS the Arabic
     name, taken from the Arabic source rather than transliterated here.
A player who fails any of the three keeps his Latin name. Nothing is generated.

Resumable: it merges into the existing file, so it can be run in slices.

Usage: python3 scripts/harvest-player-names.py [--limit N] [--seconds S]
"""
import json, re, sys, time, unicodedata, urllib.parse, urllib.request

UA = {'user-agent': 'korva-feed/1.0 (arabic player names)'}
OUT = 'server/player-names-ar.json'
SRC = 'server/player-photos.json'
FOOTBALL = re.compile(r'footballer|football player|soccer player|association football', re.I)

def jget(url, tries=3):
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=20) as r:
                return json.load(r)
        except Exception as e:
            if i == tries - 1:
                raise
            time.sleep(3 * (i + 1))

def toks(s):
    s = unicodedata.normalize('NFKD', str(s or '')).encode('ascii', 'ignore').decode().lower()
    return [t for t in re.findall(r'[a-z]+', s) if len(t) > 1]

def agrees(label, name):
    a, b = set(toks(label)), set(toks(name))
    if not a or not b:
        return False
    return len(a & b) >= max(1, min(len(a), len(b)) - 0)

def main():
    limit = None
    seconds = 480
    for i, a in enumerate(sys.argv):
        if a == '--limit':
            limit = int(sys.argv[i + 1])
        if a == '--seconds':
            seconds = int(sys.argv[i + 1])
    players = json.load(open(SRC))
    order = {'egy': 0, 'ksa': 1}
    players = dict(sorted(players.items(), key=lambda kv: order.get((kv[1] or {}).get('league'), 9)))
    try:
        out = json.load(open(OUT))
    except Exception:
        out = {}
    started = time.time()
    done = 0
    for pid, row in players.items():
        if pid in out:
            continue
        if limit and done >= limit:
            break
        if time.time() - started > seconds:
            break
        name = row.get('name') or ''
        if not name:
            continue
        try:
            s = jget('https://www.wikidata.org/w/api.php?action=wbsearchentities&search='
                     + urllib.parse.quote(name) + '&language=en&uselang=en&type=item&limit=5&format=json')
        except Exception:
            continue
        qid = None
        for hit in s.get('search', []):
            if FOOTBALL.search(hit.get('description') or '') and agrees(hit.get('label') or '', name):
                qid = hit['id']
                break
        done += 1
        if not qid:
            out[pid] = {'name': name, 'ar': None, 'why': 'no footballer entity matched'}
            time.sleep(0.6)
            continue
        try:
            ent = jget('https://www.wikidata.org/w/api.php?action=wbgetentities&ids=' + qid
                       + '&props=sitelinks&sitefilter=arwiki&format=json')
            title = (((ent.get('entities') or {}).get(qid) or {}).get('sitelinks') or {}).get('arwiki', {}).get('title')
        except Exception:
            title = None
        out[pid] = {'name': name, 'ar': title, 'qid': qid,
                    **({} if title else {'why': 'no arabic wikipedia article'})}
        time.sleep(0.6)

    json.dump(out, open(OUT, 'w'), ensure_ascii=False, indent=0)
    got = sum(1 for v in out.values() if v.get('ar'))
    print(f'players checked {len(out)} of {len(players)}, with an arabic name {got}')
    for pid, v in list(out.items()):
        if v.get('ar'):
            print(' ', v['name'], '->', v['ar'])

main()
