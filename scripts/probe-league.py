import json, urllib.request, time

B = "https://korva-feed-server.onrender.com"

def get(path, timeout=80):
    t0 = time.time()
    try:
        with urllib.request.urlopen(B + path, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode()), time.time() - t0
    except urllib.error.HTTPError as e:
        try:
            body = json.loads(e.read().decode())
        except Exception:
            body = {"error": "unparseable"}
        return e.code, body, time.time() - t0
    except Exception as e:
        return 0, {"error": str(e)}, time.time() - t0

def short_name(t):
    n = (t or {}).get("name") or {}
    return n.get("ar") or n.get("en") or "?"

# /api/league as the app calls it: provider + vendor id + the names it holds.
league_calls = [
    ("egypt  (catalogue row the app opens)", "/api/league?provider=pitchapi&id=l_46aZMC&name=Premier%20League&ar=%D8%A7%D9%84%D8%AF%D9%88%D8%B1%D9%8A%20%D8%A7%D9%84%D9%85%D8%B5%D8%B1%D9%8A&country=Egypt"),
    ("saudi  (catalogue row the app opens)", "/api/league?provider=pitchapi&id=l_0Lpz1f&name=Saudi%20Pro%20League&ar=%D8%AF%D9%88%D8%B1%D9%8A%20%D8%B1%D9%88%D8%B4%D9%86&country=Saudi%20Arabia"),
    ("premier league (catalogue row)", "/api/league?provider=pitchapi&id=l_4WFCIZ&name=Premier%20League&ar=%D8%A7%D9%84%D8%AF%D9%88%D8%B1%D9%8A%20%D8%A7%D9%84%D8%A5%D9%86%D8%AC%D9%84%D9%8A%D8%B2%D9%8A&country=England"),
    ("turkish (catalogue-only)", "/api/league?provider=pitchapi&id=l_0S1uaf&name=Super%20Lig&ar=%D8%A7%D9%84%D8%AF%D9%88%D8%B1%D9%8A%20%D8%A7%D9%84%D8%AA%D8%B1%D9%83%D9%8A&country=Turkey"),
]

for label, path in league_calls:
    code, d, dt = get(path)
    teams = d.get("teams") or {}
    st = d.get("standings") or {}
    sc = d.get("scorers") or {}
    lid = (d.get("leagues") or [{}])[0].get("id")
    print(f"== /api/league {label}  http={code} {dt:.1f}s  leagueId={lid}")
    print(f"   standings keys={ {k: len(v) for k, v in st.items()} }  scorers keys={ {k: len(v) for k, v in sc.items()} }")
    table = st.get(lid) or []
    for r in table[:3]:
        print(f"   row: {short_name(teams.get(r.get('teamId')))} P{r.get('played')} pts{r.get('points')} crest={'y' if (teams.get(r.get('teamId')) or {}).get('crestUrl') else 'n'}")
    for s in (sc.get(lid) or [])[:3]:
        nm = (s.get("name") or {}).get("ar") or (s.get("name") or {}).get("en")
        print(f"   scorer: {nm} ({short_name(teams.get(s.get('teamId')))}) {s.get('goals')}")
    print()

extra = [
    ("champions league", "/api/standings?id=cl&part=all"),
    ("copa (catalogue-only, no finished fixtures yet?)", "/api/standings?id=pa-l_1rPvVD&provider=pitchapi&vendorId=l_1rPvVD&part=all"),
]
for label, path in extra:
    code, d, dt = get(path)
    print(f"== {label}  {path}  http={code} {dt:.1f}s")
    print(f"   table={len(d.get('table') or [])} scorers={len(d.get('scorers') or [])} src={d.get('tableSource')}/{d.get('scorersSource')} notes={json.dumps({k:(v.get('ar') if isinstance(v,dict) and 'ar' in v else v) for k,v in (d.get('notes') or {}).items()}, ensure_ascii=False)} errors={json.dumps(d.get('errors') or [], ensure_ascii=False)[:160]}")
