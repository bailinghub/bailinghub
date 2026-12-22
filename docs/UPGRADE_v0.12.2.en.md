# Upgrade to BailingHub Core v0.12.2

[简体中文](UPGRADE_v0.12.2.md) · [Release notes](RELEASE_NOTES_v0.12.2.en.md)

## From v0.12.1

Keep configuration, data, persistent volumes and a recoverable previous build. Pause writes, drain requests and back up state. Use the `v0.12.2` source tag, `npm install --save-exact bailinghub@0.12.2` or the `bailinghub:0.12.2` image. Check explicit Compose overrides, pull the new image and recreate containers. Rebuild npm consumers with an updated lockfile. This patch adds no database migrations. For earlier versions, review the [v0.12.0 migration steps](UPGRADE_v0.12.0.en.md) first.

For source installations, run these commands at the root of the new checkout.

```sh
npm ci
npm --prefix web-admin ci --include=dev
npm ls mammoth mysql2
npm --prefix web-admin ls mammoth
npm run docx:vendor:check
npm run docx:test
npm run web-admin:check
```

Check for library build `1.12.3-bailinghub.1` and driver `3.27.0`. Restart the service and verify `GET /version`, `GET /health/ready`, console assets and DOCX imports before restoring traffic. To roll back, preserve the data and restore the previous application, assets and configuration. The earlier version remains subject to the advisories.

## Install the business SDK

Download the selected archive and the release's [SHA256SUMS.txt](https://github.com/bailinghub/bailinghub/releases/download/v0.12.2/SHA256SUMS.txt). Compare the archive's SHA-256 against its named entry.

| Runtime | Installation |
| --- | --- |
| PHP 8.1+ | Extract the [PHP archive](https://github.com/bailinghub/bailinghub/releases/download/v0.12.2/bailing-connect-php.tgz). Configure a local Composer path repository as shown in the [package guide](../sdk/php/README.md). |
| PHP 7.3-compatible | Extract the [PHP 7 archive](https://github.com/bailinghub/bailinghub/releases/download/v0.12.2/bailing-connect-php7.tgz) and follow its [package guide](../sdk/php7/README.md). |
| Node | Download the [Node archive](https://github.com/bailinghub/bailinghub/releases/download/v0.12.2/bailing-connect-node.tgz) and run `npm install ./bailing-connect-node.tgz` in the consuming application. Import the billing client from `@bailinghub/connect/usage`. |
| Python, Go, Java, .NET | Follow the language-specific instructions in the [tagged SDK source](https://github.com/bailinghub/bailinghub/tree/v0.12.2/sdk). These SDKs sign web tickets. Use the v2 HTTP API for plan management. |

Both PHP packages also provide model listing, regular and streamed requests, and original-operation lookup. Use HTTP for model tool discovery and execution. Upgrade the relevant SDK after the target Core advertises the capability you need.
