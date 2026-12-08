# 百灵中枢 Python SDK

业务系统侧 SDK，用来生成工具源 OpenAPI、签发聊天访客票据、校验中枢工具调用签名、校验 callback 签名、实现 authorize 探针，并调用中枢 `/run`、`/jobs/{id}`、`/send`。

## 安装

```bash
python3 -m pip install "bailing-connect @ git+https://github.com/bailinghub/bailinghub.git@v0.12.0#subdirectory=sdk/python"
```

也可以从 v0.12.0 源码根目录运行 `python3 -m pip install ./sdk/python`。安装完成后用 `from bailing_connect import sign_account_ticket` 导入网页签票函数。

在 Core 源码根目录运行示例

```bash
python3 sdk/python/examples/build_spec.py > tools.json
```

## 生成工具源

```python
import json
from bailing_connect import build_openapi_spec, param, tool

spec = build_openapi_spec(
    title="CRM 工具源",
    version="1.0.0",
    authz_probe={"method": "POST", "path": "/.well-known/bailing/authz-probe"},
    tools=[
        tool(
            name="member_query",
            method="GET",
            path="/api/members/{id}",
            description="查询会员基础资料",
            scope="member.read",
            requiresSubject=True,
            params=[
                param("id", **{"in": "path", "required": True, "description": "会员 ID"})
            ],
        ),
        tool(
            name="refund_request_create",
            method="POST",
            path="/api/refunds/requests",
            description="创建退款申请",
            scope="refund.request",
            risk="medium",
            requiresSubject=True,
            confirmWhen=[{"param": "amount", "op": ">", "value": 500, "label": "超过 500 元退款需人工确认"}],
            params=[
                param("order_id", required=True, description="订单 ID"),
                param("amount", type="number", required=True, description="退款金额，单位元"),
                param("reason", required=True, description="退款原因"),
            ],
        )
    ],
)

print(json.dumps(spec, ensure_ascii=False, indent=2))
```

## 验签与授权

```python
from bailing_connect import verify_tool_call

raw_body = request.get_data(as_text=True)
path_with_query = request.full_path.rstrip("?")
on_behalf_of = request.headers.get("x-bailing-on-behalf-of", "")
job_id = request.headers.get("x-bailing-job-id", "")

ok = verify_tool_call(
    secret=os.environ["BAILING_TOOL_SECRET"],
    method=request.method,
    path_with_query=path_with_query,
    body=raw_body,
    timestamp=request.headers.get("x-bailing-timestamp"),
    signature=request.headers.get("x-bailing-signature"),
    on_behalf_of=on_behalf_of,
    job_id=job_id,
)

if not ok:
    abort(401)
if not can_user_read_member(on_behalf_of):
    abort(403)
```

验签只证明请求来自中枢，不代表这个主体有权限执行该动作。业务工具端点必须先验签，再按 `X-Bailing-On-Behalf-Of` 走自身权限表做授权裁决。

## 访客票据与 HubClient

```python
import os
from bailing_connect import HubClient, sign_ticket

ticket = sign_ticket(os.environ["BAILING_CLIENT_TOKEN"], f"{tenant_id}:{user_id}")

hub = HubClient("https://hub.example.com", os.environ["BAILING_CLIENT_TOKEN"])
job = hub.run(
    request_id=f"crm_{order_id}",
    route="order-support",
    input="查询订单处理建议",
    metadata={"principal": {"id": str(user_id), "tenant": str(tenant_id)}},
)
result = hub.get_job(job["job_id"])
hub.send("notice_1001", "team-im", "user_001", "任务已完成")
```

### 套餐计费入口

宿主后端用可信来源凭据调用 `POST /usage/v2/model-tickets`，传入当前付款编号 `account_id`、访客引用 `actor_ref` 和本次签发的 `request_key`。用回执签发网页小助手票据。

```python
from bailing_connect import sign_account_ticket
ticket = sign_account_ticket(client_token, entry_key, receipt)
```

网页通过 `getSession` 取得签好的短票和稳定的 `contextKey`。来源凭据、入口签发密钥和模型 bearer 保存在服务端。[账户签票与切换流程](../../docs/CHAT_ENTRY_BILLING.md)

## 声明字段的省略与显式值

未设置的 `risk`、`readonly`、`idempotent` 不会写入 ACC 声明。显式的 `risk: low/medium/high` 和布尔值 `false/true` 都会保留，包括 GET 上的 `false`。省略风险时，按 ACC OpenAPI binding：显式只读优先于 HTTP 方法；未声明只读的 GET 默认 low，其余非只读操作默认 medium。风险声明不代替审批或业务最终授权。

升级后应重新生成声明并比较差异；不要把以前省略的字段一律补成 low。 `tool()["risk"]` 在未设置时现在为 `None`，不再是 `"low"`；直接读取构建中间对象的调用方需兼容未设置状态。

回归：`python3 sdk/python/tests/test_declaration.py`（24种只读/风险组合及6种幂等组合）。
