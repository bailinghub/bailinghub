# Provision and use a plan by business account reference

[简体中文](EXTERNAL_BILLING_ACCOUNTS.md)

The trusted application backend chooses which account pays and sends its stable reference as `account_id`. An operator can provision a plan before the first login. BailingHub manages the model templates, entitlements, allowances and ledger. The application identifies its users, authorizes operators and manages retail prices, payments and refunds.

## Choose references and authorize the issuer

A billing account is identified by the authenticated issuer and its exact external reference. Core accepts 1–128 UTF-8 bytes. It preserves case, leading zeroes, internal spaces and Unicode representation and rejects control characters and surrounding whitespace. Use a durable reference dedicated to the same payer throughout the life of the ledger. If several applications share an issuer, assign references within that shared namespace. Separate issuers may reuse the same reference independently.

In the console's usage access settings, select the issuer and configure the permitted account actions, plan templates and model services. Authorize every model service in a permitted template. This policy applies to that issuer's business references, including references first presented at grant time.

For a shared allowance, pass the same billing reference for every participant and a stable `actor_ref` for each visitor who needs to recover their own result. A service task can use a scoped key. A web entry can follow the billing account signed by the host or use a fixed account. Revoke access or change the reference when the business subject changes. [Embedded chat](CHAT_ENTRY_BILLING.en.md)

## Grant and manage plans

The application can associate a template with its own retail product and set the sale price independently. Periodic plans carry a period allowance and billing multiplier. For a one-time credit plan, `priceUsd` sets its initial allowance. Changing the retail price does not alter granted entitlements. Each account has one current grant. Use the issuer credential from your backend. Send JSON and URL-encode references in query strings.

| HTTP request | Issuer permission | Input or result |
| --- | --- | --- |
| `GET /usage/v2/billing/plans` | `usage:read` | `items` lists enabled templates the issuer may grant or use for replacement. |
| `POST /usage/v2/billing/grants` | `accounts:grant` | `account_id`, `plan_id`, `request_key` |
| `GET /usage/v2/billing/summary?account_id=…` | `usage:read` | Current plan, balance, expiry, overage, pending settlements and `management.actions`. |
| `POST /usage/v2/billing/replacements` | `accounts:replace` | `account_id`, `plan_id`, `request_key`, `expected_revision`. The new template determines the allowance and term. |
| `POST /usage/v2/billing/resets` | `accounts:reset` | `account_id`, `request_key`, `expected_revision`. Restore the current grant's allowance and preserve its expiry. |
| `POST /usage/v2/billing/controls` | `accounts:control` | `account_id`, `request_key`, `expected_revision`, `state`. Accepted states are `suspended` and `active`. |

First grant returns `outcome=granted`. A distinct grant request on an account that already has a grant returns `already_has_plan` and the current grant, including suspended or expired grants. To renew an expired plan, explicitly replace it with an authorized template, which may be the same one. For an account that has never been provisioned the summary returns 404. Use the issuer's catalog to prepare the first grant.

Use `management.actions` to render the operations that apply to the account. Each of `grant`, `replace`, `reset`, `suspend` and `resume` provides `allowed` and `reason`. Grant and replacement also include `plan_ids`. Core checks authorization again on writes. For replacement and reset, `expected_revision` refers to the **current grant**. A grant selects a template by `plan_id`.

Persist the request key and unchanged parameters before calling Core. The issuer's grant, replace, reset and control operations share a request-key namespace. After a timeout, replay the exact POST to recover its receipt. Reusing the key with changed parameters or supplying a stale grant revision on a new operation returns 409. If privileges have been revoked, current authorization applies to replay. If a first login races the grant and ticket issuance is denied, retry issuance after the grant completes.

## Use a credential

An application with `accounts:use` can call `POST /usage/v2/model-tickets` for a 15-minute ticket. An issuer with `accounts:keys` can call `POST /usage/v2/model-keys` for a key with a default lifetime of 30 days or a valid explicit `expires_at`. Both require `account_id` and `request_key` and can restrict access to one `service_id`. A ticket may include `actor_ref`. A key grants its holders access to the key's results. Keep credentials on the authorized side of the application's trust boundary.

```php
use Bailing\Connect\UsageClient;
use Bailing\Connect\UsageModelClient;

$issuer = new UsageClient($coreUrl, $issuerSecret);
$grant = $issuer->grantAccountPlan([
    'account_id' => $billingRef, 'plan_id' => $planId, 'request_key' => $grantKey,
]);
$summary = $issuer->getAccountPlanSummary($billingRef);

// After the application authorizes this visitor for the account:
$ticket = $issuer->issueAccountTicket([
    'account_id' => $billingRef, 'actor_ref' => $visitorRef,
    'request_key' => $ticketKey, 'service_id' => $serviceId,
]);
$model = new UsageModelClient($coreUrl, $ticket['credential']);
$receipt = $model->requestModel([
    'operation_id' => $operationId, 'service_id' => $serviceId,
    'messages' => [['role' => 'user', 'content' => 'Hello']],
]);
```

Use GET or DELETE on `/usage/v2/model-tickets/{id}` and `/usage/v2/model-keys/{id}` to inspect metadata or revoke. Rotate with `POST /usage/v2/model-keys/{id}/rotate`, sending `request_key`, `expected_revision` and optionally a new expiry. After an issuer or account revision invalidates a credential, issue a new one under current authorization.

With a model credential, use `GET /usage/v2/model/models`, `POST /usage/v2/model/requests`, `POST /usage/v2/model/requests/stream` and `GET /usage/v2/model/requests/{operation_id}`. Persist the operation ID and original input before dispatch. Keep account, issuer and actor reference stable across ticket renewal to recover that actor's results. An unbound ticket scopes results to that ticket. Key rotation preserves the original key's result ownership.

Core checks current credential, issuer, account, model, grant and available allowance before dispatch. Dispatched work settles at actual cost against the original grant and period, including after revocation, suspension or replacement. Concurrency may cause an overage, reported as `overageUsd`. Resolve pending or unknown results by looking up the original operation.

## Discover and execute model tools

Inspect `model_gateway.model_tools` at `GET /usage/v2/capabilities`. With `directory` and `execution` enabled, authenticate with the account model ticket or key.

| Operation | Wire contract |
| --- | --- |
| Discover | `GET /usage/v2/model/tools` lists ready tools enabled by the plan, issuer and credential. Read `service_id`, `tool.name`, `tool.description` and `tool.input_schema`. |
| Execute | `POST /usage/v2/model/tools/requests` takes `operation_id`, `service_id`, `arguments` and optional `conversation_id` and `turn_id`. |
| Recover | `GET /usage/v2/model/requests/{operation_id}`. A completed result exposes `response.outputs`. Read `billed_usd` after `billing_state=settled`. |

For a chat service with `client_function_calling.supported=true`, convert the tool directory into function declarations for the model. When the model returns a structured call, match its name to a directory service, validate its arguments, persist an operation ID for that call and execute it. Return the output to the assistant in a `role=tool` message carrying its original `tool_call_id`. Keep parallel calls separate. An image tool and the chat rounds have distinct receipts.

After HTTP 202, a disconnect or a restart, query the original operation. Replays use the same ID and arguments. Changed parameters return HTTP 409. A renewed ticket needs the same issuer, account and stable actor, with access to the tool service. If a ticket is restricted to the chat service, obtain a separate ticket for the tool under the same actor and account.

## Console, installation and existing accounts

Open the account usage list to inspect a business reference's plan, issuer, expiry and recent charges. Credential inspection in access settings requires `usage:read` and `usage:issuers`. Revocation also requires `usage:write` and `usage:adjust`. Credential metadata remains available after the initial secret delivery.

Migrations 073–075 create the empty issuer-to-reference mapping and preserve historical attribution. Confirm `supported=true` at `GET /usage/v2/capabilities` before issuing plans. Existing requests can finish settling against their original grants. PHP, PHP 7 and Node provide plan-management and credential-lifecycle helpers. Both PHP packages also expose regular and streaming model requests and lookup. All the HTTP endpoints are available to other languages. [Upgrade and SDK downloads](UPGRADE_v0.12.0.en.md)
