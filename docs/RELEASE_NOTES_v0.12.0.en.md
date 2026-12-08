# Core v0.12.0 · Manage and use model plans from your application

[简体中文](RELEASE_NOTES_v0.12.0.md)

An application can now provision a model plan for a project and share its allowance between project members and scheduled jobs. The application supplies a stable billing reference, even before anyone first signs in. BailingHub resolves the reference within the authenticated issuer, checks model access and records actual consumption. The application owns user identity, retail prices, payments and refunds.

## Give operators control over plans

Administrators choose which templates, model services and operations a trusted issuer may use. An application can list eligible templates, grant a plan and read the permitted actions and replacement templates for an account. Resetting the allowance preserves the expiry. Replacing a plan applies the new template's allowance and term. After a timeout, replay the original parameters and request key to recover the receipt. For existing v1 integrations, administrators can also delegate individual reset or replacement rights for a specific Hub-owned plan. [Business account API](EXTERNAL_BILLING_ACCOUNTS.en.md) · [Delegated management](ISSUER_BILLING_DELEGATION.en.md)

## Charge web assistants and background jobs to an account

A shared chat entry can follow the account signed by the application's backend. Visitors sharing an allowance retain their individual access to results. A background job can use a scoped model key. Administrators can inspect the plan owner, expiration and model credentials in the console and revoke specific keys or tickets. [Embedded chat billing](CHAT_ENTRY_BILLING.en.md) · [Model access for existing organization accounts](ORGANIZATION_MODEL_ACCESS.en.md)

## Follow a tool call through settlement

For a chat service that supports client functions, hosts can declare functions in regular or streamed requests and associate each result with its `tool_call_id`. The v2 model tool directory lists the tools permitted for the current account and credential. For example, when the model asks to generate an image, the host submits a tool operation and uses its original `operation_id` to recover the image and the billed amount. Requests already dispatched settle at actual cost. Concurrent in-flight work can therefore take consumption above the period allowance. [Model tools and operation recovery](EXTERNAL_BILLING_ACCOUNTS.en.md)

## Upgrade and SDKs

Upgrades from v0.11.1 require migrations 069–075. Existing accounts, grants and historical ledger entries are preserved. Enable v2 per issuer when ready. The PHP 8.1+, PHP 7.3-compatible and Node SDKs include plan-management methods. All seven business SDKs support v3 web ticket signing. Use the versioned release assets or source tag. [Upgrade guide](UPGRADE_v0.12.0.en.md) · [v0.12.0 downloads](https://github.com/bailinghub/bailinghub/releases/tag/v0.12.0)
