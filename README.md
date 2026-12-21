# KORVA feed server

Node 22, no dependencies. Reads PITCHAPI_KEY and GOAL_API_KEY from the environment.

Endpoints: /health, /api/arab/dataset, /api/pitchapi/dataset, /api/goalapi/dataset, /api/leagues, /api/league

## The table and the scorers

`GET /api/standings?id=&provider=&vendorId=&part=table|scorers|all` answers one
competition's table and top scorers, and `GET /api/league` carries the same
table and list in the `standings[leagueId]` / `scorers[leagueId]` fields the app
already reads, so the tab shows a table whichever of the two requests it got
back first.

The server decides which source can answer, official first:

- football-data.org for the big five (`/standings`, `/scorers`), paced through
  `server/fd-gate.mjs` and cached six hours;
- GOAL API for the Egyptian and Saudi leagues;
- ESPN's league table (`server/espn-standings.mjs`) for the big five when
  football-data refuses - its ten-a-minute budget is spent - mapped onto the
  app's own clubs so a row opens the same club screen a fixture row opens;
- PitchAPI's fixtures computed into a table, for competitions with no official
  table endpoint, labelled as computed;
- tifo.elyoxe.com for a scorer list when the owner of the list is throttled.

A competition with no table in any source answers with an empty table and an
Arabic sentence the app prints (`notes.table`), never with a table of zeros.

## Live comments on match events

A comment hangs off a match and, optionally, off one event inside it
(`fd-g-560693-0`, `pa-e-m_3iFHfS-0`, and so on, exactly the ids the timeline
carries). Accounts are a phone number, a password and a display name. There is
no verification code: the phone is a handle the person typed, not a proof, and
nothing treats it as one. The password is stored as scrypt, never in plain text,
and the number is never returned to another reader.

    POST /api/auth/signup  {name, phone, password, question, answer}
    POST /api/auth/login   {phone, password}
    POST /api/auth/recover {phone, answer, newPassword}
    GET  /api/auth/question?phone=
    POST /api/auth/logout
    GET  /api/me
    POST /api/comments     {matchId, eventId?, body, minute?, eventType?, eventSide?, eventPlayer?}
    GET  /api/comments?match=&event=&since=&limit=
    GET  /api/comments/summary?match=
    POST /api/comments/:id/report
    GET  /admin            Ahmed's moderation page (ADMIN_TOKEN)
    GET  /api/admin/queue, /api/admin/recent, /api/admin/log
    POST /api/admin/comment/:id/{hide|show|delete|ban}
    POST /api/admin/account {phone, action: mute|ban|unban|reset-password}

Environment: `ADMIN_TOKEN` protects the admin page and API (unset means the admin
side answers 503), `COMMENTS_DB` is the SQLite path (default `./data/comments.db`),
and `FEED_UPSTREAM` forwards the feed routes to a deployment that holds the
vendor keys, for running the comments locally without them.

The store is SQLite through node:sqlite, with no dependency added. On the Render
free plan the filesystem is ephemeral: comments are lost on a redeploy, a restart
or a spin-down. That is a known limit of this release, not a bug.

Tests: `node scripts/test-comments.mjs` (40 checks, no vendor keys needed).

## Where the store lives

Two implementations behind one interface, chosen at boot:

- `DATABASE_URL` set: `server/comments-store-pg.mjs`, Postgres. This is the
  durable one, and the only one that survives a redeploy on the Render free
  plan. `pg` is the server's single dependency; the Dockerfile installs it with
  `npm ci --omit=dev`.
- unset: `server/comments-store.mjs`, SQLite through node:sqlite, no dependency,
  and gone on any restart. Fine for local work, not for a real thread.

Both answer with the same method names and row shapes. The only difference the
caller sees is that every method returns a promise, which the API layer awaits
for both stores; awaiting a plain value costs nothing.

Tests, in the order they should be run:

    node scripts/test-comments.mjs                                # 60 checks, SQLite
    KORVA_DB_FILE=/path/to/database-url.txt node scripts/test-comments.mjs
    KORVA_DB_FILE=/path/to/database-url.txt node scripts/prove-persistence.mjs

`KORVA_DB_FILE` is a file holding the connection string, so the value never has
to be typed into a command line. The persistence script posts a comment, kills
the process with SIGKILL, starts a new one and reads the comment back.
