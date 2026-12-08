# Bailing Connect Go SDK

Business-side SDK for Go services.

It provides:

- ticket signing for authenticated web chat visitors
- HMAC verification for tool calls
- callback verification
- authorization probe helper
- OpenAPI tool spec builder
- a lightweight HubClient for `/run`, `/jobs/{id}`, and `/send`

## Installation

Use Go 1.21 or later. Keep a checkout of [Core v0.12.0](https://github.com/bailinghub/bailinghub/tree/v0.12.0/sdk/go) next to your application. Run these commands in the application module and import `github.com/bailinghub/bailinghub/sdk/go/bailingconnect`.

```bash
git clone --depth 1 --branch v0.12.0 https://github.com/bailinghub/bailinghub.git ../bailinghub-v0.12.0
go mod edit -replace github.com/bailinghub/bailinghub/sdk/go=../bailinghub-v0.12.0/sdk/go
go get github.com/bailinghub/bailinghub/sdk/go/bailingconnect@v0.0.0
```

The replacement uses the pinned checkout when building the application. Keep it at the same relative path in CI.

## Run Example

```bash
cd sdk/go
go run ./examples/build-spec
```

## Ticket

```go
ticket, err := bailingconnect.SignTicket("client-token", tenantID+":"+userID, 7200)
```

### Usage-plan chat

The host backend calls `POST /usage/v2/model-tickets` with its authorized billing `account_id`, the visitor’s stable `actor_ref` and an issuance `request_key`. Sign the resulting model ticket receipt for the web widget.

```go
// Decode the server response into bailingconnect.AccountModelTicket.
ticket, err := bailingconnect.SignAccountTicket(clientToken, entryKey, receipt)
```

Return the widget ticket and a stable context key to the browser. The issuer credential, entry signing secret and model bearer stay on the backend. [Widget billing contract](../../docs/CHAT_ENTRY_BILLING.md)

## Verify Tool Call

```go
ok := bailingconnect.VerifyToolCall(secret, method, pathWithQuery, rawBody, timestamp, signature, onBehalfOf, jobID, 300)
```

Verification proves the call came from the hub. Your business service must still authorize `onBehalfOf` against its own permission table.

## Omitted and explicit declaration values

Unspecified `risk`, `readonly`, and `idempotent` fields stay absent from ACC. Explicit low/medium/high risk and both boolean values are preserved, including false on GET. With risk omitted, the ACC OpenAPI binding gives an explicit readonly value precedence over the HTTP method: GET without a readonly declaration defaults to low; other non-readonly operations default to medium. Risk does not replace approval or final business authorization.

Regenerate and compare declarations when upgrading; do not turn previously omitted risk into explicit low for all operations. `Tool.Risk == ""` remains the omission marker; `Readonly` and `Idempotent` use nil for omission and pointers for explicit values.

Run `go test ./...` from `sdk/go` for the 24 readonly/risk cases and 6 idempotency cases.
