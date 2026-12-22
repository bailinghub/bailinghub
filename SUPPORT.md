# BailingHub Core support

Security fixes target the **latest public release line** on the [official releases page](https://github.com/bailinghub/bailinghub/releases/latest). When a newer line replaces it, upgrade to that line for security fixes. Older tags remain available for comparison and recovery. There is no separate long-term support window or guaranteed backport schedule.

- Before upgrading, read the release's upgrade guide, back up persistent state and test restoration. Check [deployment diagnostics](docs/DEPLOYMENT_DIAGNOSTICS.en.md) before restoring traffic.
- For reproducible bugs, [open an issue](https://github.com/bailinghub/bailinghub/issues/new/choose) with the version, deployment mode, minimal example, expected result and actual result. Remove credentials, customer data and private logs.
- For suspected vulnerabilities, use [private reporting](SECURITY.md#reporting-a-vulnerability). The three-business-day target covers acknowledgement. Resolution depends on triage, impact and verification.

Independent adapters, hosted services and applications have their own release schedules. Check their compatibility with the exact Core version you intend to run.
