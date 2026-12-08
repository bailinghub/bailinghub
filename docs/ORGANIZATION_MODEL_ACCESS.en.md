# Model keys and short sessions for existing organization accounts

[简体中文](ORGANIZATION_MODEL_ACCESS.md)

An existing v1 organization plan can pay for both employee sessions and unattended services. An employee signs in as usual. A service can use a direct organization model key, or its trusted backend can authenticate a device and exchange for a five-minute model session. Core validates the credentials, organization grant and plan it manages. The application owns device registration and authentication. For new integrations that supply a business reference, see [v2 business accounts](EXTERNAL_BILLING_ACCOUNTS.en.md).

## Authorize the issuer and organization

In the console's identity issuer settings, open organization model access. Select the organization and the entry service to grant this combination to the issuer. Both must be within the issuer's account and service scope. The entry service identifies the integration. Select the actual inference service from the organization's chat model catalog.

- **Direct key.** Under an active grant, issue a model key for the active plan. Deliver the initial secret securely to the authorized caller and use `Authorization: Bearer <organization-model-key>` for inference. One current key is available per binding. Optionally set an expiry. Without one, the key remains subject to rotation or revocation. A direct-key-only issuer may have an empty API permission list. All holders of a key share a service identity, result access and allowance.
- **Short session.** Grant the issuer `organization:exchange`. Once the backend authenticates the caller, it uses its own issuer credential and trusted organization and service mapping to request a five-minute credential.
- **Employee.** The existing `/usage/v1/sessions/exchange` flow verifies identity, membership and account access. Receipts identify an employee as `actor_type=user` with a `user_id`. For organization service keys and sessions, `actor_type=organization_service` and `user_id=null`. Receipts include the stable `principal_id`, `issuer_id` and paying `account_id`.

## API

Inspect `organization_service.supported` and `organization_service.direct_model_key` at `GET /usage/v1/capabilities`. Migration 071 enables organization sessions and 072 adds direct keys.

| Operation | Endpoint and input |
| --- | --- |
| Read or update the grant | `GET/PUT /admin/api/usage/issuers/{issuer}/organization-service-grants/{account}/{service}`. On write send `request_key`, `expected_revision` and `enabled`. |
| Inspect, issue, rotate or revoke a key | Append `/model-key` to the admin grant path. GET reads metadata. PUT takes `request_key`, `expected_revision` and `action` (`issue`, `rotate` or `revoke`). Issue and rotate accept optional `expires_at` in Unix milliseconds. Only the first successful issue or rotation returns the plaintext key. |
| Exchange for a short session | `POST /usage/v1/organization-sessions/exchange` with issuer authentication and `request_key`, `account_id`, `service_id`. Read `credential` and `session`. Retry the same exchange with its original key. Use a new key when requesting a new session after expiry. |
| Revoke a short session | `POST /usage/v1/organization-sessions/revoke` with issuer authentication and `session_id`, `account_id`, `service_id`. |
| List permitted chat models | `GET /usage/v1/model/models` with an organization model key or session. |
| Submit inference | `POST /usage/v1/model/requests` or `POST /usage/v1/model/requests/stream` with `operation_id`, `service_id` and `messages`. The streaming form uses SSE and returns an operation in the final frame. |
| Recover the original result | `GET /usage/v1/model/requests/{operation_id}` provides dispatch state, settlement, actual charge, actor type and available response. |

## Client-declared functions

Enable client functions for each supported chat model in its model service settings. Previously configured services start with this option off. Read `client_function_calling` in the model directory using the organization credential. Inspect `supported`, `max_tools`, `tool_choice_modes` and `parallel_tool_calls`. Treat a missing capability as disabled. Enable a provider route only when it returns structured function calls.

Submit `tools` and `tool_choice` in ordinary or streaming requests. To select a named function use `{"type":"function","function":{"name":"lookup"}}`. Include `provider_options.parallel_tool_calls` only when advertised. Preserve the provider's structured `message.tool_calls`, string arguments, nullable content and `finish_reason`. In streaming responses, `provider.data` carries text chunks from provider SSE. Parse complete events first, then assemble argument fragments by choice index and tool index. Treat ordinary text as text.

The host authorizes and executes its own functions. Return the original assistant message, including any provider-required reasoning fields, and a `role=tool` result with its `tool_call_id`. Allocate a new operation ID for the next inference round. Complete assistant history may include integer tool indices. Core correlates results by ID and removes these indices on dispatch. A retry of the same round reuses the original body and operation ID. Use the terminal `operation.response` to recover the completed response and avoid displaying it twice after live streaming. Exceeding advertised limits returns `USAGE_UNSUPPORTED_INPUT` before dispatch. A disabled function capability returns `USAGE_FORBIDDEN`.

## PHP and recovery

```php
use Bailing\Connect\UsageModelClient;

$model = new UsageModelClient($coreUrl, $organizationModelKey);
$directory = $model->listModels();
$operation = $model->requestModel([
    'operation_id' => $operationId,
    'service_id' => $chatServiceId,
    'messages' => [['role' => 'user', 'content' => 'Check the order count.']],
]);
$receipt = $model->getModelRequest($operationId);
```

A backend using a short session can pass the `credential` from `UsageClient::exchangeOrganizationSession()` to the same model client. For streaming, use `streamModel($input, $onEvent)`. [PHP example](../sdk/php7/examples/organization-model.php)

Persist the original operation ID and input before dispatch. Organization service calls share an idempotency scope within an issuer and organization. Choose IDs that remain unique across devices. With a renewed valid credential, look up an original request before retrying a timeout. Reusing an ID with different input returns 409 `USAGE_IDEMPOTENCY_CONFLICT`. A lost stream can recover its stored final response. Individual SSE fragments may be unavailable. Continue to query pending or unknown operations. Read `billed_usd` once `billing_state=settled`. The gateway retains complete responses for seven days.

| Condition | Response before dispatch |
| --- | --- |
| Missing or expired credential | 401 `USAGE_IDENTITY_REQUIRED` or `USAGE_IDENTITY_EXPIRED`. Rotated and revoked keys lose access. |
| Grant revoked or organization disabled | 403 `USAGE_ACCOUNT_FORBIDDEN` or `USAGE_ACCOUNT_SUSPENDED`. After restoring access, exchange a new session or rotate the key. |
| Plan absent, suspended or service outside scope | 403 `SERVICE_NOT_ENTITLED`. |
| Plan expired | Empty model catalog. New dispatch returns 403 `SUBSCRIPTION_EXPIRED`. |
| Total or period allowance exhausted | 402 `ALLOWANCE_INSUFFICIENT` or `QUOTA_WINDOW_EXHAUSTED`. |

Work already dispatched settles against its original account. Organization model credentials are limited to inference and their own results. Business tool execution and plan management require their own authorization.
