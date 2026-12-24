# Upgrade to BailingHub Core v0.12.3

[简体中文](UPGRADE_v0.12.3.md) · [Release notes](RELEASE_NOTES_v0.12.3.en.md)

## From v0.12.2

Pause new requests, drain in-flight work and back up configuration, the database and persistent volumes. Keep a recoverable copy of the previous release. For a source installation, check out `v0.12.3` and run `npm ci` and `npm run package:build` at the repository root. For npm consumers, run `npm install --save-exact bailinghub@0.12.3`, review the lockfile and rebuild. For containers, check image overrides, pull `bailinghub:0.12.3` and recreate containers while retaining data volumes.

No new database migrations or business SDK updates are required from v0.12.2. For earlier releases, review the [v0.12.0 migrations](UPGRADE_v0.12.0.en.md) and [MySQL 8 first connection requirements in v0.12.2](UPGRADE_v0.12.2.en.md).

## Existing files

1. Route local file requests through Core. Serving the directory directly bypasses application policy. Existing local files receive the new headers on the next origin request without a rewrite.
2. New documents in COS and OSS receive download metadata. Save the inventory and current metadata before updating existing documents. Use `Content-Type: application/octet-stream`, `Content-Disposition: attachment` and `Cache-Control: no-store`. Preserve media previews and access permissions.
3. Check that the proxy, file origin and CDN retain these headers. Purge stale responses and retire or replace URLs that cannot be invalidated reliably. Prefer a separate file origin. See [uploaded files](QUICKSTART.en.md#uploaded-files).

## Verification and rollback

Restart and check `GET /version` and `GET /health/ready`. Use a non-sensitive document on the final file domain. Verify the same download policy on GET and HEAD, compare the downloaded contents and check image previews and text extraction. Public links remain public. Replace inline document views with download actions.

For rollback, restore the previous application and static assets while preserving persistent data. The previous release lacks this protection. Keep the download policy at the file serving layer or temporarily restrict access during rollback.

## Install the business SDK

Download the selected archive and the release's [SHA256SUMS.txt](https://github.com/bailinghub/bailinghub/releases/download/v0.12.3/SHA256SUMS.txt). Compare the archive's SHA-256 against its named entry.

| Runtime | Installation |
| --- | --- |
| PHP 8.1+ | Extract the [PHP archive](https://github.com/bailinghub/bailinghub/releases/download/v0.12.3/bailing-connect-php.tgz). Configure a local Composer path repository as shown in the [package guide](../sdk/php/README.md). |
| PHP 7.3-compatible | Extract the [PHP 7 archive](https://github.com/bailinghub/bailinghub/releases/download/v0.12.3/bailing-connect-php7.tgz) and follow its [package guide](../sdk/php7/README.md). |
| Node | Download the [Node archive](https://github.com/bailinghub/bailinghub/releases/download/v0.12.3/bailing-connect-node.tgz) and run `npm install ./bailing-connect-node.tgz` in the consuming application. Import the billing client from `@bailinghub/connect/usage`. |
| Python, Go, Java, .NET | Follow the language-specific instructions in the [tagged SDK source](https://github.com/bailinghub/bailinghub/tree/v0.12.3/sdk). These SDKs sign web tickets. Use the v2 HTTP API for plan management. |

Both PHP packages also provide model listing, regular and streamed requests, and original-operation lookup. Use HTTP for model tool discovery and execution. Upgrade the relevant SDK after the target Core advertises the capability you need.
