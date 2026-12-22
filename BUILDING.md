# Build BailingHub Core from source

Use Node.js 22 and npm. Start in a clean directory. For a release build choose an exact tag on the [release page](https://github.com/bailinghub/bailinghub/releases), then [verify the source and package](docs/security/VERIFY_RELEASE.md).

```sh
git clone https://github.com/bailinghub/bailinghub.git
cd bailinghub
git checkout --detach v0.12.2
npm ci
npm run typecheck
npm test
npm run package:build
```

Core runs TypeScript with `tsx`. The type check emits no server binary. The build installs the console's locked dependencies and writes static files to `web/console/`. To check the contents of the distributable, run the following from the same checkout.

```sh
npm run package:artifact:check
npm pack --dry-run --json
```

The artifact check builds a package and exercises its public exports in isolation. Keep the root dependencies installed when packing. The package bundles the DOCX library and its runtime dependencies. A source archive alone does not contain that installed dependency tree.

For a running system follow the [quickstart](docs/QUICKSTART.en.md). Integration tests may require a disposable MySQL 8 instance, Docker Compose or separate credentials. Inspect skipped cases before claiming coverage. For the full release process see the [release checklist](docs/security/RELEASE_CHECKLIST.md).
