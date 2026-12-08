# 百灵中枢 Node SDK

业务系统侧 SDK，用来生成工具源 OpenAPI、签发聊天访客票据、校验中枢工具调用签名、校验 callback 签名、实现 authorize 探针，并调用中枢 `/run`、`/jobs/{id}`、`/send`。

## 安装

```bash
npm install https://github.com/bailinghub/bailinghub/releases/download/v0.12.0/bailing-connect-node.tgz
```

此包要求 Node.js 18 及以上。请将生成的 lockfile 随业务项目保存。也可以从固定标签的源码打包，在自己的项目里用 `npm install /path/to/package.tgz` 安装。

在 Core 源码根目录运行示例

```bash
node sdk/node/examples/build-spec.mjs > tools.json
```

## 生成工具源

```js
import { buildOpenApiSpec, param, tool } from '@bailinghub/connect';

const spec = buildOpenApiSpec({
  title: 'CRM 工具源',
  version: '1.0.0',
  authzProbe: { method: 'POST', path: '/.well-known/bailing/authz-probe' },
  tools: [
    tool({
      name: 'member_query',
      method: 'GET',
      path: '/api/members/{id}',
      description: '查询会员基础资料',
      scope: 'member.read',
      requiresSubject: true,
      params: [
        param('id', { in: 'path', required: true, description: '会员 ID' })
      ]
    }),
    tool({
      name: 'refund_request_create',
      method: 'POST',
      path: '/api/refunds/requests',
      description: '创建退款申请',
      scope: 'refund.request',
      risk: 'medium',
      requiresSubject: true,
      confirmWhen: [{ param: 'amount', op: '>', value: 500, label: '超过 500 元退款需人工确认' }],
      params: [
        param('order_id', { required: true, description: '订单 ID' }),
        param('amount', { type: 'number', required: true, description: '退款金额，单位元' }),
        param('reason', { required: true, description: '退款原因' })
      ]
    })
  ]
});

console.log(JSON.stringify(spec, null, 2));
```

## 验签与授权

```js
import { verifyToolCall } from '@bailinghub/connect';

const rawBody = await request.text();
const pathWithQuery = new URL(request.url).pathname + new URL(request.url).search;
const onBehalfOf = request.headers.get('x-bailing-on-behalf-of') || '';
const jobId = request.headers.get('x-bailing-job-id') || '';

const ok = verifyToolCall(process.env.BAILING_TOOL_SECRET, {
  method: request.method,
  pathWithQuery,
  body: rawBody,
  timestamp: request.headers.get('x-bailing-timestamp'),
  signature: request.headers.get('x-bailing-signature'),
  onBehalfOf,
  jobId
});

if (!ok) return new Response('bad signature', { status: 401 });
if (!await canUserReadMember(onBehalfOf)) return new Response('forbidden', { status: 403 });
```

验签只证明请求来自中枢，不代表这个主体有权限执行该动作。业务工具端点必须先验签，再按 `X-Bailing-On-Behalf-Of` 走自身权限表做授权裁决。

## 访客票据与 HubClient

```js
import { HubClient, signTicket } from '@bailinghub/connect';

const ticket = signTicket(process.env.BAILING_CLIENT_TOKEN, `${tenantId}:${userId}`);

const hub = new HubClient({
  baseUrl: 'https://hub.example.com',
  token: process.env.BAILING_CLIENT_TOKEN,
});

const job = await hub.run({
  requestId: `crm_${orderId}`,
  route: 'order-support',
  input: '查询订单处理建议',
  metadata: { principal: { id: String(userId), tenant: String(tenantId) } },
});

const result = await hub.getJob(job.job_id);
await hub.send({ requestId: `notice_${orderId}`, channel: 'team-im', to: 'user_001', text: '任务已完成' });
```

### 套餐计费入口

宿主后端用可信来源凭据调用 `POST /usage/v2/model-tickets`，传入当前付款编号 `account_id`、访客引用 `actor_ref` 和本次签发的 `request_key`。用回执签发网页小助手票据。

```js
import { signAccountTicket } from '@bailinghub/connect';
const ticket = signAccountTicket(clientToken, entryKey, receipt);
```

网页通过 `getSession` 取得签好的短票和稳定的 `contextKey`。来源凭据、入口签发密钥和模型 bearer 保存在服务端。[账户签票与切换流程](https://github.com/bailinghub/bailinghub/blob/v0.12.0/docs/CHAT_ENTRY_BILLING.md)

## 按业务账户管理套餐

```js
import { UsageIssuerClient } from '@bailinghub/connect/usage';

const issuer = new UsageIssuerClient({ baseUrl, issuerToken });
const { items } = await issuer.listAccountPlans();
// 从目录中选好模板后，业务后端先保存订单及其 request_key。
const receipt = await issuer.grantAccountPlan(savedGrant);
const summary = await issuer.getAccountPlanSummary(savedGrant.account_id);
```

`savedGrant` 包含业务侧的 `account_id`、所选 `plan_id` 和该订单的 `request_key`。重置和更换分别调用 `resetAccountAllowance(input)` 与 `replaceAccountPlan(input)`，发送确认时读取的 `expected_revision`。回包丢失时复用原键和原参数。[v2 账户与模型访问契约](https://github.com/bailinghub/bailinghub/blob/v0.12.0/docs/EXTERNAL_BILLING_ACCOUNTS.md)

## v1 身份换票与套餐管理

`UsageIssuerClient` 使用独立的服务端 Usage issuer 凭据，提供 `exchangeSession`、`revokeUser`、`listBillingPlans`、`getBillingSummary`、`grantBillingPlan`、`controlBillingPlan` 和 `resetBillingAllowance`。不要复用业务 Client Token，也不要把 issuer 凭据或管理方法交给浏览器、智能体客户端或 MCP 模型工具。

业务后端根据已验证登录提交 `request_key/tenant/subject/generation/service_id` 换取短期模型凭证。`model_access: "service"` 限定所选模型；显式 `"token_gateway"` 可在身份来源及套餐允许的模型交集中选择，不扩大业务权限。只将短期凭证和固定身份交给对应使用人。登录不依赖套餐摘要成功；未开通套餐通过摘要的 `grant=null` 表达。

`grantBillingPlan(accountId, input)` 的 input 包含原 `request_key`、`plan_id`、`expected_revision`。`controlBillingPlan(accountId, input)` 使用原请求键、当前修订和 `state: active|suspended`。`getBillingSummary(accountId)` 读取当前账户美元余额、实际费用与周期状态，不执行模型。向用户展示时只使用摘要 `presentation`：额度包显示积分，周期套餐显示剩余百分比；美元字段用于计费核账；原始 Token 用量保留在模型请求明细中。售价、收款和合同由业务系统负责。

`resetBillingAllowance(accountId, { request_key, expected_revision })` 对应 `POST /usage/v1/external/billing/accounts/:id/reset`，只接受这两个字段，适用于当前仍有效且启用的套餐。它创建新的额度记录，返回 `BillingGrant` 和 `reset.previousGrantId/actor/at`；保留原到期时间和历史账本，不续期、不退款，也不取消已派发请求。已派发请求仍按原额度记录与原周期结算。暂停、过期或尚未生效的套餐不能重置。

业务后台验证操作员后，先保存请求键和完整参数。目录和摘要需要 `usage:read`，开通、更换和重置需要 `entitlements:write` 及 `allowance:grant`，暂停或恢复需要 `entitlements:write`。支持委托的中枢在来源摘要的 `management.actions` 中分别报告该账户的开通、更换、重置权限及原因。中枢管理员可把自己发放的套餐按账户明确委托重置或更换，操作回执保留 `sourceOwner` 并记录 `actorSource`。旧中枢继续按原来源管理套餐。

此组 v1 管理方法使用 `/usage/v1/external/billing/`。套餐目录返回 `config.priceUsd`、周期套餐必填的 `config.periodAllowanceUsd`、`periodUnit`、`duration`、`serviceIds` 和 `multiplier`。周期套餐售价与每周期额度是两个独立字段；账户摘要使用 `bailing.billing-summary.v1`，美元余额为 `availableUsd`，已消费为 `consumedUsd`，客户展示使用 `presentation`。

管理写入不会自动重试。`outcome=unknown` 表示结果未确认，不代表执行失败；回包丢失时沿已保存的原键、原参数核对或重发，不能换新键重复发放/重置，也不能重新计算 `expected_revision`。旧版中枢未提供重置入口时会返回 `USAGE_UNSUPPORTED`，SDK 不降级为开通新套餐。异常只包含脱敏错误码、`outcome`、`requestKey` 和安全反馈。`revokeUser` 按原 tenant/subject/generation 幂等停用，不需要 request_key。

完整契约见 [模型服务与套餐计费](https://github.com/bailinghub/bailinghub/blob/v0.12.0/docs/MODEL_BILLING.md)。安装业务 SDK 本身不接管本地模型流量；客户端接入模型请求/流式入口后才会计量。


示例将准备和发送分开：先调用 `prepareBillingPlan` 并持久化 `grantInput`，再调用 `applyBillingPlan`；回包不确定时沿用已保存的输入，不能重新计算修订。重置使用同样的两阶段方式：`prepareBillingReset` 生成并持久化 `resetInput`，`applyBillingReset` 只发送已保存的输入。服务端开通和重置示例见 [examples/billing.mjs](examples/billing.mjs)。TypeScript 可通过 `import { UsageIssuerClient, type BillingSummary } from "@bailinghub/connect/usage"` 获取完整的套餐与身份类型。

## 声明字段的省略与显式值

未设置的 `risk`、`readonly`、`idempotent` 不会写入 ACC 声明。显式的 `risk: low/medium/high` 和布尔值 `false/true` 都会保留，包括 GET 上的 `false`。省略风险时，按 ACC OpenAPI binding：显式只读优先于 HTTP 方法；未声明只读的 GET 默认 low，其余非只读操作默认 medium。风险声明不代替审批或业务最终授权。

升级后应重新生成声明并比较差异；不要把以前省略的字段一律补成 low。 `tool().risk` 在未设置时现在为 `undefined`，不再是 `low`；直接读取构建中间对象的调用方需兼容未设置状态。

回归：`node --test sdk/node/tests/declaration.test.mjs`（24种只读/风险组合及6种幂等组合）。
