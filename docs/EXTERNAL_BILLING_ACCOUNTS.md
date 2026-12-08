# 按业务账户编号开通和使用模型套餐

[English](EXTERNAL_BILLING_ACCOUNTS.en.md)

可信业务后端决定哪一个编号承担本次费用，把它作为 `account_id` 交给 Core。首次开通可以早于首次登录。部署方决定这个来源可以发放哪些模板、使用哪些服务和执行哪些操作。Core 管理套餐、模型、额度和账本。业务账号、身份核验、操作员权限、收款与退款由接入方管理。

## 一次来源授权

在控制台的用量接入设置中，打开来源对应的「账户授权」，选择需要的操作、准发套餐和模型服务。服务端以来源凭据调用管理 API。来源名由认证结果确定，模板 ID 与模板涉及的全部模型服务须在授权范围内。来源授权涵盖该来源下的业务编号，开通前无需逐个登记。

账户的唯一标识是稳定来源与原始业务编号的组合。同一来源可被同一信任边界内的多个应用共用。不同来源可以各自使用相同编号。如果同一来源有多套可能撞号的编号，由业务方给出可区分且稳定的编号。按 1 至 128 个 UTF-8 字节精确匹配，保留大小写、前导零、内部空格及 Unicode 表示，拒绝首尾空白和控制字符。编号应在账本存续期内专用。访问权撤销或主体变更时由受信后端及时停发、撤票或换号。共享费用的各调用方仍有独立的结果归属。

| 场景 | 业务方提供 | Core 行为 |
| --- | --- | --- |
| 运营先开、用户以后首次登录 | 开通时提供计费账户编号，登录后向相同编号签票 | 当场建账并发放；之后读取同一套餐 |
| 多人共用额度、同时可切回个人额度 | 当前计费账户编号，可选稳定的操作者引用 `actor_ref` | 同号共享额度。切号后使用对应账本；每个操作者单独读回其结果 |
| 无人设备、服务任务 | 计费账户编号与专用模型 Key | 按该账户扣费，模型回执标明技术凭据；无需员工或成员 |
| 多个业务前端或不同租户 | 下游按所需隔离程度指定来源与编号 | 可信来源和编号都相同即可共账；独立来源同号也各自结算 |
| 一个嵌入式入口服务多个计费账户 | 宿主后端根据实际访问者签发绑定计费账户编号的网页票据 | 入口可跟随签名账户，也可固定一个编号；网页从宿主领取票据 |

## 在控制台查看账户

在「用户与用量 → 账户用量」按来源和业务编号核对当前套餐、发放方和到期时间。「查看用量」展示余额和最近的模型请求。业务账户请求显示模型 Key 或使用短票，来源签发了 `actor_ref` 时还会显示该引用。来源发放的套餐可在对应业务后台调整。

在「接入设置」的账户列表打开业务账户详情，可按类别查看模型 Key 和短票的状态、适用服务、到期时间。查看凭据需要 `usage:read` 和 `usage:issuers`，撤销还需要 `usage:write` 和 `usage:adjust`。凭据明文仅在来源端签发或轮换时交付。聊天入口使用相同账户编号计费时，在「编辑聊天入口 → 计费」启用套餐计费，并选择跟随业务后端签名的账户编号。

## 开通、管理与查单

业务系统可将套餐模板关联到自己的商品，并单独维护零售价。周期套餐按模板中的 `periodAllowanceUsd` 发放本期额度，倍率影响模型消耗的记账金额。一次性额度包按模板的 `priceUsd` 发放初始额度。更改业务零售价不会改变已发放的权益。每个计费账户同时拥有一份当前套餐。开通成功时，中枢在同一事务中记录来源、账户、套餐发放结果和审计。业务后台可以手工开通，也可以在自行收款后开通。请求体使用 JSON，查询参数中的业务编号须 URL 编码。

| HTTP 接口 | 来源权限 | 输入或结果 |
| --- | --- | --- |
| GET /usage/v2/billing/plans | `usage:read` | `items` 只列可发放或更换的启用模板 |
| POST /usage/v2/billing/grants | `accounts:grant` | `account_id, plan_id, request_key` |
| GET /usage/v2/billing/summary?account_id=… | `usage:read` | 套餐、剩余额度、到期时间、超额、待结算数及 `management.actions` |
| POST /usage/v2/billing/replacements | `accounts:replace` | `account_id, plan_id, request_key, expected_revision`，按所选模板产生新发放记录 |
| POST /usage/v2/billing/resets | `accounts:reset` | `account_id, request_key, expected_revision`，重开当前额度窗口并保留原到期时间 |
| POST /usage/v2/billing/controls | `accounts:control` | `account_id, request_key, expected_revision, state`，状态可选 `suspended` 或 `active` |

第一次开通返回 `outcome=granted`。已有当前记录时，另一笔开通请求得到 `already_has_plan` 和该记录，即使已暂停或已到期。到期续开可明确更换为同一个模板。操作摘要中 `grant/replace/reset/suspend/resume` 各有 `allowed` 和 `reason`，前两项另含 `plan_ids`。账户首次开通前查摘要返回 404，此时从来源的模板目录选择即可。如果业务先登录，签票可能先于开通提交而被拒；开通完成后，后端可用原票据请求键重试。管理权限与模型消费权限独立。

接入方先持久化本次操作与 `request_key`，再发送请求。超时后带相同请求键和原始参数重复 POST，取回原操作回执。当前状态可从摘要查询。一个来源下的开通、更换、重置和启停共用幂等键空间。同键改参数或修订过时返回 409。撤权后同步按当前授权拒绝请求。

## PHP 接入示例

下列变量由宿主服务端根据已核验的业务上下文和已持久化的业务操作取值。正常登录与运营后台均可使用同一业务编号。

```php
use Bailing\Connect\UsageClient;
use Bailing\Connect\UsageModelClient;

$source = new UsageClient($coreUrl, $issuerSecret);
$grantRequest = ['account_id' => $accountRef, 'plan_id' => $planId, 'request_key' => $grantRequestKey];
$receipt = $source->grantAccountPlan($grantRequest);
$current = $source->getAccountPlanSummary($accountRef);

// 业务后端确认此次访问可使用该计费账户编号后签发。
$ticket = $source->issueAccountTicket([
    'account_id' => $accountRef, 'actor_ref' => $viewerRef,
    'request_key' => $ticketRequestKey, 'service_id' => $serviceId,
]);
$model = new UsageModelClient($coreUrl, $ticket['credential']);
$result = $model->requestModel([
    'operation_id' => $operationId, 'service_id' => $serviceId,
    'messages' => [['role' => 'user', 'content' => '你好']],
]);
```

## 模型凭据和结算

- 短票使用 `accounts:use` 和 `POST /usage/v2/model-tickets`，有效期 15 分钟。直接 Key 使用 `accounts:keys` 和 `POST /usage/v2/model-keys`，默认 30 天，也可提供有效的 `expires_at`。请求都需 `account_id, request_key`，可收窄到一个 `service_id`。短票可附加 `actor_ref`。Key 的管理和分发由获准的后端负责；持有同一 Key 的进程共享它的读取权限。
- 凭据管理使用 `GET` 或 `DELETE /usage/v2/model-{tickets,keys}/{id}`。查询与撤销只返回元数据。轮换使用 `POST /usage/v2/model-keys/{id}/rotate`，带 `request_key, expected_revision`，可选新到期时间。来源或账户修订失效后，业务方按新授权重新签发。
- 模型凭据可调用 `GET /usage/v2/model/models`、`POST /usage/v2/model/requests`、`POST /usage/v2/model/requests/stream` 和 `GET /usage/v2/model/requests/{operation_id}`。请为原业务请求持久化唯一 `operation_id`，并在重放时沿用原模型和正文。额度共享者使用不同结果归属；无操作者引用的短票读回范围限于该票，需跨票恢复时签发稳定的 `actor_ref`。同一 Key 的轮换保留其原请求归属。
- 每次派发复核当前凭据、来源、账户、模型及套餐。已耗尽则拒绝新派发。已经派发的请求按实际用量结算在派发时的套餐和周期，暂停、撤票、换套餐均不改记账归属。高并发时实际消费可能超过该期额度，摘要 `overageUsd` 显示超额值。等待结算和供应商结果未明的请求依原单查询。
- PHP、PHP 7 和 Node 提供套餐管理及凭据生命周期方法。PHP 两包的 `UsageModelClient` 支持普通和流式请求及查单。其他语言可调用相同的 HTTP 接口。网页小助手使用宿主签名的 v3 票据，签名示例和可用 SDK 见[嵌入式小助手按账户套餐计费](CHAT_ENTRY_BILLING.md)。

## 在对话中调用套餐模型工具

宿主从 `GET /usage/v2/capabilities` 读取 `model_gateway.model_tools`。当 `directory` 和 `execution` 均为 `true` 时，用当前账户的模型短票或 Key 访问以下接口。

| 操作 | 接口 | 用法 |
| --- | --- | --- |
| 发现工具 | `GET /usage/v2/model/tools` | `items` 仅列当前套餐、来源和凭据共同获准且已就绪的工具。工具包含 `service_id`、`tool.name`、`tool.description`、`tool.input_schema`。 |
| 执行工具 | `POST /usage/v2/model/tools/requests` | 提交 `operation_id`、目录中的 `service_id` 与 `arguments`。可附 `conversation_id` 和 `turn_id`。首次提交前将原请求持久化。 |
| 读取结果 | `GET /usage/v2/model/requests/{operation_id}` | 在 HTTP 202、网络超时或客户端恢复后查询原操作。`result_state=complete` 时读取 `response.outputs`。实际扣款以 `billing_state=settled` 的 `billed_usd` 为准。 |

例如，宿主从对话模型目录选择 `client_function_calling.supported=true` 的服务，把图片工具的名称、描述、输入结构转换为函数声明。收到完整的 `tool_calls` 后，按名称取回目录中对应的服务，校验参数，再发起工具请求。为每个工具调用持久化一个独立的 `operation_id`，并关联当前会话、对话回复和 `tool_call_id`。并行调用按各自的调用 ID 回填结果。客户端把图片显示在会话里，同时用对应的 `role=tool` 消息把结果交给模型续答。对话回合和图片各有独立的用量回执。

需要跨短票查图时，续签须保留来源、业务账户和稳定的 `actor_ref`，并获准访问原工具服务。同一操作重放沿用原 ID 与原参数，改参返回 HTTP 409。结果未知时继续核对原操作。下载结果或显示图片的重试也应沿用原图。若一张票被限制到某个对话模型，宿主可为获准工具另外领取同一账户与操作者的限域票。

部署时由正式迁移器应用 073–075。读取 `GET /usage/v2/capabilities`，以 `supported=true` 确认该实例的账本、凭据结构和唯一约束均已就绪。新账本索引从空的来源与编号映射开始。切换到此契约的接入方自行选择编号并开通，无须将既有成员资料或账户种类带入新账。旧在途请求可按原始派发记录完成结算。
