# 下游套餐发放与委托

业务系统可以用自己的可信服务端身份（issuer），为获准的个人或组织账户发放套餐。管理员还可以把中枢持有的某个账户套餐委托给一个来源，分别授权重置额度、更换套餐。使用端、管理端和下游服务端从同一账户及同一份账本读取权益。[English](ISSUER_BILLING_DELEGATION.en.md)

## 账户与来源

交互使用人保留自己的 `userId`。每个套餐绑定一个 `accountId`。个人使用自己的账户；组织成员换取会话时传组织的 `account_id`，由中枢同时检查来源范围和成员资格。下游自行保存业务对象和中枢账户的映射。发放来源凭据应仅由可信后端持有。

## 管理员配置

通过正式迁移器应用 `069_issuer_billing_policy.sql`。新表初始为空；既有来源在首次配置策略之前继续沿用原目录、账户范围和所有权规则。

| 管理端路径 | GET | PUT |
| --- | --- | --- |
| `/admin/api/usage/issuers/{issuerId}/billing-policy` | 读取权限、可管理账户、可发放模板、服务与策略修订 | 以完整期望值设置 `permissions`、`account_ids`、`plan_ids`、`service_ids` |
| `/admin/api/usage/issuers/{issuerId}/billing-delegations/{accountId}` | 读取该来源在该账户上的委托及其独立修订 | `operations` 取 `["reset"]`、`["replace"]`、两者或空数组。空数组撤销已有委托 |

两类 PUT 均需要 `request_key` 和对应配置的 `expected_revision`。首次登记用 0，更新先 GET。管理员需具备 `usage:write`、`usage:issuers` 和 `usage:adjust`。配置保留已有来源 ID 和凭据。纯增权保留现有用量会话，收窄原身份权限、账户或服务范围会使旧会话需要重新换票。

来源读取摘要、目录需要 `usage:read`，发放、更换及重置需要 `entitlements:write` 和 `allowance:grant`。配置时须包含仍要保留的登录权限和服务。按策略发放同时检查账户、目标模板 ID、模板内全部服务。两个模板即使包含完全相同的模型，也可以只允许发放其中一个。来源仍可读取自己原有的个人账户；可执行的写操作由每个账户的摘要给出。

委托适用于该来源、该账户中由中枢持有的当前套餐，持续至撤销。登记或撤销委托只变更权限。账户移出来源范围后委托不可用；若要永久撤销，应明确把 `operations` 更新为空。其他来源发放的套餐仍由其原来源管理。

## 下游可执行的操作

`getBillingSummary(accountId)` 保留原有套餐、金额和到期字段，并在来源摘要中增加 `management.actions`。以下是一个只获准重置当前套餐、尚未获准更换的账户示例。

```json
{
  "actions": {
    "grant":   {"allowed": false, "reason": "USAGE_PLAN_ALREADY_GRANTED", "plan_ids": []},
    "replace": {"allowed": false, "reason": "USAGE_DELEGATION_REQUIRED", "plan_ids": []},
    "reset":   {"allowed": true,  "reason": null}
  }
}
```

| 操作 | PHP 与 Node SDK | 结果 |
| --- | --- | --- |
| 开通 `grant` | `grantBillingPlan(accountId, {request_key, expected_revision, plan_id})` | 无当前开通记录时，首次修订传 0，新记录属于该来源 |
| 更换 `replace` | 同一方法，传当前 `grant.revision` 和允许的新模板 ID | 新模板成为当前开通记录，按新条款确定额度和到期时间。受托更换的 `sourceOwner` 保留为 `hub` |
| 重置 `reset` | `resetBillingAllowance(accountId, {request_key, expected_revision})` | 把当前有效套餐额度恢复到开通快照的原值，保留原到期时间、旧账本及原请求的结算归属 |

允许时 `reason=null`，开通和更换还返回可选的 `plan_ids`。受托重置检查当前套餐的服务范围，与发放该模板的权限相互独立。更换检查新模板的发放权限。旧服务器缺少 `management` 时，下游只能依据其已知版本支持的原有操作。写入始终在中枢重新校验。

服务端先保存操作、账户、请求键和完整参数，再发送请求。回包丢失时沿用原键与原参数；参数变化属于不同意图。新写成功回执提供 `accountId`、`planId`、`revision`、`expiresAt`、`sourceOwner`、`actorSource` 和 `operation`。例如中枢持有的套餐由来源执行重置时，`sourceOwner` 是 `hub`，`actorSource` 是 `issuer:<issuerId>`，`operation` 是 `reset`。同一笔成功写入只有一条操作审计。读取普通使用端或中枢管理端的摘要仍得到同一份权益数据。

| 情形 | HTTP | 写入错误码 |
| --- | --- | --- |
| 目标账户超出写入范围 | 403 | `USAGE_ACCOUNT_FORBIDDEN` |
| 新发或更换的模板超出允许清单 | 403 | `USAGE_PLAN_NOT_ALLOWED` |
| 中枢持有的套餐尚未委托本次操作或已撤销 | 403 | `USAGE_DELEGATION_REQUIRED` |
| 原套餐属于其他来源 | 403 | `USAGE_SOURCE_CONFLICT` |
| 额度或套餐修订已经变化 | 409 | `USAGE_REVISION_CONFLICT` |
| 请求键已用于不同参数 | 409 | `USAGE_IDEMPOTENCY_CONFLICT` |

可用 [PHP SDK 示例](../sdk/php7/examples/delegated-billing.php) 准备、保存和恢复同一笔操作。
