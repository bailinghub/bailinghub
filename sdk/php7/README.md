# bailing/connect（PHP 7.3 兼容版）

本包适用于 PHP 7.3 及以上版本，通过 fluent builder 声明工具。PHP 8.1 及以上也可选择支持属性注解的 `bailing/connect`。两包使用相同命名空间，请在一个项目中选择一套。

零依赖。能力声明遵循 ACC，验签与中枢接入约定见 `docs/CONTRACT.md §2.4`。

## 安装

从 Core v0.12.0 的发行附件下载并解压。可在同一发行页下载 `SHA256SUMS.txt` 核对归档。

```bash
curl -fLO https://github.com/bailinghub/bailinghub/releases/download/v0.12.0/bailing-connect-php7.tgz
tar -xzf bailing-connect-php7.tgz
```

将下列字段合入业务项目的 `composer.json`。首次安装运行 `composer install`。已有 lockfile 时运行 `composer update bailing/connect-php7`。相对目录从业务项目根目录计算。

```json
{
  "repositories": [{ "type": "path", "url": "./bailing-connect-php7" }],
  "require": { "bailing/connect-php7": "*@dev" }
}
```

自部署实例也提供 `/connect/bailing-connect-php7.tgz`，内容随该实例的 Core 版本更新。使用自有加载器时，将命名空间 `Bailing\Connect\` 映射到完整的 `src/`。

## 第一步：声明工具（builder，不动你的控制器）

```php
use Bailing\Connect\ToolSpec;
use Bailing\Connect\ToolDef;

$spec = ToolSpec::create('示例业务系统')              // 标题随便填，业务系统名
    ->tool(
        'staff_list',                            // 工具名（operationId）：定了就别改，改名会让 AI 认为这是另一个新工具
        'GET',                                   // method
        '/openapi/staff/list',                   // path（中枢拼在 base_url 后）
        'tenant.staff.read',                     // scope（路由白名单按它放行）
        '查询门店员工列表',                        // 一句话说明（AI 判断何时调用的首要依据）
        function (ToolDef $t) {
            $t->whenToUse('用户问员工、排班、人事时')
              ->returns('{code:1, data:[{id,name,role,dept}]}')
              ->examples([['dept' => '前厅']]);
            $t->query('dept', 'string', false, '按部门过滤', ['enum' => ['前厅', '后仓']]);
        })
    ->tool('staff_delete', 'DELETE', '/openapi/staff/delete', 'tenant.staff.delete', '删除门店员工',
        function (ToolDef $t) {
            $t->risk('high')                     // high = 先进人工审批
              ->confirm('AI 申请删除员工 #{staff_id}')  // 审批通知人话模板
              ->requiresSubject();               // 必须有操作主体；匿名访客看不到本工具
            $t->body('staff_id', 'integer', true, '员工 ID');
        })
    ->build();   // 或 ->buildJson() 直接拿 JSON 串
```

`ToolDef` 的链式方法一一对应注解字段（语义见各方法注释 / 8.x 版 `AiTool.php`）：
`risk()` `confirm()` `confirmWhen()` `requiresSubject()` `sensitive()` `readonly()` `idempotent()`
`rateLimit()` `timeoutMs()` `whenToUse()` `returns()` `examples()` `context()` `tags()` `deprecated()`，
参数用 `query()` / `body()`（第 5 参 `$opts` 可带 `enum` / `default` / `format` / `itemsType`）。

要点同注解版：
- **写接口**（非 GET）必须至少一个 `body()`/`query()` 参数，否则构建期报错（不让 AI 瞎猜参数）；
- **按参数升级确认**调 `->confirmWhen(...)`，例如金额超过阈值、跨主体、敏感字段命中才确认；
- **POST 实现的查询**调 `->readonly()`，AI 才敢放心调；
- **必须登录才有意义的接口**调 `->requiresSubject()`——匿名网页访客直接看不到它；
- **参数含手机号等敏感数据**调 `->sensitive()`——中枢审计只记键名。

构建期即体检：scope 缺失、写接口无参数、工具名/路由重复、risk 非法等会**直接抛 `InvalidArgumentException`**，CI 跑构建即完成体检，不会等发布后才在控制台"被跳过"列表里发现。

### 显式声明与缺省值

`readonly(false)` / `readonly(true)`、`idempotent(false)` / `idempotent(true)` 和显式 `risk('low'|'medium'|'high')` 都会原样写入 ACC。未调用相应方法时保持省略，由 ACC v1 及 OpenAPI binding 的缺省规则推导：GET + `readonly(false)` 且未设置 risk 为 `medium`；非只读 POST 显式 `risk('low')` 仍为 `low`。风险值不取消既有审批与最终业务授权要求。

升级后请重新生成、核对并刷新工具源声明。过去被省略的显式值现在会出现，JSON/ETag 可能变化，方法签名与 ACC 的 `version: 1` 不变。不需要批量给写接口添加 `risk('low')`。

实际生成器回归兼容 PHP 7.3，覆盖 24 种 readonly/risk 组合、6 种幂等声明组合及审批/主体保留检查：

```bash
php tests/declaration-serialization.php
# 用同一套测试检查另一个解包目录：
php tests/declaration-serialization.php /path/to/bailing-connect-php7
```

## 第二步：发布 spec

把 `buildJson()` 的产物挂到中枢「工具源」登记的 `spec_url`。裸 PHP 单文件：

```php
use Bailing\Connect\SpecServer;

$builder = ToolSpec::create('你的业务系统')
    ->authzProbe('/bailing/authz-probe') // 声明独立授权探针；宝塔站点建议用非点路径
    ->tool(/* ... */);
SpecServer::respond($builder, $secret); // $secret = 中枢「工具源」登记的签名密钥；中枢拉取时带 sha256= 签名校验
```

传入 `$secret` 时 `respond()` 会自动发送 `Cache-Control: private, no-store`，防止浏览器、代理或 CDN 缓存一次合法响应后旁路公开。框架里调用 `handle()` 时，把 `SpecServer::responseHeaders($secret)` 写进框架响应。确实要公开能力清单时，控制台明确选“允许公开”，代码用 `SpecServer::handlePublic(...)` / `SpecServer::respondPublic(...)`；旧的 `null` secret 写法继续兼容但不再推荐。公开清单不会放宽工具调用的验签与业务授权。

裸 PHP 明确公开时：

```php
SpecServer::respondPublic($builder);
```

框架模式受保护时，必须把 helper 返回的响应头写回框架响应：

```php
list($status, $body) = SpecServer::handle($builder, $secret, $method, $uri, $headers);
$response = response($body, $status);
$response->header(SpecServer::responseHeaders($secret));
return $response;
```

框架模式明确公开时改用 `SpecServer::handlePublic($builder, $method, $uri, $headers)`，并在控制台选择 `public_allowed`。

CI 预生成静态 JSON（量大时省去每次请求实时构建）：`php build-spec.php > tools.json`，`SpecServer::respond($spec, $secret, __DIR__.'/tools.json')` 传第 3 参走缓存。

> ⚠️ 宝塔/BT 面板：默认 vhost 的 `.well-known` 放行段会抢路由——约定路径建议用**非点开头**（如 `/bailing/tools.json`），spec_url 填它即可。详见控制台「工具源 → 接入说明」。

再挂一个独立授权探针端点（不要复用真实业务工具）。中枢刷新工具源时，会用不存在的主体探测它，确认业务侧授权闸默认拒绝：

```php
use Bailing\Connect\SpecServer;

SpecServer::respondAuthzProbe($secret, function ($subject) {
    // 必须走你自己的权限表；不存在的主体应返回 false。
    return $subject !== '' && PermissionService::canUseAiTools($subject);
}, '/bailing/authz-probe');
```

## 第三步：验签每个工具调用

中枢调你的业务接口时带签名（统一 `sha256=`）。在接口入口先验签（验签只回答"真是中枢发的吗"；能不能做这件事，你接着用自己的权限体系裁决）：

> **单一签名方案 `sha256=`**（算法名，非版本号；GitHub `X-Hub-Signature-256` 同款）。验签材料把 `X-Bailing-On-Behalf-Of` + `X-Bailing-Job-Id` 纳入 HMAC（从协议层钉死"谁/哪个任务"，防窗口内重放篡改这两个头换租户/绕幂等，见 CONTRACT §2.4b）。当前只接受 `sha256=` 标签；未来若改签名构造按 `docs/兼容性与升级.md` 走新标签 + 过渡窗。

```php
use Bailing\Connect\Verify;

// 写法 A：base_url 是纯源站（无路径前缀）——REQUEST_URI 即等于中枢签名的 path，直接验
if (!Verify::currentRequest($secret)) {
    http_response_code(401);
    exit('{"code":0,"msg":"bad signature"}');
}

// 写法 B（推荐，最稳）：base_url 带路径前缀 / 框架会重写 REQUEST_URI（ThinkPHP pathinfo 等）时，
// 传该端点在 spec 里声明的 path——只借 REQUEST_URI 的 query 段，路径段用你给的 spec path
if (!Verify::currentRequest($secret, '/goods/create')) { http_response_code(401); exit; }

$operator = Verify::onBehalfOf();   // 操作主体（验签通过后再用）；匿名任务返回 null
// → 用 $operator 走你自己的权限表裁决，再执行原有业务逻辑
```

**中枢签的是哪段 path（最易踩，见 CONTRACT §2.4b）**：签名串里的 path = 你 spec 里声明的 operation **path 原文**（如 `/goods/create`），**不含** base_url 的路径前缀；query = 本次 AI 调用的 query 位参数（`URLSearchParams` 编码），**不含**你框架的路由参数。所以：
- **base_url 建议用纯源站**（无路径前缀），端点挂在**干净固定路径**上，别走 `?i=&c=&a=&r=` 这类带路由 query 的入口；
- 否则用上面写法 B 传 spec path；
- 验签**用原始 `REQUEST_URI`（或写法 B），别从 `$_GET` 重组**（会改编码/顺序，必崩）。

联调头号坑是**服务器时钟偏移**：`Verify::failureReason()` 会区分 `timestamp_out_of_window` 与 `bad_signature`，先给服务器对时（ntp/chrony）。

## 操作主体 X-Bailing-On-Behalf-Of

`Verify::onBehalfOf()` 返回的就是你 `Ticket::sign($token, $你的操作人uid)` 签进票据的那个 **值原样**——中枢不解析、不约束格式（≤64 字节），匿名（无票据）时返回 `null`。拿到它走你自己的权限表裁决（如加商品时认定操作人）。详见下「访客票据」。

**🟢 多租户推荐姿势（强烈建议从第一天就用）**：既然中枢原样回传，多租户系统就该把**定位一个操作人所需的全部维度**编进这一个串，而不是只签裸 `uid`：

```php
// ❌ 只签裸 uid：单店能跑，接第二个租户时 uid=1 跨租户撞车，中枢无处补救
// ✅ 结构化主体：把租户一起带上（分隔符自定、≤64 字节）
$operator = Verify::onBehalfOf();            // 如 "tenant_179:user_1"
list($tenantId, $uid) = explode(':', $operator);
// 先用 $tenantId 划定数据边界，再用 $uid 认定操作人，照走自家权限表
```

租户隔离是你的业务域知识，编进主体串后**中枢零改动即支持任意多租户模型**；反之让中枢理解租户=把私有模型塞进通用契约必写死。**单租户也建议直接用 `"tenant_1:user_1"` 这类结构化主体**，免日后接第二租户时回头改签发逻辑+清历史。

## 访客票据（可选，聊天入口带登录身份时）

```php
use Bailing\Connect\Ticket;
// 单租户：$ticket = Ticket::sign($接入方token, (string) $user->id);
$ticket = Ticket::sign($接入方token, $tenantId . ':' . $user->id);  // 多租户推荐，如 "tenant_179:user_1"；页面渲染时签，塞给聊天组件 data-ticket
```

铁律：接入方 token 只存你的服务器，永不进前端——进前端的只有签好的短票。

## 业务后端主动调中枢

```php
use Bailing\Connect\HubClient;

$hub = new HubClient('https://hub.example.com', $接入方token);

$job = $hub->run('crm_1001', 'order-support', '查询订单处理建议', array(
    'principal' => array('id' => (string) $user->id, 'tenant' => (string) $tenantId),
));

$result = $hub->getJob($job['job_id']);
$hub->send('notice_1001', 'team-im', 'user_001', '任务已完成');
```

## 本地 Agent 网页授权（可选）

`AgentAuth` 是现有 PHP 7.3 SDK 的可选模块，不是第二套 SDK。业务网页先用自己的登录态确定当前操作人，后端再用接入方 Client Token 调中枢：

```php
use Bailing\Connect\AgentAuth;

$agentAuth = new AgentAuth('https://hub.example.com', $clientToken);
$context = $agentAuth->context($authorizationId);

$result = $agentAuth->approve(
    $authorizationId,
    array(
        'id' => (string) $user->id,
        'tenant' => (string) $tenantId,
        'roles' => $user->roles,
    ),
    'tenant_' . $tenantId . ':user_' . $user->id,
    $context['requested_routes']
);

// 浏览器只跳转 $result['redirect_uri'] 完成 loopback 回调。
// 用户取消时：$agentAuth->deny($authorizationId);
// 员工离职/设备丢失：$agentAuth->revokeSession($sessionId);
```

`principal`、`on_behalf_of` 和 `allowed_routes` 必须由业务后端根据当前登录态与自身权限生成，不得从前端表单原样透传。Client Token 只存业务服务端，不得写进网页 JavaScript、URL、本地 Agent 或插件配置。授权协议只绑定业务身份、路由和设备会话，不承载套餐、付费或权益字段。

完整关系与 HTTP 契约见中枢文档 `docs/AGENT_CLIENT_QUICKSTART.md` 和 `docs/AGENT_AUTH_API.md`。

**Core 0.7.0 配套的生命周期接口**支持核对和收回现有授权。请同时升级本 SDK 下载包与 Core。PHP 7.3 版与 PHP 8.1+ 版方法和语义一致：

```php
$page = $agentAuth->listSessions(array('tenant' => (string) $tenantId, 'limit' => 20));
$context = $agentAuth->context($authorizationId);
$session = isset($context['session']) ? $context['session'] : null;
$revoked = $agentAuth->revokeAuthorization($authorizationId);
```

默认每页 20 条、最大 100；下一页保留全部筛选条件并传 `next_cursor`，null 表示结束。按操作人
筛选必须同时传 `principal_id` 与 `tenant`，无租户用 `tenant => ''`。分页反映当前状态，不是跨请求
快照。`session` 缺失/null 不可猜测；`active` 不保证业务账号仍有权限，过期按 refresh 生命周期判断。
撤销同一授权可幂等重试，503/超时或 consumed 映射缺失的 404 不代表成功。后端先确认管理权限，
再调用这些方法；Client Token 不进入浏览器。完整字段见
[Agent Auth v1](https://github.com/bailinghub/bailinghub/blob/v0.12.0/docs/AGENT_AUTH_API.md)。

### 授权后显示业务名称

Core 0.7.0 支持批准授权时附上服务端读取的业务名称。原四参数调用保持兼容；第五参数可选，名称可用于门店、公司、项目等业务对象。

```php
$result = $agentAuth->approve($authorizationId, $principal, $onBehalfOf, $allowedRoutes, array('name' => $accountName));
$session = $agentAuth->updateSubjectDisplay($sessionId, array('name' => $accountName));
// 仅清除显示信息，不撤销或替换授权：
$session = $agentAuth->updateSubjectDisplay($sessionId, null);
```

名称由业务后端从真实记录读取，不参与身份或权限判断；更新只允许当前接入方自己的有效会话。
旧授权没有名称时显示待同步，不需要重新登录或重建连接。详见
[授权名称与三方职责](https://github.com/bailinghub/bailinghub/blob/v0.12.0/docs/AGENT_SUBJECT_DISPLAY.md)。

## 范例

- `examples/build-spec.php`：完整 builder 范例（覆盖全部字段；与 8.x 版同源，跑同一个跨语言契约测试）
- `examples/well-known.php`：裸 PHP 托管 spec 范例

## 按业务账户管理套餐

服务端使用来源凭据创建 `Bailing\Connect\UsageClient`。用 `listAccountPlans()` 读取获准模板，保存业务订单的 `request_key`、`account_id` 和所选 `plan_id` 后调用 `grantAccountPlan($input)`。用 `getAccountPlanSummary($accountId)` 查看当前权益。重置和更换分别使用 `resetAccountAllowance($input)` 和 `replaceAccountPlan($input)`，提交当前发放的 `expected_revision`。回包丢失时复用原键和原参数。[v2 账户与模型访问契约](https://github.com/bailinghub/bailinghub/blob/v0.12.0/docs/EXTERNAL_BILLING_ACCOUNTS.md)

## v1 身份换票与套餐管理

`Bailing\Connect\UsageClient`（PHP 7.3） 使用独立的服务端 Usage issuer 凭据，提供 `exchangeSession`、`revokeUser`、`listBillingPlans`、`getBillingSummary`、`grantBillingPlan`、`controlBillingPlan` 和 `resetBillingAllowance`。不要复用业务 Client Token，也不要把 issuer 凭据或管理方法交给浏览器、智能体客户端或 MCP 模型工具。

业务后端根据已验证登录提交 `request_key/tenant/subject/generation/service_id` 换取短期模型凭证。`model_access: "service"` 限定所选模型；显式 `"token_gateway"` 可在身份来源及套餐允许的模型交集中选择，不扩大业务权限。只将短期凭证和固定身份交给对应使用人。登录不依赖套餐摘要成功；未开通套餐通过摘要的 `grant=null` 表达。

`grantBillingPlan(accountId, input)` 的 input 包含原 `request_key`、`plan_id`、`expected_revision`。`controlBillingPlan(accountId, input)` 使用原请求键、当前修订和 `state: active|suspended`。`getBillingSummary(accountId)` 读取当前账户美元余额、实际费用与周期状态，不执行模型。向用户展示时只使用摘要 `presentation`：额度包显示积分，周期套餐显示剩余百分比；美元字段用于计费核账；原始 Token 用量保留在模型请求明细中。售价、收款和合同由业务系统负责。

`resetBillingAllowance(accountId, { request_key, expected_revision })` 对应 `POST /usage/v1/external/billing/accounts/:id/reset`，只接受这两个字段，适用于当前仍有效且启用的套餐。它创建新的额度记录，返回 `BillingGrant` 和 `reset.previousGrantId/actor/at`；保留原到期时间和历史账本，不续期、不退款，也不取消已派发请求。已派发请求仍按原额度记录与原周期结算。暂停、过期或尚未生效的套餐不能重置。

业务后台验证操作员后，先保存请求键和完整参数。目录和摘要需要 `usage:read`，开通、更换和重置需要 `entitlements:write` 及 `allowance:grant`，暂停或恢复需要 `entitlements:write`。支持委托的中枢在来源摘要的 `management.actions` 中分别报告该账户的开通、更换、重置权限及原因。中枢管理员可把自己发放的套餐按账户明确委托重置或更换，操作回执保留 `sourceOwner` 并记录 `actorSource`。旧中枢继续按原来源管理套餐。 [按账户权限准备请求并恢复原单的 PHP 示例](examples/delegated-billing.php)

此组 v1 管理方法使用 `/usage/v1/external/billing/`。套餐目录返回 `config.priceUsd`、周期套餐必填的 `config.periodAllowanceUsd`、`periodUnit`、`duration`、`serviceIds` 和 `multiplier`。周期套餐售价与每周期额度是两个独立字段；账户摘要使用 `bailing.billing-summary.v1`，美元余额为 `availableUsd`，已消费为 `consumedUsd`，客户展示使用 `presentation`。

管理写入不会自动重试。`outcome=unknown` 表示结果未确认，不代表执行失败；回包丢失时沿已保存的原键、原参数核对或重发，不能换新键重复发放/重置，也不能重新计算 `expected_revision`。旧版中枢未提供重置入口时会返回 `USAGE_UNSUPPORTED`，SDK 不降级为开通新套餐。异常只包含脱敏错误码、`outcome`、`requestKey` 和安全反馈。`revokeUser` 按原 tenant/subject/generation 幂等停用，不需要 request_key。

完整契约见 [模型服务与套餐计费](https://github.com/bailinghub/bailinghub/blob/v0.12.0/docs/MODEL_BILLING.md)。安装业务 SDK 本身不接管本地模型流量；客户端接入模型请求/流式入口后才会计量。


示例将准备和发送分开：先调用 `prepareBillingPlan` 并持久化 `grantInput`，再调用 `applyBillingPlan`；回包不确定时沿用已保存的输入，不能重新计算修订。重置使用同样的两阶段方式：`prepareBillingReset` 生成并持久化 `resetInput`，`applyBillingReset` 只发送已保存的输入。服务端开通和重置示例见 [examples/billing.php](examples/billing.php)。


## 嵌入式聊天使用账户套餐

宿主后端用可信来源凭据调用 `POST /usage/v2/model-tickets`，传入当前付款编号 `account_id`、访客引用 `actor_ref` 和本次签发的 `request_key`。用回执签发网页小助手票据。

```php
$ticket = Ticket::signAccountTicket($clientToken, $entryKey, $receipt);
```

网页通过 `getSession` 取得签好的短票和稳定的 `contextKey`。来源凭据、入口签发密钥和模型 bearer 保存在服务端。[账户签票与切换流程](https://github.com/bailinghub/bailinghub/blob/v0.12.0/docs/CHAT_ENTRY_BILLING.md)

## 组织服务模型调用

业务服务端可以直接使用管理员为组织签发的模型 Key。示例中的 `$operationId` 是业务后端随请求持久化的原始操作号。新的模型调用分配新号，查询或恢复同一调用时沿用原号。

```php
use Bailing\Connect\UsageModelClient;

$model = new UsageModelClient($hubUrl, $organizationModelKey);
$items = $model->listModels()['items'];
$request = ['operation_id' => $operationId, 'service_id' => $selectedServiceId,
    'messages' => [['role' => 'user', 'content' => '请返回数字 7']]];
$receipt = $model->requestModel($request);
```

从 `listModels()` 的当前目录选择 `service_id`。需要流式输出时，用 `streamModel($request, $onEvent)` 提交一次；回调按到达顺序收到 `started`、`provider`、`operation` 事件，返回值为最终的操作回执。普通和流式提交是同一请求的两种选择。连接中断或进程重启后，优先用 `getModelRequest($operationId)` 查询。收到 `USAGE_OPERATION_NOT_FOUND` 且仍需提交时，重放已保存的原号及原请求体。模型完成与结算可先后发生，按原号核对 `result_state`、`billing_state` 和 `billed_usd`。

也可由获准的业务后端用来源凭据换取五分钟的组织会话。来源须获 `organization:exchange` 授权，账户与服务须在来源授权范围。后端发起换票前先校验业务来访方，从受信映射选择组织。签发的模型 Key 和短期用量凭据均可交给同一个 `UsageModelClient`。

```php
use Bailing\Connect\UsageClient;
use Bailing\Connect\UsageModelClient;

$issuer = new UsageClient($hubUrl, $issuerToken);
$opened = $issuer->exchangeOrganizationSession([
    'account_id' => $accountId, 'service_id' => $exchangeServiceId, 'request_key' => $exchangeKey,
]);
$model = new UsageModelClient($hubUrl, $opened['credential']);
```

`request_key` 仅标识一次换票。换票回执丢失可用相同请求键与原参数恢复；短期凭据到期后用新换票键获取同一组织的新会话，继续核对原模型操作。指定会话可通过 `$issuer->revokeOrganizationSession(['account_id' => $accountId, 'service_id' => $exchangeServiceId, 'session_id' => $opened['session']['sessionId']])` 撤销。组织模型 Key 由管理员单独签发和撤销。组织服务账单的 `actor_type` 为 `organization_service`，`user_id` 为 `null`。

命令行示例读取环境变量 `BAILING_HUB_URL` 和 `BAILING_MODEL_KEY`。换票模式改设 `BAILING_USAGE_ISSUER_TOKEN`、`BAILING_ACCOUNT_ID`、`BAILING_EXCHANGE_SERVICE_ID` 和 `BAILING_EXCHANGE_KEY`。在 SDK 目录下执行：

```sh
php examples/organization-model.php models
php examples/organization-model.php request < saved-request.json
php examples/organization-model.php result original-operation-id
```

流式提交可运行 `php examples/organization-model.php stream < saved-request.json`。模型 Key、来源凭据及组织会话凭据保存在受控服务端。[可执行示例](examples/organization-model.php)
