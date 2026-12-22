# Verify a BailingHub Core release

Start at [bailinghub/bailinghub](https://github.com/bailinghub/bailinghub) and the [bailinghub npm package](https://www.npmjs.com/package/bailinghub). Choose the release yourself. Do not take an untrusted download's copy of a checksum as your only reference.

## Check repository and signer identity

Use a clean clone from the expected HTTPS URL, Git, GitHub CLI and npm. The example checks v0.12.2. Replace the version consistently for another release.

```sh
set -eu
version=0.12.2
repo=bailinghub/bailinghub
test "$(git remote get-url origin)" = "https://github.com/$repo.git"
commit=$(git rev-parse "refs/tags/v$version^{commit}")
test "$(gh api "repos/$repo/commits/v$version" --jq .sha)" = "$commit"
gh api "repos/$repo/commits/$commit" --jq '{author:.author.login,committer:.committer.login,verified:.commit.verification.verified,reason:.commit.verification.reason}'
test "$(gh api "repos/$repo/commits/$commit" --jq .commit.verification.verified)" = true
npm view "bailinghub@$version" name version repository.url gitHead dist.integrity dist.signatures --registry=https://registry.npmjs.org
test "$(npm view "bailinghub@$version" gitHead --registry=https://registry.npmjs.org)" = "$commit"
```

Open the commit on GitHub, inspect its Verified badge, associated pull request, base branch, author and checks. Compare the author with [project governance](../../GOVERNANCE.md) and [listed maintainers](../../security-insights.yml). For v0.12.2, [PR #97](https://github.com/bailinghub/bailinghub/pull/97) was merged through GitHub. The commit signer is GitHub's web flow. The annotated tag itself is unsigned. A verified commit alone cannot establish who uploaded a package.

## Verify npm registry signatures

Use a current npm CLI in a new directory. Keep lifecycle scripts disabled until the package is verified.

```sh
mkdir verify-core
cd verify-core
npm init -y
npm install --save-exact --ignore-scripts --no-fund --no-audit --registry=https://registry.npmjs.org bailinghub@0.12.2
npm audit signatures --registry=https://registry.npmjs.org
node -p "require('./package-lock.json').packages['node_modules/bailinghub'].integrity"
```

Require a successful command and compare the printed integrity with the registry value above. [npm verifies registry signatures](https://docs.npmjs.com/about-registry-signatures/) over package name, version and integrity. Check the exact package's metadata. An attestation count for the dependency tree cannot establish provenance for Core. The registry signature is issued by the registry. It does not authenticate an individual maintainer or cover GitHub attachments.

## Check SDK files

Download the three SDK archives, manifest and checksum file from the same [release](https://github.com/bailinghub/bailinghub/releases). In that directory run `shasum -a 256 -c SHA256SUMS.txt`. Compare the manifest's `tag` and `sourceCommit` to the tag and commit above. Checksums detect differences against the manifest. There is no separate maintainer signature on this checksum file.

Stop before installing if a source, signer, integrity or checksum check fails or expected evidence is missing. Preserve the version, URLs and digests and report a suspected integrity problem [privately](../../SECURITY.md#reporting-a-vulnerability).
