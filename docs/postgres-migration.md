# BigBrain Postgres Migration

BigBrain supports two storage backends:

- `sqlite`: default device-local backend under `.bigbrain-state/bigbrain.sqlite`
- `postgres`: server backend using standard Postgres plus `pgvector`

The Postgres backend is intentionally provider-neutral. Railway Postgres,
Docker Postgres, self-hosted/on-premises Postgres, and Supabase Postgres all use the
same `DATABASE_URL` contract.

These are storage variants beneath the product relationship, not product modes.
Docker is the canonical package for server-managed BigBrain, while Supabase is
one managed Postgres provider.

## Configure Postgres

Set these fields in the brain config:

```json
{
  "storage_backend": "postgres",
  "database_url_env": "DATABASE_URL"
}
```

Then set:

```sh
DATABASE_URL=postgres://...
```

The database user must be able to create the `vector` extension and create
tables. BigBrain initializes its schema on first connection.

Verify the database:

```sh
bigbrain --config /path/to/config.json db doctor
```

## SQLite To Postgres

For an existing device-managed BigBrain:

1. Keep the config on `storage_backend: "sqlite"`.
2. Add `"database_url_env": "DATABASE_URL"` to the config.
3. Set `DATABASE_URL` to the target Postgres database.
4. Stop writers, back up both databases and the Brain home, and inspect the inventory before moving to an empty target.

```sh
bigbrain --config /path/to/config.json db migrate sqlite-to-postgres --dry-run
bigbrain --config /path/to/config.json db migrate sqlite-to-postgres
```

5. Change the config to `"storage_backend": "postgres"`.
6. Verify:

```sh
bigbrain --config /path/to/config.json db doctor
bigbrain --config /path/to/config.json sync --json
```

The index transfer includes indexed pages, links, sources, embeddings, health
findings, page provenance, activity, Git status and audit records. The dry run
initializes the destination schema if needed. A populated target blocks the
transfer. To intentionally replace the listed records, including the destination
audit history, review both inventories and pass `--replace TOKEN` with the
replacement token from the dry run. A change to the target inventory invalidates
the token. Use a separate workflow bundle for the records described below.

## Moving workflow state between SQLite and PostgreSQL

Stop writers on both sides. Export from the source before changing its configuration.
Use a new private filename outside the Brain home. Treat the bundle as sensitive,
including member details, access rights, sharing rules and private overlay data.
Only restore trusted bundles. Checksums detect corruption and do not authenticate
the author.

```sh
bigbrain --config /source/config.json db export-state /private/backup/workflow.json
bigbrain --config /target/config.json sync --no-ai --json
bigbrain --config /target/config.json db import-state /private/backup/workflow.json --dry-run
bigbrain --config /target/config.json db import-state /private/backup/workflow.json --apply
```

Use an isolated target with the same Brain ID. Restore Markdown and raw attachments
before sync. The target needs empty workflow tables apart from built-in roles.
Import defaults to a preview. Applying verifies each table before committing.
Check the restored access rules and public groups before serving traffic.

The bundle includes custom roles and path permissions, membership, shared groups
and their ordered pages, overlay records, automation cursors and write receipts
for pages and tasks. It excludes the index transfer described above, OAuth grants, service
credentials, device event inboxes and provider ledgers. Keep separate backups
of those stores and reconnect authentication on the target. For a full
PostgreSQL backup that preserves audit history, use the database backup below.

## Bundled Postgres To Supabase

Supabase migration is standard Postgres migration. BigBrain does not require
Supabase-specific APIs.

1. Stop writes to the BigBrain MCP server.
2. Dump the bundled/server Postgres database:

```sh
pg_dump "$DATABASE_URL" --format=custom --file=bigbrain.dump
```

3. Restore into Supabase Postgres:

```sh
pg_restore --clean --if-exists --no-owner --dbname "$SUPABASE_DATABASE_URL" bigbrain.dump
```

4. Set production `DATABASE_URL` to the Supabase connection string.
5. Run:

```sh
bigbrain --config /path/to/config.json db doctor
bigbrain --config /path/to/config.json sync --json
```

6. Confirm page, link, embedding, and OAuth token counts match expectations.

If the restore target does not already have `pgvector`, enable the `vector`
extension before running `db doctor`.
