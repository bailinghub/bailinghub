# Core release security checklist

Apply this checklist to every release after v0.12.2. The release maintainer records the candidate commit, checks and dispositions in the release review. Keep sensitive evidence in the private reporting channel.

1. Inspect dependency and lockfile changes, including new install scripts, source locations, bundled code and licenses. Run `npm run audit:deps`, `npm run notices:check`, `npm run docx:vendor:verify-upstream` and `npm run sdk:artifacts:check`. Reconcile the three tracked archives with their source trees.
2. Review dependency findings and available static analysis results against [the release policy](../../SECURITY.md#release-security-policy). Record the tool, rule or advisory, severity, affected paths, decision, responsible reviewer and evidence. Record checks that did not run. A skipped scan cannot establish that the code is free of findings.
3. Stop for a blocking result. After a fix, rerun the affected checks and record the result on the new commit. A false positive or unaffected assessment needs reproducible evidence. Never use a manual assessment to bypass a failing automated check.
4. Run `npm run release:check`, inspect skipped tests and check the [build](../../BUILDING.md). Test the final package in a clean consumer. Verify the tag CI and image jobs, npm package and SDK assets against [the release verification guide](VERIFY_RELEASE.md).

| Candidate commit | Check and version | Finding / severity | Disposition and evidence | Reviewer | Retest |
| --- | --- | --- | --- | --- | --- |
| | | | | | |
