#!/usr/bin/env python3
"""
Add ESPN's official club colours for the big five to server/club-colours.json.

ESPN publishes a primary and an alternate colour on every team it covers, and we
already call it for timelines. It does not cover the Egyptian or Saudi leagues
(both league codes answer 400), which is why those come from the clubs' own
infoboxes instead.

A row is written only when the club name matches one of ours cleanly; a club that
does not match keeps whatever it had.
"""
import json, re, unicodedata, urllib.request, time

UA = {'user-agent': 'korva-feed/1.0 (club colour table)'}
LEAGUES = {'pl': 'eng.1', 'pd': 'esp.1', 'sa': 'ita.1', 'bl1': 'ger.1', 'fl1': 'fra.1'}
API = 'https://korva-feed-server.onrender.com'
ESPN = 'https://site.api.espn.com/apis/site/v2/sports/soccer/{}/teams'

def jget(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=25) as r:
        return json.load(r)

def norm(s):
    s = unicodedata.normalize('NFKD', str(s or '')).encode('ascii', 'ignore').decode().lower()
    s = re.sub(r'\b(fc|cf|sc|afc|club|de|the)\b', ' ', s)
    return ' '.join(re.findall(r'[a-z0-9]+', s))

def tokens(s):
    return set(norm(s).split())

path = 'server/club-colours.json'
data = json.load(open(path))
added = 0
for key, espn_league in LEAGUES.items():
    try:
        ours = jget(f'{API}/api/standings?id={key}&part=table')
    except Exception as e:
        print(key, 'our table failed', e)
        continue
    teams = ours.get('teams') or {}
    try:
        espn = jget(ESPN.format(espn_league))
    except Exception as e:
        print(key, 'espn failed', e)
        continue
    espteams = (espn.get('sports') or [{}])[0].get('leagues', [{}])[0].get('teams', [])
    pool = []
    for row in espteams:
        t = row.get('team') or {}
        if t.get('color'):
            pool.append((t.get('displayName') or t.get('name'), t.get('color'), t.get('alternateColor')))
    for tid, team in teams.items():
        name = (team.get('name') or {}).get('en') or ''
        if not name:
            continue
        want = tokens(name)
        hits = [p for p in pool if want and want <= tokens(p[0]) | {'fc', 'cf', 'sc', 'afc'}]
        if len(hits) != 1:
            hits = [p for p in pool if want and tokens(p[0]) & want and len(tokens(p[0]) & want) >= max(1, len(want) - 1)]
        if len(hits) != 1:
            continue
        label, color, alt = hits[0]
        data['clubs'][tid] = {
            'club': name,
            'primary': f'#{color.upper()}',
            **({'alt': f'#{alt.upper()}'} if alt else {}),
            'source': ESPN.format(espn_league),
            'read': f'ESPN team colour for {label}',
            'checked': time.strftime('%Y-%m-%d'),
        }
        added += 1
    time.sleep(0.3)

json.dump(data, open(path, 'w'), ensure_ascii=False, indent=1)
print('espn rows added', added, 'total rows', len(data['clubs']))
