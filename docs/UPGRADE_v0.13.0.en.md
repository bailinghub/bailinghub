# Upgrade to BailingHub Core v0.13.0

[简体中文](UPGRADE_v0.13.0.md) · [Release notes](RELEASE_NOTES_v0.13.0.en.md)

## From v0.12.3

No new SQL migration, document re-embedding or business SDK update is required. For earlier releases, also review [v0.12.0 migrations](UPGRADE_v0.12.0.en.md), [the initial MySQL connection](UPGRADE_v0.12.2.en.md) and [existing attachments and caches](UPGRADE_v0.12.3.en.md).

Pause new requests, drain in-flight tasks and back up configuration, the database, volumes and previous release. Use the path that matches your installation.

| Installation | Steps |
| --- | --- |
| Source | Check out `v0.13.0` in a clean directory. Run `npm ci` and `npm run package:build`. Retain external configuration and persistent directories. |
| npm host | Run `npm install --save-exact bailinghub@0.13.0` in the host project, check the lockfile and rebuild. |
| Container | Use the [versioned Compose file](../docker-compose.images.yml), check image overrides, pull `bailinghub:0.13.0` and recreate the application container with the existing volumes. |

Start the service as usual. Check the version at `/health` and readiness with no pending migrations at `/health/ready` before resuming traffic. Verify a familiar question and chat history with the previous settings.

## Enable features in stages

- Existing routes default to vector retrieval and the reference policy. Compare an exact term, a question spanning two versions and a question with no documented answer. Hybrid retrieval reuses vectors and builds a keyword index on demand. The vector threshold applies only to the vector branch.
- Before enabling reranking, confirm that the provider may receive the question, any page hints, candidate titles and passage text. Add and verify a dedicated reranking credential. Start with 8 passages. Each subquestion may incur a separate request. Answer previews also consume model calls. Comparisons do not change route settings.
- Scope allowed sources and test explicit and ambiguous versions. Check titles, citations and follow-up questions that switch scope. Treat `references[].cited` and `source_label` as optional. Strict mode checks the complete response before presenting it. Measure the wait for first output. See the [console guide](user-guide/console-map.en.md) and [client contract](AGENT_CLIENT_RUNTIME_API.en.md).
- Send another question and check the recent conversation preview. Inspect a notification-only thread and an existing approval detail without deciding it.

## Rollback

To adjust results, select vector retrieval, turn off reranking and restore the reference policy. To revert binaries, pause and drain requests and export the latest configuration. Use the new version to remove unsupported fields, scopes and reranker credentials or restore a compatible configuration while retaining necessary later edits. Restore the previous application and console. Check readiness, chat, citations and approvals before resuming traffic. Preserve subsequent business records.

## Install the business SDK

Download the selected archive and the release's [SHA256SUMS.txt](https://github.com/bailinghub/bailinghub/releases/download/v0.13.0/SHA256SUMS.txt). Compare the archive's SHA-256 against its named entry.

| Runtime | Installation |
| --- | --- |
| PHP 8.1+ | Extract the [PHP archive](https://github.com/bailinghub/bailinghub/releases/download/v0.13.0/bailing-connect-php.tgz). Configure a local Composer path repository as shown in the [package guide](../sdk/php/README.md). |
| PHP 7.3-compatible | Extract the [PHP 7 archive](https://github.com/bailinghub/bailinghub/releases/download/v0.13.0/bailing-connect-php7.tgz) and follow its [package guide](../sdk/php7/README.md). |
| Node | Download the [Node archive](https://github.com/bailinghub/bailinghub/releases/download/v0.13.0/bailing-connect-node.tgz) and run `npm install ./bailing-connect-node.tgz` in the consuming application. Import the billing client from `@bailinghub/connect/usage`. |
| Python, Go, Java, .NET | Follow the language-specific instructions in the [tagged SDK source](https://github.com/bailinghub/bailinghub/tree/v0.13.0/sdk). These SDKs sign web tickets. Use the v2 HTTP API for plan management. |

Both PHP packages also provide model listing, regular and streamed requests, and original-operation lookup. Use HTTP for model tool discovery and execution. Upgrade the relevant SDK after the target Core advertises the capability you need.
