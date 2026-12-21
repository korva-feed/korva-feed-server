import json, urllib.request, time, sys

B = "https://korva-feed-server.onrender.com"

def get(path, timeout=75):
    t0 = time.time()
    try:
        with urllib.request.urlopen(B + path, timeout=timeout) as r:
            body = json.loads(r.read().decode())
            return r.status, body, time.time() - t0
    except urllib.error.HTTPError as e:
        try:
            body = json.loads(e.read().decode())
        except Exception:
            body = {"error": "unparseable"}
        return e.code, body, time.time() - t0
    except Exception as e:
        return 0, {"error": str(e)}, time.time() - t0

def rows_of(d, teams, n=3):
    out = []
    for r in (d.get("table") or [])[:n]:
        t = (teams or {}).get(r.get("teamId"), {})
        name = (t.get("name") or {}).get("ar") or (t.get("name") or {}).get("en") or r.get("teamId")
        out.append(f"{name} P{r.get('played')} pts{r.get('points')} crest={'y' if t.get('crestUrl') else 'n'}")
    return out

def scorers_of(d, teams, n=3):
    out = []
    for r in (d.get("scorers") or [])[:n]:
        t = (teams or {}).get(r.get("teamId"), {})
        club = (t.get("name") or {}).get("ar") or ""
        nm = (r.get("name") or {}).get("ar") or (r.get("name") or {}).get("en")
        out.append(f"{nm} ({club}) {r.get('goals')}")
    return out

targets = [
    ("football-data", "/api/standings?id=pl&part=all"),
    ("football-data", "/api/standings?id=pd&part=all"),
    ("football-data", "/api/standings?id=sa&part=all"),
    ("football-data", "/api/standings?id=bl1&part=all"),
    ("football-data", "/api/standings?id=fl1&part=all"),
    ("goal/egypt", "/api/standings?id=pa-egy&provider=pitchapi&vendorId=l_46aZMC&part=all"),
    ("goal/saudi", "/api/standings?id=go-ksa&provider=pitchapi&vendorId=l_0Lpz1f&part=all"),
    ("pitchapi-only", "/api/standings?id=pa-l_0S1uaf&provider=pitchapi&vendorId=l_0S1uaf&part=all"),
]

for label, path in targets:
    code, d, dt = get(path)
    teams = d.get("teams") or {}
    print(f"== {label}  {path}  http={code} {dt:.1f}s")
    print(f"   table={len(d.get('table') or [])} scorers={len(d.get('scorers') or [])} tableSource={d.get('tableSource')} scorersSource={d.get('scorersSource')}")
    notes = d.get("notes") or {}
    print("   notes=" + json.dumps({k: (v.get('ar') if isinstance(v, dict) and 'ar' in v else v) for k, v in notes.items()}, ensure_ascii=False))
    print("   errors=" + json.dumps(d.get("errors") or [], ensure_ascii=False)[:220])
    for r in rows_of(d, teams):
        print("   row: " + r)
    for s in scorers_of(d, teams):
        print("   scorer: " + s)
    print()
