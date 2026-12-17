# Upgrade to BailingHub Core v0.12.1

[简体中文](UPGRADE_v0.12.1.md) · [Release notes](RELEASE_NOTES_v0.12.1.en.md)

## From v0.12.0

Preserve configuration, databases, persistent volumes and a recoverable previous build. Pause writes, drain requests and back up state. Use the `v0.12.1` source tag, `bailinghub@0.12.1` or the `bailinghub:0.12.1` image. Check explicit image overrides in Compose. This patch adds no migrations. For older releases, review the [v0.12.0 migration steps](UPGRADE_v0.12.0.en.md) first.

For console development, stop the previous Vite process and run these commands from the new source root.

```bash
npm ci
npm --prefix web-admin ci --include=dev
npm --prefix web-admin ls vite
npm run web-admin:check
```

Confirm that Vite resolves to 6.4.6. Start a development server only when needed and restrict access. Check `GET /version`, `GET /health/ready` and console asset loading before resuming traffic. If rollback is necessary, retain data and restore the prior application and configuration. Keep the older development server off the network.

## Install the business SDK

Download the selected archive and the release's [SHA256SUMS.txt](https://github.com/bailinghub/bailinghub/releases/download/v0.12.1/SHA256SUMS.txt). Compare the archive's SHA-256 against its named entry.

| Runtime | Installation |
| --- | --- |
| PHP 8.1+ | Extract the [PHP archive](https://github.com/bailinghub/bailinghub/releases/download/v0.12.1/bailing-connect-php.tgz). Configure a local Composer path repository as shown in the [package guide](../sdk/php/README.md). |
| PHP 7.3-compatible | Extract the [PHP 7 archive](https://github.com/bailinghub/bailinghub/releases/download/v0.12.1/bailing-connect-php7.tgz) and follow its [package guide](../sdk/php7/README.md). |
| Node | Download the [Node archive](https://github.com/bailinghub/bailinghub/releases/download/v0.12.1/bailing-connect-node.tgz) and run `npm install ./bailing-connect-node.tgz` in the consuming application. Import the billing client from `@bailinghub/connect/usage`. |
| Python, Go, Java, .NET | Follow the language-specific instructions in the [tagged SDK source](https://github.com/bailinghub/bailinghub/tree/v0.12.1/sdk). These SDKs sign web tickets. Use the v2 HTTP API for plan management. |

Both PHP packages also provide model listing, regular and streamed requests, and original-operation lookup. Use HTTP for model tool discovery and execution. Upgrade the relevant SDK after the target Core advertises the capability you need.
