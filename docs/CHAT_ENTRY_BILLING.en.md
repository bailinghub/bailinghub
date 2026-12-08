# Charge embedded chat to a business account plan

[简体中文](CHAT_ENTRY_BILLING.md)

One chat entry can serve multiple paying accounts. On the host's backend, determine `account_id` (the payer) and `actor_ref` (the current visitor) from the authenticated business context. Core matches the account reference inside the issuer's namespace. Visitors can share the same allowance and still have separate access to conversations, asynchronous results and business tools.

## Configure the entry

In the chat entry editor, select an enabled business ticket signer and a built-in LLM route. Enable plan billing and choose a usage issuer with `accounts:use` and a permitted chat model.

- **Follow the account signed by the business backend.** Each ticket identifies the billing account for that visit. Use this for one entry shared across accounts.
- **Fixed business account.** Select a reference with an active plan for the issuer. Every ticket must match that reference.

`GET /chat/{entry}/config` returns `billing.mode=account_plan` and `billing.ticket_version=3`. The entry dispatches to its configured chat model. Its service must be in the plan and have available allowance. Billed entries support text and multiple rounds with business tools. Disable rolling summaries and unbind knowledge bases on the entry route. Their additional model calls do not participate in entry billing.

## Issue a web ticket from the backend

1. Identify the payer and visitor from the application's authenticated context. Use a stable reference for each visitor within the issuer and account, up to 64 UTF-8 bytes. Authorize any business tools for this visitor. Validate any entry or account selection supplied by the browser.
2. Call `POST /usage/v2/model-tickets` using issuer authentication. Send `account_id`, `actor_ref`, `request_key` and optionally `service_id`. Replay a transport failure using the original key. To renew, retain the account and visitor and create a new issuance key.
3. Sign the web ticket with the secret of this entry's business ticket signer. Return `{ticket, contextKey}` to the browser with `Cache-Control: no-store`. Keep the model bearer, issuer credential and signing secret on the backend.

```php
$receipt = $usage->issueAccountTicket([
    'request_key' => $issuanceKey,
    'account_id' => $billingRef,
    'actor_ref' => $visitorRef,
    'service_id' => $entryServiceId,
]);
$ticket = \Bailing\Connect\Ticket::signAccountTicket($entrySecret, $entryKey, $receipt);
$contextKey = hash('sha256', json_encode(
    [$entryKey, $receipt['issuer_id'], $billingRef, $visitorRef], JSON_THROW_ON_ERROR
));
header('Cache-Control: no-store');
header('Content-Type: application/json');
echo json_encode(['ticket' => $ticket, 'contextKey' => $contextKey], JSON_THROW_ON_ERROR);
```

Node and Java expose `signAccountTicket`, Python uses `sign_account_ticket`, and Go and .NET use `SignAccountTicket`. Arguments are the entry signing secret, entry key and model ticket receipt. The Go receipt type is `AccountModelTicket`. The SDK requires an active ticket and caps the web ticket at five minutes or the ticket's remaining lifetime, whichever is shorter.

## Connect the widget

```js
window.BailingChatBilling = {
  async getSession({ entry, refresh, signal }) {
    const response = await fetch('/assistant/session', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entry, refresh }),
      signal,
    });
    if (!response.ok) throw new Error('Could not obtain a web ticket');
    return response.json();
  },
};
```

Load the normal `widget.js` with `data-entry`. Before switching payer, visitor or signing out, call `window.BailingChat?.invalidateBillingContext?.()` synchronously. The widget discards results from the old context. Already-dispatched calls still settle against the original account. Send tickets over HTTPS in request bodies. Configure the ticket endpoint and reverse proxy to omit request and response bodies from logs.

## Submit, recover and settle

- Submit `POST /chat/{entry}` with `ticket`, `request_key`, `thread_id` and `message`. For a form, use `interaction_response` with its `submission_id`. Replays use the same key and content. Changing the content under the same key returns 409.
- Read `POST /chat/{entry}/jobs/{jobId}/result` with `{ticket}` and `POST /chat/{entry}/history` with `{ticket, thread_id}`. A new ticket can recover the same visitor's results within the same entry, issuer and billing account.
- Each model dispatch rechecks issuer, account, ticket, service, plan and allowance. The rounds before and after a tool call each have an `operation_id`. The business tool independently checks the signature and visitor's permissions. Model receipts include the business `account_id`, `actor_type=account_credential`, the signed `actor_ref` and `user_id=null`.
- Obtain a new web ticket when it is missing, expired or revoked. An expired plan returns `SUBSCRIPTION_EXPIRED`. Exhausted allowances return `ALLOWANCE_INSUFFICIENT` or `QUOTA_WINDOW_EXHAUSTED`.

## Identify the wire version

A business account web ticket has the form `v3.<payload>.<signature>`. The payload is UTF-8 JSON in unpadded base64url. It contains `uid` equal to the ticket's `actor_ref`, `exp` in Unix seconds, `entry_key` and `billing: {issuer_id, account_id, ticket_id}`. Compute the signature as lowercase hexadecimal HMAC-SHA256 over `v3.<payload>` using the entry signing secret. Core resolves the ticket ID and verifies the visitor and paying account on each request.

An entry advertising `billing.mode=usage_plan` and `ticket_version=2` references a v1 usage session. When moving to a business account, provision its plan under the selected issuer, update the host signer, then switch the entry. Existing v2 web tickets use the PHP `Ticket::signBilling` helper. [Existing session example](../sdk/php7/examples/chat-billing.php) · [Business account API](EXTERNAL_BILLING_ACCOUNTS.en.md)
