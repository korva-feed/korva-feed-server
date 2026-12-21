# KORVA feed server

Node 22, no dependencies. Reads PITCHAPI_KEY and GOAL_API_KEY from the environment.

Endpoints: /health, /api/arab/dataset, /api/pitchapi/dataset, /api/goalapi/dataset, /api/leagues, /api/league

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
