# Issuer billing and delegation

A trusted downstream service can issue a plan to an authorized personal or organization account. A Hub administrator can also delegate selected actions on a Hub-owned grant for a specific account. The issuer, administration console, and client all read the same grant, balance, and expiry. [中文](ISSUER_BILLING_DELEGATION.md)

## Identity and scope

A session identifies both the user and the billing account. Organization members exchange their own identities with the organization's `account_id`. The Hub verifies issuer scope and membership. The downstream service maintains the association between its business entities and Hub account IDs. Keep issuer credentials on the trusted backend.

Apply migration `069_issuer_billing_policy.sql` using the existing schema migrator. The four tables start empty. Existing issuers retain their prior catalog, scope, and ownership rules until an administrator configures a policy.

| Administrator API | GET | PUT |
| --- | --- | --- |
| `/admin/api/usage/issuers/{issuerId}/billing-policy` | Current policy and revision | Full desired `permissions`, `account_ids`, `plan_ids`, and `service_ids` |
| `/admin/api/usage/issuers/{issuerId}/billing-delegations/{accountId}` | Current actions and separate delegation revision | `operations` can contain `reset`, `replace`, or both. An empty array revokes an existing delegation |

Both PUT requests require `request_key` and the corresponding configuration's `expected_revision` (0 for initial registration). The administrator needs `usage:write`, `usage:issuers`, and `usage:adjust`. Updates preserve the issuer ID and credential. Additive scope changes retain current usage sessions. Narrowing existing identity permissions or account/service scope requires exchanging a fresh session.

Reading the catalog and summary requires `usage:read`. Grant, replacement, and reset require both `entitlements:write` and `allowance:grant`. Include any ongoing identity permissions and exchange services in policy updates. An issuer with a policy can issue only approved plan IDs whose entire service set is authorized, even when multiple plans share the same models. It can still read summaries for its own existing personal accounts. Delegations apply to Hub-owned grants for the specified issuer and account until revoked. Removing the account from scope makes the delegation unusable; clear its actions for permanent revocation.

## Downstream calls

`getBillingSummary(accountId)` includes `management.actions.grant`, `replace`, and `reset` in issuer responses. Each reports `allowed` and `reason` (`null` when allowed). Grant and replacement also return eligible target `plan_ids`. On older servers without these fields, preserve previously supported owner operations and keep delegated actions disabled. The server rechecks authorization on every write.

| Action | SDK call | Result |
| --- | --- | --- |
| Grant | `grantBillingPlan(accountId, {request_key, expected_revision: 0, plan_id})` | Creates an issuer-owned grant for an account with no current grant |
| Replace | Same method with the current grant revision and an eligible new plan ID | Applies the new template's allowance and expiry terms. A delegated replacement retains `sourceOwner=hub` |
| Reset | `resetBillingAllowance(accountId, {request_key, expected_revision})` | Restores the active grant's original allowance and retains its expiry, history, and accounting for previously dispatched requests |

Permission to reset an existing grant checks its service scope independently of permission to issue that plan. Delegation grants only the enumerated actions; grants owned by another issuer remain under that issuer's control.

Persist the account, operation, request key, and exact input before sending. Reuse the stored input after a lost response. New write receipts expose `accountId`, `planId`, `revision`, `expiresAt`, `sourceOwner`, `actorSource`, and `operation`. A delegated reset has `sourceOwner=hub`, `actorSource=issuer:<issuerId>`, and `operation=reset`. The grant and its single audit entry commit together.

| Write outcome | HTTP | Code |
| --- | --- | --- |
| Account outside write scope | 403 | `USAGE_ACCOUNT_FORBIDDEN` |
| Target plan outside issuance scope | 403 | `USAGE_PLAN_NOT_ALLOWED` |
| Missing or revoked delegation for the action | 403 | `USAGE_DELEGATION_REQUIRED` |
| Grant belongs to another issuer | 403 | `USAGE_SOURCE_CONFLICT` |
| Stale grant revision | 409 | `USAGE_REVISION_CONFLICT` |
| Same request key with different input | 409 | `USAGE_IDEMPOTENCY_CONFLICT` |

The [PHP example](../sdk/php7/examples/delegated-billing.php) prepares a request and submits a saved operation.
