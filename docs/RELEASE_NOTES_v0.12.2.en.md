# BailingHub Core v0.12.2 · DOCX parser and MySQL driver security updates

[简体中文](RELEASE_NOTES_v0.12.2.md) · [Upgrade and SDK downloads](UPGRADE_v0.12.2.en.md) · [Previous release](RELEASE_NOTES_v0.12.1.en.md)

- [Mammoth](https://github.com/advisories/GHSA-fp33-4hh4-xjj5) moves from 1.12.0 to 1.12.3 to address a regular expression denial of service in DOCX style map parsing. This updates the library used for server text extraction and console knowledge base imports.
- [mysql2](https://github.com/advisories/GHSA-f763-mv98-7rv9) moves from 3.24.3 to 3.27.0 in the lockfile. The direct dependency now also requires at least 3.27.0. The advisory concerns client-side parameter escaping under MySQL's `NO_BACKSLASH_ESCAPES` mode.

Test MySQL 8 with a cold authentication cache. Both Compose files use a shared Unix socket. For external databases configure a trusted transport before upgrading.

Upgrading from v0.12.1 requires no new database migrations, API changes, billing configuration changes or SDK updates. Refresh the server dependencies and replace the built console assets together.
