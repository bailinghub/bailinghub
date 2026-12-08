# 组织套餐的模型 Key 与短期凭证

[English](ORGANIZATION_MODEL_ACCESS.en.md)

付费账户、调用方和实际员工是三个独立概念。已开通套餐的组织可同时承担员工调用和无人值守系统调用。员工继续通过已有登录换票。组织系统可以直接使用组织模型 Key，也可以由可信业务后端验证自己的设备或门店密钥，再换取五分钟的模型凭证。中枢校验自身签发的凭据、组织授权与套餐；业务侧保存自己的密钥、验证地址及设备登记资料。

## 管理员设置

在「接入设置 → 身份来源 → 组织模型访问」选择现有组织和接入服务，授权该来源与这对组织、服务的组合。来源的账户与服务范围也须包含两者。接入服务可仅用于识别业务接入；请求中实际使用的 `service_id` 应从组织套餐的对话模型目录选择。

- **直接 Key。** 在该授权下为已生效套餐签发 Key，将首次回显的密钥交给可信调用方，后续请求使用 `Authorization: Bearer <组织模型 Key>`。运行只需此 Key。来源的服务端权限允许为空，管理员也可为现有来源增配这一项绑定。Key 可设失效时间；未设置时由管理方轮换或撤销。每项绑定有一把当前 Key。多个持有者共用该组织系统身份、原请求读取范围和额度。
- **短期凭证。** 来源另外需要 `organization:exchange`。后端验证自己的调用方后，用自己的来源凭据、从可信映射取出的 `account_id` 和接入 `service_id` 换取五分钟短票。纯模型访问无需套餐发放、额度管理或工具权限。
- **员工。** 继续使用 `/usage/v1/sessions/exchange`，按已有员工身份、成员关系与账户授权换票。审计中的 `actor_type=user` 携带真实 `user_id`。直接 Key 和组织短票均为 `actor_type=organization_service`、`user_id=null`，另有稳定的 `principal_id`、`issuer_id` 和扣费 `account_id`。共用一把 Key 的终端只能归属到同一个组织系统。

## 服务契约

读取 `GET /usage/v1/capabilities`。当 `organization_service.supported` 为 true 时可使用组织短票；当其 `direct_model_key` 为 true 时可使用直接 Key。对应迁移分别为 071 和 072。

| 操作 | 路径 | 参数或结果 |
| --- | --- | --- |
| 读取或更改组织系统授权 | `GET/PUT /admin/api/usage/issuers/{issuer}/organization-service-grants/{account}/{service}` | 修改提交 `request_key, expected_revision, enabled` |
| 查看或管理直接 Key | 上一管理路径加 `/model-key`，使用 GET / PUT | 修改提交 `request_key, expected_revision, action`，动作 `issue / rotate / revoke`，签发和轮换可加 Unix 毫秒 `expires_at`。仅首次成功签发或轮换返回明文 |
| 获取组织短票 | `POST /usage/v1/organization-sessions/exchange` | 以来源凭据提交 `request_key, account_id, service_id`，响应字段为 `credential, session`。同一次换票的传输重试保留键；凭证过期需用新键取得新票 |
| 撤销组织短票 | `POST /usage/v1/organization-sessions/revoke` | 来源凭据提交 `session_id, account_id, service_id` |
| 读取模型 | `GET /usage/v1/model/models` | 使用组织模型 Key 或短票。仅返回该套餐的对话模型目录 |
| 提交普通或流式请求 | `POST /usage/v1/model/requests` 或 `/usage/v1/model/requests/stream` | `operation_id, service_id, messages`。流式返回 SSE，末帧提供 operation；业务侧可将其转换为自己的 OpenAI 兼容输出 |
| 查看原结果 | `GET /usage/v1/model/requests/{operation_id}` | 得到派发和计费状态、实际 USD、操作者类型及可读取的原响应 |

### 客户端函数调用

在「用户与用量 → 模型服务 → 配置」为已验证的对话服务启用「客户端函数调用」。直接 Key 和组织短票使用同一规则。旧服务配置默认关闭；员工会话延续原有调用契约。宿主用实际组织凭据读取模型目录，按服务检查 `client_function_calling`。其中 `supported` 表示可声明客户端函数，`max_tools` 是单次声明数量上限，`tool_choice_modes` 列出 `auto`、`none`、`required`、`named` 中可用的模式。`parallel_tool_calls=true` 表示允许显式传入并行参数。对只有旧目录的实例，组织客户端按未开通处理。

普通和流式请求在模型接口提交 `tools`、`tool_choice`；指定函数用 `{"type":"function","function":{"name":"…"}}`。只有目录允许时才传 `provider_options.parallel_tool_calls`。宿主接收供应商原始 Chat Completions 响应，保留 `message.tool_calls`、字符串形式的参数、`finish_reason` 和可能为 null 的正文。流式 `provider.data` 是供应商 SSE 的文本块，一个块可以跨事件边界；按 SSE 解析后再按 choice 和 tool 的 index 拼接参数。把供应商当作普通正文返回的内容按文本展示。只有供应商明确输出的结构化调用可交给客户端执行。只提供文本标记的连接应保持关闭，直到供应商适配器能可靠区分特殊 token。

客户端自行授权并执行函数，将原助手消息（含供应商要求的推理字段）和带 `tool_call_id` 的 `role:"tool"` 结果加入历史，使用新的 `operation_id` 开始下一轮模型推理。部分供应商会在完整的 `assistant.tool_calls[]` 中附上整数 `index`，客户端可原样回传。网关向模型派发历史消息时按调用 ID 关联工具结果并去掉该索引。同一回合重试沿用原请求体和原 ID，已完成响应可以从 `operation.response` 读取。首次流式请求和原单重放共用这一份原始供应商响应；宿主应避免在实时输出后再重复播放末帧。组织系统继续使用组织套餐；平台工具目录和执行接口保持独立授权。数量或策略超出已配置能力时，在派发前返回 `USAGE_UNSUPPORTED_INPUT`；未开通该能力的组织服务沿用 `USAGE_FORBIDDEN`。

### PHP 调用

~~~php
use Bailing\Connect\UsageModelClient;

$models = new UsageModelClient($hubUrl, $organizationModelKey);
$directory = $models->listModels();
// 业务系统在发送前为原请求持久保存 operation_id、模型与消息。
$operation = $models->requestModel([
    'operation_id' => $originalOperationId,
    'service_id' => $selectedChatServiceId,
    'messages' => [['role' => 'user', 'content' => '今天有几个订单？']],
]);
$receipt = $models->getModelRequest($originalOperationId);
~~~

采用短票时，可信服务端使用 `UsageClient::exchangeOrganizationSession()` 返回的 `credential` 创建同一个 `UsageModelClient`。流式用 `streamModel($input, $onEvent)`。业务前端可按自己的交互协议接入，设备向宿主出示的口令、来源管理凭据和中枢模型 Key 分别保管。[PHP 示例](../sdk/php7/examples/organization-model.php)

## 计费、故障与恢复

- 幂等范围是身份来源、组织账户和原 `operation_id`。不同员工及其他组织主体各自隔离。调用方应确保本组织内各终端生成的标识不碰撞，并在派发前持久化原标识与输入。更换有效凭据后可查询同一个原请求。同键异体返回 HTTP 409 `USAGE_IDEMPOTENCY_CONFLICT`。
- 断线或重启后先 GET 原结果。普通请求可用同一标识和相同输入重试。流式中断可恢复已留存的最终结果；中途丢失的 SSE 分片不保证逐片重播。状态为 pending/unknown 时继续按原标识核对，勿另起一单。结算异步完成，以 `billing_state=settled`、`billed_usd` 为准。完整响应沿用网关七天保留期。
- 客户端缺少有效模型凭据返回 401 `USAGE_IDENTITY_REQUIRED`；已到期或失效的短票返回 401 `USAGE_IDENTITY_EXPIRED`。撤销或轮换后的旧 Key 不再被接受。撤销组织授权通常返回 403 `USAGE_ACCOUNT_FORBIDDEN`，停用组织返回 403 `USAGE_ACCOUNT_SUSPENDED`。恢复授权后换新票或轮换 Key，原凭据继续失效。
- 未开通、已暂停或模型不在套餐的请求返回 403 `SERVICE_NOT_ENTITLED`；套餐到期时，模型目录为空，新派发返回 403 `SUBSCRIPTION_EXPIRED`。总额或周期额度耗尽分别返回 402 `ALLOWANCE_INSUFFICIENT` 或 `QUOTA_WINDOW_EXHAUSTED`。已派发请求按原归属结算；组织服务无业务工具执行、套餐管理或查询其他员工对话的权限。
