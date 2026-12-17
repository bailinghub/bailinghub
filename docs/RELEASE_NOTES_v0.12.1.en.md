# BailingHub Core v0.12.1 · Console development server security update

[简体中文](RELEASE_NOTES_v0.12.1.md) · [Upgrade and SDK downloads](UPGRADE_v0.12.1.en.md) · [Previous release](RELEASE_NOTES_v0.12.0.en.md)

Developers sometimes make a local console available to other devices on their network. The [Vite advisory GHSA-p4f5-76q4-ffq7](https://github.com/vitejs/vite/security/advisories/GHSA-p4f5-76q4-ffq7) describes a remote code execution risk when an affected development server is exposed to the network.

This patch updates the console development dependency and lockfile from Vite 6.4.5 to 6.4.6. Stop the old development server, reinstall dependencies from the new source and restart it if needed. Serving the compiled console as static files does not start the Vite development server.

Upgrading from v0.12.0 requires no new migrations, configuration changes or business SDK updates. Application APIs and plan behavior are unchanged.
