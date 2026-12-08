# Upgrade Core from v0.11.1 to v0.12.0

[简体中文](UPGRADE_v0.12.0.md)

## Migrate the databases and application

1. Record the current Core version, image digest, configuration and database locations. Stop new work and plan writes, drain active requests and save pending operation IDs. Back up the state and configuration databases, persistent files and credentials. Retain the previous artifact. Compare the migration manifests on a backup copy if needed. [Offline upgrade planning](UPGRADE_PLAN.en.md)
2. Use source tag `v0.12.0`, pin an embedded host to `bailinghub@0.12.0`, or select the versioned `bailinghub:0.12.0` image. Preserve the existing configuration, databases and volumes. Update any explicit image overrides in your Compose deployment.
3. Apply migrations 069–075 in sequence with the new release's migrator. For a source deployment, run `npm ci` followed by `npm run db:init` in the new checkout. This CLI targets the configured MySQL state database. The official Docker entrypoint runs it on startup. For a separate MySQL configuration database, call `migrateBailingHubCoreSchema({ mysql: configurationDatabase })` on that database as well. A shared database needs one migration run. JSONL state keeps its existing format. Migrate any independent MySQL configuration database used alongside it. Fresh installs use the same migrator. [SQL reference](../sql/README.en.md) · [Kernel API](KERNEL_HOST_API.en.md)

| Migrations | Result |
| --- | --- |
| 069–070 | Add issuer plan policies, delegations, audit records and optional entry billing configuration. Existing entries retain their billing behavior. |
| 071–072 | Add organization service grants, sessions, model keys and request attribution. Existing members, plans, balances and historical requests are preserved. |
| 073–075 | Add issuer-scoped business references, account credentials and result ownership. The new mapping starts empty and is created on first grant. Existing ledger entries retain their original attribution. |

## Check before resuming traffic

- Confirm the version at `GET /version` and HTTP 200 at `GET /health/ready`. Verify migrations 069–075 on each affected MySQL database. Compare an existing account's plan, expiry and ledger with its pre-upgrade values.
- Before enabling business accounts, check `supported` at `GET /usage/v2/capabilities`. Authorize the issuer's templates, required model services and operations. Read `GET /usage/v2/billing/plans` as that issuer and compare the catalog with the policy. Persist a `request_key` for each write. For reset and replacement, also supply the current grant revision as `expected_revision`. [Business accounts](EXTERNAL_BILLING_ACCOUNTS.en.md)
- For a new billed web entry, check `billing.mode=account_plan` and `billing.ticket_version=3` at `GET /chat/{entry}/config` before switching the host's signer. Existing `usage_plan` entries use v2 web tickets. For client-declared functions, enable support per model service and read its advertised capability from the model directory. [Embedded chat](CHAT_ENTRY_BILLING.en.md)

## Install the business SDK

Download the selected archive and the release's [SHA256SUMS.txt](https://github.com/bailinghub/bailinghub/releases/download/v0.12.0/SHA256SUMS.txt). Compare the archive's SHA-256 against its named entry.

| Runtime | Installation |
| --- | --- |
| PHP 8.1+ | Extract the [PHP archive](https://github.com/bailinghub/bailinghub/releases/download/v0.12.0/bailing-connect-php.tgz). Configure a local Composer path repository as shown in the [package guide](../sdk/php/README.md). |
| PHP 7.3-compatible | Extract the [PHP 7 archive](https://github.com/bailinghub/bailinghub/releases/download/v0.12.0/bailing-connect-php7.tgz) and follow its [package guide](../sdk/php7/README.md). |
| Node | Download the [Node archive](https://github.com/bailinghub/bailinghub/releases/download/v0.12.0/bailing-connect-node.tgz) and run `npm install ./bailing-connect-node.tgz` in the consuming application. Import the billing client from `@bailinghub/connect/usage`. |
| Python, Go, Java, .NET | Follow the language-specific instructions in the [tagged SDK source](https://github.com/bailinghub/bailinghub/tree/v0.12.0/sdk). These SDKs sign web tickets. Use the v2 HTTP API for plan management. |

Both PHP packages also provide model listing, regular and streamed requests, and original-operation lookup. Use HTTP for model tool discovery and execution. Upgrade the relevant SDK after the target Core advertises the capability you need.

## Roll back and reconcile

Stop new requests and all writers. Drain accepted requests and preserve grants, credential records and settlement receipts created after the upgrade. An old application may reject a database containing newer migration records. Verify the application and database combination on a copy first. If restoration is necessary, restore the application, configuration and databases to a consistent backup point. Preserve migration history. Reconcile model usage and downstream operations after that point by their original IDs before resubmitting any work. [Release notes](RELEASE_NOTES_v0.12.0.en.md)
