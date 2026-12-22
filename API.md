# External interfaces

Choose an interface by who owns authentication, execution and state. Versioned protocols can evolve independently of the server release.

| Integration | Boundary and caller responsibility | Reference |
| --- | --- | --- |
| Workflow or agent platform | Submit governed work and query results with the appropriate client credential. | [Client API](docs/CLIENT_API.md) |
| User-authorized agent | Bind authorization to a business session and handle revocation. | [Agent Auth](docs/AGENT_AUTH_API.en.md) and [runtime](docs/AGENT_CLIENT_RUNTIME_API.en.md) |
| Embedded chat | Issue identity from the application server and keep signing keys out of the browser. | [Chat entry billing](docs/CHAT_ENTRY_BILLING.en.md) |
| Business tool provider | Verify signed calls, enforce permissions and return an authoritative result. | [Tools](docs/TOOLS.en.md) and [provider SDKs](docs/SDK.en.md) |
| Usage and plan management | Keep account identifiers stable within an issuer and enforce operator permissions before making changes. | [Business accounts](docs/EXTERNAL_BILLING_ACCOUNTS.en.md) |
| Embedded Node host | Own the kernel lifecycle, state configuration and database migration boundaries. | [Kernel Host API](docs/KERNEL_HOST_API.en.md) |

Review the [trust boundaries](ARCHITECTURE.md) before choosing credentials. Avoid sending session tokens, private payloads or production logs in issue reports.
