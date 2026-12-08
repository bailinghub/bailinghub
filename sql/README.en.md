# sql/ - Hub State Database Schema

This directory contains the MySQL DDL for the independent BailingHub state database. Tables use the `bz_` prefix. The default database name is `bailinghub`.

Run migrations with:

```bash
npm run db:init
```

## Core 0.9.0: model billing migrations 063/064

`063_usage_model_billing.sql` creates 14 tables for identity, accounts, model services, USD plans, original requests, ledger and reference prices. Business authorization, approval and Session tables are unchanged. `064_period_plan_allowance.sql` fills missing `periodAllowanceUsd` fields from each original periodic configuration/snapshot's own `priceUsd`, preserving allowance, request hashes and ledger. Fresh empty billing tables have nothing to backfill.

A single USD ledger presents Credits for credit packs and percentages for periodic plans. Raw Tokens remain separate usage evidence, not allowance limits. Startup does not migrate; missing required structures are explicitly unavailable. Upgrades from public 0.8.0 apply outstanding migrations, retain real data and require no test-schema purge. Existing billing-preview instances first coordinate stopped old writers and verify original snapshots.

See the [billing contract](../docs/MODEL_BILLING.en.md), [v0.9.0 upgrade guide](../docs/UPGRADE_v0.9.0.en.md) and [period allowance migration](../docs/PERIOD_ALLOWANCE_UPGRADE.en.md). These migrations are part of the Core 0.9.0 upgrade.

## Migration Ledger

`scripts/init-db.ts` records applied migration file names in `bz_schema_migrations`.

Applied files are skipped and never replayed. This makes one-time schema actions safe after they have been recorded.

A small immutable catalog records the filename, original byte checksum, and length of migrations that appeared only in early deployment ledgers and have since retired from the active SQL sequence. Existing ledger rows may receive a missing checksum from that catalog, but a fresh schema neither executes nor records retired migrations. Their SQL files must not be restored to this directory. Unknown ledger history and checksum mismatches fail closed before any new migration runs.

Duplicate-column or duplicate-index errors are tolerated only when the live object exactly matches the official `ADD COLUMN` or `ADD INDEX` statement. Other SQL errors remain fatal.

## 059 authorization subject display

`059_agent_subject_display.sql` adds one nullable JSON column named `subject_display`,
with a NULL default, to each of `bz_agent_authorizations` and `bz_agent_sessions`.
Existing rows stay NULL (name pending sync); device names, local aliases and identity
values are not used to invent names. No principal, scope, credential, Session or
archive record is rewritten. Business backends can later name the original session
through the [authorization name API](../docs/AGENT_SUBJECT_DISPLAY.en.md).

Explicitly apply 059 through the existing migration entry point before enabling this
capability. Custom Hosts must package the official SQL and implement the optional
display-update repository method. An older Host explicitly reports unavailable for
new naming operations while accepting the original approval request without a name.
Check the target instance migration ledger to confirm whether a migration is applied.

## Migration Rules

Schema files are part of the deployment safety boundary.

1. Always add a new numbered `.sql` file. Do not edit already released migration files.
2. Prefer additive, idempotent changes:
   - `CREATE TABLE IF NOT EXISTS`;
   - `ALTER TABLE ... ADD COLUMN ... DEFAULT ...`;
   - add indexes in an idempotent way;
   - use `INSERT IGNORE` or `INSERT ... ON DUPLICATE KEY UPDATE` for seed data.
3. Avoid destructive operations:
   - no `DROP COLUMN`;
   - no `DROP TABLE`;
   - no `RENAME`;
   - no column type rewrite in minor releases.

For incompatible changes, use a transition window and document the upgrade path.

## Naming

Use `NNN_short_description.sql` with three-digit increasing numbers. Gaps are allowed. New files should use the current maximum number plus one.

## Core 0.9.3: migration 067 for notification DLQ replay

`067_delivery_dlq_replay.sql` adds DLQ `delivery_kind`, `notification_job_id`, `executor_replay_key` and Job `delivery_replay_keys` for original notification binding and separate admission markers. Legacy rows remain without bulk-guessing kinds. Replay verifies the original notification child rather than rerunning its business parent.

Explicitly apply 067 before all new Core MySQL DLQ reads/writes, including native-channel record/get, and match state/config adapters. Startup does not migrate. Rollback retains queues, markers and history. Older artifact schema manifests do not automatically accept 067; verify in an isolated copy without clearing markers to replay or deleting migration rows to bypass checks. See the [0.9.3 upgrade guide](../docs/UPGRADE_v0.9.3.en.md).

## Core 0.9.4: migration 068 for durable notifications

`068_notification_outbox.sql` creates `bz_notification_outbox` for notification intents, frozen snapshots, retries and leases; it adds nullable `event_id` and a unique index to `bz_delivery_dlq`. Migration 067 and earlier SQL remain unchanged. Historical completed tasks and old approvals are not backfilled as new notifications.

Explicitly apply 068 to the actual state and configuration databases before new Core MySQL Job/approval writes or notification reads/writes. `npm run db:init` handles only `state.mysql`; use official `migrateBailingHubCoreSchema` separately for an independent MySQL configuration database, or migrate once when shared. JSONL state needs no SQL, but its MySQL configuration database still needs migration. Startup never migrates automatically.

Rollback preserves outbox, dead-letter links, replay markers, receipts and migration history. Old code does not process the new outbox, and old manifests may reject 068. Stop writers and validate a consistent recovery combination in isolation; never delete migration history to bypass checks. Restoring backups cannot undo sent messages. See the [0.9.4 upgrade guide](../docs/UPGRADE_v0.9.4.en.md) and [durable notifications](../docs/NOTIFICATION_DURABILITY.en.md).

## 069 issuer policy and billing delegation

Apply `069_issuer_billing_policy.sql` with the existing migrator. It creates four initially empty tables for issuer policy, per-account delegation, administrator changes, and action audit records. Existing identities, grants, and ledger entries are preserved. Revoke delegation or narrow scope through the admin API. Verify migration-ledger compatibility before a version rollback and retain audit history. [Integration contract](../docs/ISSUER_BILLING_DELEGATION.en.md)

## 070 Chat entry usage-plan billing

Apply `070_chat_entry_billing.sql` with the official migrator. It adds a nullable JSON column named `billing` to `bz_chat_entries`. Existing entries start with SQL NULL. Administrators can enable billing for individual entries. Apply the migration to both databases when configuration and state use separate databases. Check migration-ledger compatibility before rolling back.

## 071 and 072 Organization model access

`071_organization_service_sessions.sql` creates initially empty organization grant and session tables. Each grant binds one issuer, organization account, and service ID. A single ALTER adds `actor_type` and `issuer_id` to model requests. Previous employee requests default to `user` with a NULL issuer. Memberships, plans, balances, requests, and historical ledger entries keep their existing records.

`072_organization_model_keys.sql` adds storage for administrator-issued model keys under the same grant. It stores a digest, revisions, and expiration conditions. An issuer used only with a direct key can have an empty API permission list. Short-lived session exchange requires the additional `organization:exchange` permission. Apply 071 and 072 in order with the official migrator to each separate configuration and state database in use. Back up the databases and check migration-ledger compatibility before rolling back.

Migrations 073–075 introduce source-scoped billing account references, account model credentials and immutable model result ownership. Apply them in sequence with the normal migrator. Existing ledger entries keep their original attribution. Issuers can provision fresh accounts by their chosen identifiers.
