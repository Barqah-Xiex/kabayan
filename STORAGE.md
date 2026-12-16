# STORAGE - KABAYAN

JSON file storage. No database server, no ORM, no external services.
All persistence uses native `node:fs/promises` via `server/storage/`.

## Layout

```
storage/
├── system/
│   ├── users-index.json   email -> userId lookup
│   ├── sessions.json      token -> {userId, expiresAt}
│   └── audit.jsonl        append-only audit trail
├── users/
│   └── {userId}/
│       ├── profile.json       id, email, passwordHash, displayName
│       ├── settings.json      (reserved)
│       ├── memory.json        {items: [{id, kind, content, ...}]}
│       ├── usage.json         {requests, totalTokens, lastUsedAt}
│       └── conversations/
│           └── {convId}/
│               ├── meta.json       id, title, model, timestamps
│               └── messages.jsonl  append-only message records
└── tasks/
    └── {runId}.json        agent run records (status, iterations, error)
```

User ids are `u_<16hex>`, conversations `c_<16hex>`, memories `m_<16hex>`,
runs `run_<16hex>` - all server-generated. Every path segment passes through
`safeSegment()` which rejects anything outside `[a-zA-Z0-9_-]`, so user input
can never escape the storage root.

## Guarantees (`server/storage/store.js`)

- **Atomic writes:** every JSON write goes to a unique `.tmp-*` file then
  `rename()` - readers never see partial files.
- **Serialized writes:** `updateJSON()` chains read-modify-write per file
  path, preventing lost updates under concurrent requests.
- **Corruption handling:** unparseable JSON is quarantined to
  `<file>.corrupt-<ts>` and the fallback value is returned.
- **Size limits:** writes over 5 MB are refused; request bodies capped at 2 MB.
- **Permissions:** files created `0600`, directories default; `storage/` is
  gitignored.
- **Versioning:** every JSON document carries `"_v": 1` for future migrations.

## Service layer (`server/storage/service.js`)

All application code talks to `service.js` only - never to paths directly.
This keeps migration to a real database possible later without touching
routes, agent runtime, or tools.

## Backup & recovery

```bash
# backup
tar czf kabayan-storage-$(date +%F).tar.gz storage/

# restore (server stopped)
tar xzf kabayan-storage-YYYY-MM-DD.tar.gz
```

Point-in-time recovery = filesystem snapshots of `storage/`. The directory
is plain JSON - inspectable and editable by hand in an emergency.

## What is NOT stored here

- Provider API keys / secrets → `.env` only, never in `storage/`.
- Passwords → scrypt hashes inside `profile.json` only.
