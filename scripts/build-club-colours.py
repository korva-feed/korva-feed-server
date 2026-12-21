#!/usr/bin/env python3
"""
Build server/club-colours.json: a verified primary colour per club, with the
source each row was read from.

Every row comes from the club's own English Wikipedia article, from the home kit
parameters in its football-club infobox (body1 / leftarm1 / shorts1) - the shirt
the club actually plays in. Nothing is derived from a crest image: the crest's
dominant colour is not the kit colour (Arsenal's crest reads blue), and a wrong
ring is worse than a neutral one.

A club is written only when the reading is unambiguous:
  - the article has to be a football club article, with the infobox present;
  - the kit parameters have to be there;
  - a near-white primary is replaced by the shorts colour, because a white ring
    on a light card is not a colour; with no usable secondary the club gets no
    row and keeps the neutral ring.

Read with action=raw rather than the action API: the API rate-limits an IP that
has been probing it, and the raw endpoint serves the same wikitext.

Usage: "key<TAB>club name" lines on stdin.
"""
import json, sys, re, urllib.request, urllib.parse, urllib.error, time

UA = {'user-agent': 'korva-feed/1.0 (club colour table; one-off build)'}
RAW = 'https://en.wikipedia.org/w/index.php?action=raw&title='

# Titles a plain club name does not reach on its own.
SPECIAL = {
    'Al Ittihad': 'Al-Ittihad Club (Jeddah)',
    'Al Ahli': 'Al-Ahli Saudi FC',
    'Al Ahly SC': 'Al Ahly SC',
    'Al Hilal': 'Al Hilal SFC',
    'Al Nassr FC': 'Al Nassr FC',
    'Al Shabab': 'Al Shabab FC (Riyadh)',
    'Al-Ettifaq': 'Al-Ettifaq FC',
    'Al-Fayha': 'Al-Fayha FC',
    'Al-Faisaly': 'Al-Faisaly FC',
    'Al-Taawoun': 'Al Taawoun FC',
    'Al Khaleej': 'Al-Khaleej FC',
    'Al Riyadh': 'Al-Riyadh SC',
    'Al Qadsiah': 'Al-Qadsiah FC',
    'Al Fateh FC': 'Al-Fateh SC',
    'Al Hazem': 'Al-Hazem F.C.',
    'Al Diriyah': 'Al-Diriyah FC',
    'Abha': 'Abha Club',
    'Neom SC': 'Neom SC',
    'Al Kholood': 'Al-Kholood Club',
    'Al Sharkeyah-ENPPI': 'ENPPI SC',
    'National Bank': 'National Bank of Egypt SC',
    'Modern Sport FC': 'Modern Sport FC',
    'Abo Qir Semad': 'Abou Qir Fertilizers SC',
    'Asyut Petroleum': 'Asyut Petroleum SC',
    'Suez Petrojet': 'Petrojet SC',
    'Tala\'ea El Gaish': 'Tala\'ea El Gaish SC',
    'Olympic El Qanah FC': 'Olympic Club (Egypt)',
    'El Gouna FC': 'El Gouna FC',
    'Ceramica Cleopatra': 'Ceramica Cleopatra FC',
    'ZED FC': 'ZED FC',
    'Wadi Degla FC': 'Wadi Degla SC',
    'Ghazl Al Mahalla': 'Ghazl El Mahalla SC',
    'Al Mokawloon Al Arab': 'Al Mokawloon Al Arab SC',
    'Smouha SC': 'Smouha SC',
    'Al Masry SC': 'Al Masry SC',
    'Al Ittihad Alexandria': 'Al Ittihad Alexandria Club',
    'Pyramids FC': 'Pyramids FC',
    'Zamalek SC': 'Zamalek SC',
}

def raw(title, follow=True):
    url = RAW + urllib.parse.quote(title.replace(' ', '_'))
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=25) as r:
                text = r.read().decode('utf-8', 'replace')
            if follow:
                m = re.match(r'\s*#REDIRECT\s*\[\[([^\]|#]+)', text, re.I)
                if m:
                    return raw(m.group(1).strip(), follow=False)
            return text
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            if e.code in (429, 503) and attempt < 2:
                time.sleep(15 * (attempt + 1))
                continue
            return None
        except Exception:
            return None
    return None

def candidates(name):
    out = []
    if name in SPECIAL:
        out.append(SPECIAL[name])
    out.append(name)
    for suffix in (' SC', ' FC', ' SFC', ' Club', ' F.C.'):
        out.append(name + suffix)
    out.append(re.sub(r'\s+(FC|SC|SFC|CF)$', '', name))
    seen, uniq = set(), []
    for c in out:
        if c and c not in seen:
            seen.add(c)
            uniq.append(c)
    return uniq

def kit_colours(text):
    out = {}
    for field in ('body1', 'leftarm1', 'rightarm1', 'shorts1', 'socks1'):
        m = re.search(r'\|\s*' + field + r'\s*=\s*([0-9A-Fa-f]{3,6})\b', text)
        if m:
            out[field] = m.group(1).upper()
    return out

def luma(hexv):
    h = hexv.lstrip('#')
    if len(h) == 3:
        h = ''.join(c * 2 for c in h)
    r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255

def pick(kit):
    primary = kit.get('body1') or kit.get('leftarm1')
    if not primary:
        return None, None, 'no kit colours in the infobox'
    if luma(primary) > 0.85:
        for alt in (kit.get('shorts1'), kit.get('socks1'), kit.get('leftarm1')):
            if alt and luma(alt) < 0.85:
                return alt, primary, 'white home shirt; the ring uses the secondary'
        return None, primary, 'white home shirt and no usable secondary'
    alt = next((v for v in (kit.get('shorts1'), kit.get('socks1'), kit.get('leftarm1')) if v and v != primary), None)
    return primary, alt, None

def main():
    clubs = []
    for line in sys.stdin:
        parts = line.rstrip('\n').split('\t')
        if len(parts) >= 2 and parts[1].strip():
            clubs.append((parts[0], parts[1].strip()))

    table, skipped = {}, []
    for tid, name in clubs:
        found = None
        for title in candidates(name):
            text = raw(title)
            if text and '{{Infobox football club' in text:
                found = (title, text)
                break
            time.sleep(0.6)
        if not found:
            skipped.append({'club': name, 'why': 'no football-club article found'})
            continue
        title, text = found
        primary, alt, why = pick(kit_colours(text))
        if not primary:
            skipped.append({'club': name, 'why': why, 'article': title})
            continue
        table[tid] = {
            'club': name,
            'primary': f'#{primary}',
            **({'alt': f'#{alt}'} if alt else {}),
            'source': 'https://en.wikipedia.org/wiki/' + urllib.parse.quote(title.replace(' ', '_')),
            'read': 'home kit infobox (body1/leftarm1/shorts1)',
            **({'note': why} if why else {}),
            'checked': time.strftime('%Y-%m-%d'),
        }
        time.sleep(0.8)

    out = {'built': time.strftime('%Y-%m-%d'), 'clubs': table, 'skipped': skipped}
    with open('server/club-colours.json', 'w') as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(f"coloured {len(table)} clubs, skipped {len(skipped)}")
    for s in skipped:
        print('  skip', s['club'], '-', s['why'])

main()
