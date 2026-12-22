# Public security assessment evidence

The `Publish security assessment evidence` workflow evaluates the public
`bailinghub/bailinghub` repository against OSPS Baseline 2026-08, including
maturity levels 1, 2 and 3. It uses the signed `openssf/github-repo` evaluator
version 0.33.2 and the official GRC reusable publisher.

The publishing destination is
[bailinghub/core](https://grc.store/targets/bailinghub/core).
Compare the reported revision and workflow URL before reusing a result.

## Identity and permissions

Only this repository's `refs/heads/main` is bound to the corresponding GRC
namespace. The reusable workflow isolates the evaluator (read-only repository
token) from the signing/publishing job (OIDC). No long-lived credential or
organization administrator token is provided. Source code licenses are
unchanged; published assessment output uses CC0-1.0.

The [v2 publisher](https://github.com/revanite-io/pvtr-publish-results/releases/tag/v2.0.0)
submits a signed bundle to staging. GRC checks the bundle before adding it
to the public history. The caller grants only `contents: read` and
`id-token: write`. This workflow does not upload SARIF to code scanning.

GRC checks the exact `@v2` reference in the signing identity. A commit pin
would change that identity. On 2026-12-22 the tag resolved to
`3b3654eaf076bb6981159fe91225a392c403519e`.
Review any change to that reference before relying on later runs.

## Running and interpreting it

Pull requests modifying the workflow run an unsigned dry run. Manual runs
default to dry-run mode; select `dry_run=false` on main to publish. Evidence
document changes on main and the weekly schedule publish fresh assessments.
There is no production deployment or product release in this workflow.

The scanner reads GitHub repository state and the current default branch;
a dry run on a pull request does not assess the pull request's proposed source
as if it had already merged. Published coordinates carry the triggering main
commit, and each result also needs its collection time and repository evidence
checked when reviewing a possible concurrent branch update.

A green publishing job means a result was stored, not that the baseline passed.
Read each requirement's verdict, evidence, coverage and assessed scope.
Failed, Needs Review, Unknown and Not Run outcomes must remain visible.
The restricted token cannot observe every administrative control; supplement
such gaps with independently collected, current evidence.

Covering all maturity tags is not a claim of meeting Level 3, receiving
certification, or earning a Security Slam badge. The evaluator itself warns
that higher-level checks are less rigorously tested. Manual governance
requirements, including genuine non-author human review, cannot be satisfied
by an automated scan or by changing a status label.

## Reproduce the repository checks

Use the source revision listed in the report. [Build the source](../../BUILDING.md) and read the [interface map](../../API.md) and [trust boundaries](../../ARCHITECTURE.md). Check the [support scope](../../SUPPORT.md), [review policy](../../CONTRIBUTING.md#review-policy), [release policy](../../SECURITY.md#release-security-policy) and [verification guide](VERIFY_RELEASE.md) against the revision being evaluated.

Core tracks two PHP SDK archives and one library-only DOCX archive so an installation can consume the same inputs. To review the archive finding, run the following in a clean checkout with Node.js, npm and PHP available.

```sh
npm ci
npm run sdk:artifacts:check
npm run docx:vendor:check
npm run docx:vendor:verify-upstream
```

The SDK check compares the packaged files with their source trees. The DOCX checks compare the library distribution with the vendored sources and verify its upstream input. Preserve the exact commit and results. A successful comparison provides evidence for a manual review. The scanner may still flag the presence of archives.
