# Console Map

## Jobs

Use Jobs as the normal operational home page. It shows conversations, runs, trace events, tool calls, approvals, model usage, errors, and delivery. It produces evidence for quality review and incident diagnosis.

Recent conversations are sorted by activity. The preview shows the latest user message, even after a reply or notification. With no user message, a delivery-only thread shows its latest delivery and a client archive shows its latest assistant message.

The client-conversation view groups synchronized user and assistant text by turn and links to each account’s original execution record. Authorization-scoped records remain separate. Unsynchronized or missing older text is not presented as a complete transcript. See the [conversation guide](conversations.en.md).

## Routes

Routes define Agent scenarios. Configure target, model, context, one or more tool providers, global tool-call budget, approval delivery, retry, memory, audience, budget, and result delivery. The route row produces a stable `route_key` and generated call examples.

## Callers

Callers define which business systems may invoke which routes. Saving a caller produces an `app_id` and token. Keep tokens in backend secret storage, never in browser code.

## Targets

Targets register in-hub or executor-based brains. Most users configure these infrequently. Executor targets additionally require an executor token and a running worker.

## Model Credentials

Register model endpoints and API keys by purpose, then use Validate before assigning them to routes or knowledge bases. Model secrets stay in the hub.

## Tool Providers

Register an ACC-enabled OpenAPI JSON or YAML document, business API base URL, and signing secret. Inspect compiled tools, diagnostics, authorization probe, and semantic retrieval settings. Routes choose one or more providers and scope allowlists.

## Knowledge Bases

Create a base, select an embedding credential, ingest documents or data sources, and verify retrieval. Routes explicitly opt into one or more knowledge bases.

Use **Retrieval comparison** to check one question against vector and hybrid retrieval without saving a route. Both columns share one query embedding. Timings include shared work. Compare the passages and their ranks, since cosine, BM25, reciprocal rank fusion and reranker scores have different scales. Hybrid search uses titles and existing text chunks in a local keyword index. The similarity threshold applies only to vector recall. Existing routes keep vector search by default.

To add a third column, first confirm the service may receive the query, passage titles and text. Register and validate a dedicated `rerank` credential in Model Credentials. Comparison requires `kb:read`, with `kb:write` and `credentials:read` for reranking. Select the first 8 or 20 vector or hybrid candidates. Provider charges may apply. The remaining candidates retain their order. Failures or a three-second timeout preserve the verified input order.

Save these choices in the route's Knowledge tab to apply them to new searches. The `knowledge` object accepts `"retrieval": "hybrid"` and an optional `"rerank": { "credential": "docs-rank", "model": "example-ranker", "candidates": 8 }`. Multiple bases share one reranking call. Remove `rerank` and set `retrieval` to `vector` to restore the default. Standalone `POST /kb/search` retains cosine scoring.

### Answer policies and comparison

Set `knowledge.answer_policy` for a route. The default `reference` combines general knowledge with retrieved material. With `preferred`, the model cites supported statements, flags missing or conflicting information and needs an actual tool result for live facts. It can stream and may still make mistakes. Search scores only affect ranking.

For hosted `llm` routes, `strict` buffers plain text until the hub checks each source, its literal excerpt and the numbers in the claim. Sources must be current passages or successful business receipts from the same turn. Unverified items are dropped. A matching excerpt alone cannot establish that the conclusion is correct. External agents generating their own output receive guidance only. Setting `knowledge.show_citations` to `false` hides references and markers in web chat, waits for the final answer and preserves admin diagnostics.

When the scope planner requests clarification, a plain text knowledge turn with `preferred` or `strict` asks one short question locally. Turns with business tools, outbound messaging, billing or attachments keep the normal processing path.

The route comparison in Knowledge Bases uses the saved route. Search alone can compare the full set with the active scope. Answer comparison requires read and write access to routes and knowledge bases and read access to credentials. It searches only the applicable scope, then uses the same hosted model at most once per policy on the same results. Click an answer's source to check its context. This preview uses no visitor identity, conversation, page, attachments, business tools or end-user allowance. Provider charges can apply even if the provider omits usage or cost.

## Web Chat Entries

Bind a widget to a route, configure exact HTTP(S) origins in `scheme://host[:port]` form, appearance (including optional default-open behavior), welcome text, identity ticket behavior, AI disclosure, and embed code.

## Inbound Channels

Connect external messaging platforms and bind each channel to a route. Channel adapters own platform credentials and inbound/outbound message behavior.

## Media Storage

Use local storage for simple single-instance deployments. Configure object storage for multi-replica sharing, CDN delivery, lifecycle policy, or existing storage governance.

## Cost Observability

Review model tokens, estimated cost, route trends, and budget enforcement. Cost data supports optimization; it does not replace provider billing statements.

## Diagnostics

Use Diagnostics to identify invalid references, disabled dependencies, route-auto conflicts, expired leases, executor coverage, and delivery dead letters.

## System Status

Review build version, contract versions, migration state, runtime backend, and configuration health. Production readiness is also available at `/health/ready`.

## Accounts And Change Audit

Accounts control console RBAC. Change Audit records who changed configuration and when. These are administrative controls for the single organization operating the open-source instance.
