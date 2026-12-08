# 嵌入式小助手按账户套餐计费

[English](CHAT_ENTRY_BILLING.en.md)

同一个聊天入口可以服务多个付款账户。宿主后端从当前已验证的业务上下文确定 `account_id`（使用哪个套餐）和 `actor_ref`（当前访客）。中枢将付款编号放在来源的命名空间内逐字匹配。共享账户的访客可以使用同一份额度，对话记录、异步结果和业务工具的授权分别按访客核对。

## 配置入口

在「聊天入口 → 基础接入」选取启用的业务票据签发方与内置 llm 路由。在「计费」打开套餐计费，选择具有 `accounts:use` 权限的用量来源和该来源获准使用的对话模型。

- **跟随业务后端签名的账户编号**适用于共用一个入口的多账户业务。宿主每次签票时决定本次使用哪个付款编号。
- **固定一个业务账户编号**适用于由同一账户承担全部费用的入口。填写该来源下已有效开通的业务编号。中枢仍逐次验证票据中的付款编号与固定值相符。

`GET /chat/{entry}/config` 返回 `billing.mode = account_plan` 和 `billing.ticket_version = 3`。派发使用入口的模型，套餐须包含此服务并有可用额度。当前计费入口支持文本和业务工具多轮调用。路由需关闭滚动摘要并解除知识库绑定，额外模型调用尚未纳入此计费路径。

## 宿主服务端

1. 从宿主自己核验过的访问上下文取付款编号和访客引用。访客引用可为宿主分配的稳定化名，须在同一来源及付款账户内唯一，且最长 64 个 UTF-8 字节。访客需要操作业务工具时，宿主负责将该引用与工具权限关联。浏览器提供的入口、访客或付款字段不能单独作为授权依据。
2. 用来源的服务端凭据访问 `POST /usage/v2/model-tickets`，提供 `account_id`、`actor_ref`、`request_key`，可以指定 `service_id`。票据签发的传输重试复用同一请求键。续签时生成新键，保留同一访客和付款编号。
3. 使用聊天入口绑定的业务接入方密钥签名。仅向网页返回 `{ticket, contextKey}` 并设置 `Cache-Control: no-store`。入口密钥、来源凭据和模型 bearer 均留在服务端。PHP 示例使用已构造的服务端 `UsageClient` 和宿主认证所得变量。

```php
$receipt = $usage->issueAccountTicket([
    'request_key' => $issuanceRequestKey,
    'account_id' => $billingAccountId,
    'actor_ref' => $visitorRef,
    'service_id' => $entryServiceId,
]);
$widgetTicket = \Bailing\Connect\Ticket::signAccountTicket($entrySigningSecret, $entryKey, $receipt);
$contextKey = hash('sha256', json_encode([$entryKey, $receipt['issuer_id'], $billingAccountId, $visitorRef], JSON_THROW_ON_ERROR));
header('Cache-Control: no-store');
header('Content-Type: application/json');
echo json_encode(['ticket' => $widgetTicket, 'contextKey' => $contextKey], JSON_THROW_ON_ERROR);
```

Node、Java 使用 `signAccountTicket`，Python 使用 `sign_account_ticket`，Go 和 .NET 使用 `SignAccountTicket`，参数依次为入口签发密钥、入口 key、短票回执。Go 回执类型为 `AccountModelTicket`。签名只接受有效短票，SDK 将网页票据有效期限制在五分钟与中枢短票剩余期限中的较短者。

## 宿主网页

```js
window.BailingChatBilling = {
  async getSession({ entry, refresh, signal }) {
    const response = await fetch('/assistant/session', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entry, refresh }),
      signal,
    });
    if (!response.ok) throw new Error('获取登录票据失败');
    return response.json();
  },
};
```

按原方式加载 `widget.js` 和 `data-entry`。宿主在切换付款编号、切换访客或退出登录前同步调用 `window.BailingChat?.invalidateBillingContext?.()`。组件关闭时会丢弃旧结果。已经交给模型的调用按原账户结算。小助手票据仅经 HTTPS 请求体传输，宿主及其反向代理应对票据端点禁记请求体和响应体。

## 提交、回读和计费

- 提交 `POST /chat/{entry}`，包含 `ticket`、`request_key`、`thread_id`、`message`。表单使用 `interaction_response` 和对应的 `submission_id`。同单重试须使用相同键和原内容，同键异体返回 409。
- 在 `POST /chat/{entry}/jobs/{jobId}/result` 传入 `{ticket}` 取结果。在 `POST /chat/{entry}/history` 传入 `{ticket, thread_id}` 取历史。访客用新票可以读回同一入口、同一来源、同一付款账户下自己的历史。共享付款编号不会赋予其他访客结果读取权。
- 每次模型派发都复核来源、账户、短票、服务、套餐和额度。工具调用前后的两次模型派发各有自己的 `operation_id`。宿主的业务工具仍单独校验签名和对应访客权限。模型回执中的 `account_id` 为业务付款编号，`actor_type=account_credential`、`actor_ref` 为宿主提供的访客引用，`user_id=null`。
- 缺少票据、已过期或被撤销时需重新取得票据。模型侧套餐过期返回 `SUBSCRIPTION_EXPIRED`，额度不足为 `ALLOWANCE_INSUFFICIENT` 或 `QUOTA_WINDOW_EXHAUSTED`。已经派发的请求按原账户结算。

### 网页票据编码

`v3.<payload>.<signature>`。payload 是 UTF-8 JSON 的无填充 base64url，包含 `uid`（与短票 `actor_ref` 相同）、Unix 秒 `exp`、`entry_key` 和 `billing: {issuer_id, account_id, ticket_id}`。signature 是入口票据签发方密钥对字符串 `v3.<payload>` 计算 HMAC-SHA256 得到的小写十六进制。中枢逐次按短票编号复核入口、访客和实际付款范围。

### 既有配置的版本辨识

若入口公开配置为 `billing.mode=usage_plan`、`ticket_version=2`，该入口仍引用旧用量会话。切换时应先在指定来源下开通业务编号对应的套餐，更新宿主的签票方法，再在该入口选用新来源与模型。旧版的 PHP 签票接口为 `Ticket::signBilling`，可参考[既有 v2 签票示例](../sdk/php7/examples/chat-billing.php)。
