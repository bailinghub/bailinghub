# Agent Conversation Audit v1

[中文版](AGENT_CONVERSATION_AUDIT.md)

> This page retains the existing v1 protocol and describes **Core 0.7.0 cross-system member bindings**. v2 identifies only the
> explicit create-request schema; existing v1 creation, events, headers and admin
> response schemas remain unchanged. Cross-system use requires matching SDK and client support;
> upgrading Core alone does not expand an existing v1 scope.

This optional API records the complete **visible** conversation managed by a local
Agent, and links its turns to separately authorized BailingHub runs. It does not
merge Agent Sessions, business identities, threads, runtime memory, tool grants,
approvals or invocation ownership. It does not collect hidden reasoning.

The feature requires `sql/057_agent_conversation_audit.sql`. Hosts must explicitly
apply their normal Core migration process; starting the runtime does not apply
this migration. Older hosts may omit `ConfigStore.agentConversationAudit`; these
write and admin read endpoints then report `conversation_audit_unavailable`.

## Authorization and storage boundary

- Every Agent request uses the existing `Authorization: Bearer <Agent access token>`
  authentication. Tokens are never fields in the archive or event DTOs.
- A v1 creator freezes the exact member Agent Session UUIDs, common client
  application and route, and original `client_conversation_id`. The creator must
  be a member. v1 does not acquire cross-application or cross-route scope.
- Each other member confirms with **its own** authenticated bearer. A caller
  cannot confirm a session ID supplied in a body. All members must confirm before
  any event, including the first visible message, can be stored.
- Only the creator can append events. A conversation UUID or client conversation
  string alone gives no membership, write permission or read permission. There is
  consequently no separate enrollment secret.
- Every mutation checks current route availability and the client/session route
  allowlist intersection and audience policy. Every event batch also checks all
  frozen members for revocation, refresh expiry and unchanged identity snapshots.
  The mutation transaction locks the group, client, route and session rows until
  commit. A refreshed access token can continue the same Agent Session; replacing
  a session or its principal/on-behalf-of identity cannot replace an old member.
- Full bodies are readable only through the existing administrator `runs:read`
  permission. There is **no Agent transcript read endpoint**. Administrators see
  only the control-plane data domain supplied by their host; hosts must continue
  enforcing their own tenant isolation and must not combine unrelated tenant
  stores because IDs happen to match.
- Bodies live in `bz_agent_conversation_events`, not in `bz_messages` or thread
  memory. An authorized multi-store conversation is not copied into each store's
  model context. Existing run completion records keep their original purpose.

## v1 creation and member confirmation

`POST /agent-api/v1/conversation-audits`

```json
{
  "client_archive_id": "323e4567-e89b-42d3-a456-426614174001",
  "client_conversation_id": "conversation-stable-id",
  "route": "orders",
  "member_session_ids": [
    "123e4567-e89b-42d3-a456-426614174001",
    "123e4567-e89b-42d3-a456-426614174002"
  ],
  "member_labels": {
    "123e4567-e89b-42d3-a456-426614174001": "Store A",
    "123e4567-e89b-42d3-a456-426614174002": "Store B"
  }
}
```

`client_archive_id` is a persistent random UUID owned by the host. Creation is
idempotent within `(creator_session_id, route, client_archive_id)` only when the
entire frozen input matches. A changed member set, label or original conversation
ID returns `409`; it does not widen or rewrite the original archive. Distinct
creators never auto-join through identical client IDs. Labels are optional,
limited to 128 characters, and are display text rather than identity evidence.

The creator is confirmed by its creation request. Each other member sends:

`POST /agent-api/v1/conversation-audits/:conversation_id/confirm` with `{}`.

Both operations return schema `bailing.agent-conversation-audit.v1` and the
conversation header described below. `state` is `enrolling` until all members
confirm, then `ready`. It describes enrollment, not a permanent guarantee that
all authorizations remain active; every subsequent write revalidates them.
It also does not establish that all visible history was uploaded or verified as complete.
Replies contain no transcript text, credentials, identity hashes or tool data.

## Core 0.7.0: cross-system member bindings

### Probe capability first

`GET /agent-api/v1/conversation-audits/capabilities` uses the existing
`Authorization: Bearer <Agent access token>` authentication and returns
`Cache-Control: no-store`:

```json
{
  "schema": "bailing.agent-conversation-audit-capabilities.v1",
  "cross_binding_members": true,
  "member_bindings": "session-client-route.v1"
}
```

This is capability metadata only: no transcript, member list, account names,
Session identifiers, credentials or tool data are exposed. `cross_binding_members`
is `false` when the archive repository is absent, an older Host omits either
optional `createCrossBinding` / `supportsCrossBindingMembers` method, or the Core
database lacks any of migration 058's new columns. A failed probe is not proof of
support. When an older Core returns `404`, the client must reject cross-binding
use, without trying to send text or downgrading a cross-binding request to v1.
Existing common-binding v1 features retain their original checks and protocol.
The `member_bindings` string in a false response does not enable the feature.

### Explicit v2 creation

Before sending, the SDK must verify that all selected connections belong to the
**same Hub**, and validate each connection's own authorization, App and route.
Each target retains an independent Agent Session. A shared Hub does not permit
combining repositories or queries across Host tenant data domains.
After confirming capability, send to the same `POST /agent-api/v1/conversation-audits`:

```json
{
  "schema": "bailing.agent-conversation-audit-create.v2",
  "client_archive_id": "323e4567-e89b-42d3-a456-426614174001",
  "client_conversation_id": "conversation-stable-id",
  "members": [
    {"session_id":"123e4567-e89b-42d3-a456-426614174001","client_app_id":"crm-demo","route":"customers","label":"CRM account"},
    {"session_id":"123e4567-e89b-42d3-a456-426614174002","client_app_id":"erp-demo","route":"orders","label":"ERP account"}
  ]
}
```

`members` contains 1–64 entries. Each requires `session_id`, `client_app_id` and
`route`; only `label` is optional. App IDs and routes use the lowercase resource
key pattern `^[a-z0-9][a-z0-9_-]{1,63}$`; route cannot be `auto`. Labels are display
text of at most 128 characters. A Session may occur only once and bind one route,
even when that Session is authorized for several routes. Use a separate authorized
Session for another target. v2 rejects mixed-in top-level `route`,
`member_session_ids` or `member_labels` fields.

The member matching the **creating bearer** is the writer (creator), must be in
the member list, and must match that bearer's App. It is not the first sorted
member: sorting only makes validation deterministic. The idempotency key remains
`creator_session_id + writer route + client_archive_id`; the entire frozen input
must match on retry. A header's `client_app_id` / `route_key` describes **only the
writer**, not the sole system or a shared authorization for the whole group.
For example, if the ERP member's bearer creates the example above, that member
is the writer and the header contains `erp-demo` / `orders`.

v2 creation validates every member's own Session/App/route and confirms only the
writer. Each other member still calls the original confirm endpoint with **its
own bearer** and `{}`. The writer cannot confirm on another member's behalf.
Confirmation and every append batch revalidate the whole group, including each
confirmed identity snapshot. Revocation, refresh expiry, identity changes or lost
route permission for any selected member reject the group write. Do not silently
drop that member, choose another account or save only the remaining group's text.
Only the writer appends events. Each run link is checked against the member named
by `member_session_id`, its own App/route and the original run's conversation/turn;
the writer's binding is not substituted. Business permissions, approvals,
invocations and original trace links remain independent for each member.

### Host packaging and migration

The cross-binding extension additionally requires explicit application of
`sql/058_agent_conversation_member_bindings.sql`. It only adds the archive
`membership_version` and member `client_app_id`, `route_key`, `client_name` columns.
057 remains unchanged; no Sessions, runs, invocations or text are moved, and
existing identity and text content are not rewritten. Older records remain v1 with NULL in the new member columns. A
deployment with only 057 can continue using v1 but cannot advertise cross-binding
support. Hosts must include the official SQL in their release artifacts and run
their existing explicit migration process. Runtime code upgrades or startup do
not migrate automatically. Each Host retains its own database and tenant boundary;
do not combine stores across tenants.

## Append visible events

`POST /agent-api/v1/conversation-audits/:conversation_id/events`

```json
{
  "events": [
    {"event_id":"start-1","sequence":1,"client_turn_id":"turn-1","kind":"turn_start"},
    {"event_id":"user-1","sequence":2,"client_turn_id":"turn-1","kind":"user_message","content":"Compare the two selected stores."},
    {"event_id":"run-a","sequence":3,"client_turn_id":"turn-1","kind":"run_link","run_id":"223e4567-e89b-42d3-a456-426614174001","member_session_id":"123e4567-e89b-42d3-a456-426614174001"},
    {"event_id":"answer-1","sequence":4,"client_turn_id":"turn-1","kind":"assistant_message","content":"The complete answer shown to the user."},
    {"event_id":"end-1","sequence":5,"client_turn_id":"turn-1","kind":"turn_end","status":"completed"}
  ]
}
```

| Kind | Additional required fields | Meaning |
| --- | --- | --- |
| `turn_start` | none | Begin one host-visible turn. |
| `user_message` | `content` | Exact visible user text, including follow-up messages. |
| `assistant_message` | `content` | Exact visible assistant text; multiple visible messages are allowed. |
| `run_link` | `run_id`, `member_session_id` | Attach a verified original authorization run. |
| `turn_end` | `status` | `completed`, `failed` or `cancelled`. |

Unknown fields and event kinds are rejected. There is no arbitrary metadata,
reasoning, credential, tool-argument or tool-result field. Text is preserved, not
silently rewritten or truncated. A host must submit only text visible to its user;
the server cannot infer whether a client-authored statement was actually shown.

Sequences start at 1 and remain strictly contiguous. Each batch is ordered and
atomic. Identical `sequence` + `event_id` + body retries succeed; different content,
reused IDs, gaps and conflicting turn histories return `409` without partial writes.
A normal message or `turn_end` must belong to the current running turn. A late
`run_link` may attach to an already started, completed or cancelled original turn;
it never reopens that turn or changes a newer turn's status.

For every run link, BailingHub verifies the persisted run's exact member Session,
client application, route, original `client_conversation_id` and `client_turn_id`.
The server derives `thread_id`. A run belongs to at most one archive, so old run
and tool traces can link back without ambiguous matches. This relationship does
not authorize execution, retry, approval or memory access.

Successful append response:

```json
{
  "schema": "bailing.agent-conversation-audit-ack.v1",
  "conversation_id": "423e4567-e89b-42d3-a456-426614174001",
  "last_sequence": 5
}
```

Hosts should persist the archive UUID, creator/member binding, stable event IDs,
ordered events and acknowledged sequence before claiming successful archival.
Lost acknowledgements can be retried unchanged. Restoring an audit queue does not
restore invocation execution state or grant permission to resume unknown IDs.
Upload retries do not repeat business execution. A synchronization ACK confirms
the received event cursor; it does not erase unsaved events or missing history.

## Administrator read API

`GET /admin/api/conversation-audits?limit=50&offset=0` returns:

```json
{
  "schema": "bailing.agent-conversation-audit-list.v1",
  "items": [],
  "has_more": false,
  "next_offset": null
}
```

Each header includes `conversation_id`, `client_archive_id`,
`client_conversation_id`, `client_app_id`, `route_key`, `state`, `member_count`,
`confirmed_count`, `last_sequence`, `message_count`, `turn_count`,
`last_turn_status`, `created_at` and `updated_at`. The last turn status is initially
null, then `running`, `completed`, `failed` or `cancelled`. Sequences count all
event kinds and must not be displayed as message counts.
Admin list and detail headers can also include `first_user_preview`, the first 96 characters of this archive’s earliest synced user message in sequence order. It is null until a user message is present and may be absent on older versions. Read the paginated detail events for the full message.

`GET /admin/api/conversation-audits/feed?source=all&limit=50&offset=0` returns the admin conversation feed (`bailing.admin-conversation-feed.v1`). Filter by `client`, `web`, `wecom`, `delivery` or `other`. Results share one recent-activity order. Continue with the returned `next_cursor` in the `cursor` parameter, using the same source filter. Open `kind=audit` items by archive ID and `kind=thread` items via `/admin/api/threads/:id`.

Client archives appear under `client`. A thread takes its source from the earliest inbound message that lacks a verified archive link for its run and thread IDs. If all inbound messages are archived, the archive and the original-record directory provide access to the execution evidence. A thread with no inbound messages and at least one recorded channel delivery appears under `delivery`. Task result notifications, the assistant's channel-send tool and successful `/send` requests can each generate a delivery. The source alone does not identify a specific trigger.

The feed's `title` previews up to 96 characters. Threads show the latest independent inbound message by message ID. Delivery-only threads show the latest qualifying delivery by message ID. Client archives use the latest user message by `sequence`, falling back to the latest assistant message or null if neither exists. The archive header's `first_user_preview` and the feed's activity timestamps remain unchanged.

`GET /admin/api/conversation-audits/:id?after_sequence=0&limit=100` returns schema
`bailing.agent-conversation-audit-detail.v1`, `conversation` (the header),
`members`, `events`, `has_more` and `next_after_sequence`. Member views contain
`session_id`, `display_label`, `confirmed`, and, once confirmed, the frozen
`principal` and `on_behalf_of`. Event views contain the submitted visible fields,
server `created_at`, and server-derived numeric `thread_id` on run links.
The cross-binding extension optionally adds `client_app_id`, `client_name` and
`route_key` to member views while retaining the v1 admin response schema.
`client_name` is a display snapshot, not identity evidence. Older v1 responses may
omit these fields, and legacy database NULL values do not prove a member binding.
A UI falling back to the header must explicitly mark it as legacy header-only
information, not evidence of separately recorded member systems and routes.
Read the next page using `next_after_sequence`. To start with the latest records, request `?tail=1` on either detail endpoint. For earlier records, pass the returned `next_before_sequence` as `before_sequence` on archives, or `next_before_id` as `before_id` on threads. Each page is returned in timeline order and `has_earlier` indicates whether older records remain. Use one paging mode per request (tail, before or after). Archive responses use `Cache-Control: no-store`.

`thread.delivery_only` is true when the thread has no inbound messages and contains a verified delivery. Each message carries its own `is_channel_delivery` flag. For example, if a WeCom user receives a notification and replies, the thread source is `wecom` and only the notification has `is_channel_delivery: true`. Ordinary Hub replies and notification status alone do not establish channel delivery.

Existing administrator agent-run traces add optional
`run.conversation_audit_id` / `run.client_turn_id`; verified tool job traces add
the same fields under `job`. The original trace endpoint and its full
thread/run/client/session/route ownership checks remain in use.

## Limits and errors

The member limit is 64. Each append batch contains 1–50 events, each visible text
is at most 64,000 UTF-16 code units, total batch text is at most 256 KiB of UTF-8,
and the HTTP JSON envelope is at most 2 MiB. An archive accepts at most 20,000
events and 16 MiB of visible text. List pages cap at 100 items; event pages cap at
200 events. Hosts should batch below these maxima. Limits reject writes rather
than truncate an allegedly complete transcript.

| HTTP | Code | Host interpretation |
| --- | --- | --- |
| 400 | `invalid_request` | Invalid or undeclared DTO fields. |
| 401 | `unauthorized` | Existing Agent bearer authentication failed. |
| 403 | `conversation_audit_authorization_invalid` | A frozen authorization or route is no longer valid. |
| 404 | `conversation_audit_not_found` | Unknown archive or unavailable to this identity; do not enumerate membership. |
| 409 | `conversation_audit_not_ready` | Some members have not confirmed; do not submit text. |
| 409 | `conversation_audit_conflict` | Frozen membership, event sequence/content, turn or run association conflicts. |
| 413 | `conversation_audit_limit` | No partial or truncated events were saved. |
| 503 | `conversation_audit_unavailable` | Optional archive repository is not available. |
| 503 | `conversation_audit_cross_binding_unavailable` | Methods or migration for v2 cross-system creation are unavailable. |
| 500 | `conversation_audit_internal_error` | Storage/internal failure; raw exception details are not returned. |

The metadata-only capabilities GET is the sole Agent archive GET exception;
transcript reads and unknown endpoints return `404`. An older
Core without these routes may also return `404`; adapters must report archival
as unsupported, not claim that a complete conversation was uploaded. An archive
failure must remain visible independently of a successful business operation.
