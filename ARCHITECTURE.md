# Core architecture and trust boundaries

BailingHub is a self-hosted control plane between an application, model providers and business tools. For a component-level description see [Architecture](docs/ARCHITECTURE.en.md) and the [interface map](API.md).

1. The application authenticates its users. Core verifies the configured credentials or signed identity at the applicable entry point and constrains the requested capabilities.
2. The model can propose calls. Tool discovery, policy checks, any required approval and dispatch are separate steps. The receiving tool validates the request and checks current business permissions.
3. Execution receipts and state provide evidence of the outcome. A model's text alone cannot confirm a business change. Durable state and audit data need deployment-specific isolation, access controls and backups.

## Threat model

| Boundary | Failure to consider | Control and remaining responsibility |
| --- | --- | --- |
| Application to Core | An untrusted client substitutes an account | Bind the account in a server-issued identity. The application must protect its signing material. |
| Model to business tool | A prompt attempts a privileged change | Apply scope, policy and approval before dispatch. The receiving service must reauthorize the caller. |
| Core to database | The initial authentication exchange reaches the wrong server | Use a local socket or TLS with trusted certificate and host verification. A pinned authentication key alone leaves query traffic unencrypted. |
| Release to operator | A download differs from the expected release | Verify source identity, package integrity and checksums. Retain an independent recovery copy. |

See the [maintainer self-assessment](SECURITY_SELF_ASSESSMENT.md) for its dated scope, limitations and residual risks.
