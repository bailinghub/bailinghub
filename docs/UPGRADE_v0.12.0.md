# 将 Core 从 v0.11.1 升级到 v0.12.0

[English](UPGRADE_v0.12.0.en.md)

## 数据库与应用

1. 记录当前 Core 版本、镜像摘要、配置与数据库位置。暂停新任务与套餐写入，排空进行中的请求，记录待结算操作号。备份状态库、配置库、持久化文件和凭据，保留可恢复的旧版制品。可以先在备份副本上比较迁移清单。[离线升级规划](UPGRADE_PLAN.md)
2. 选择与部署方式相应的 v0.12.0 制品。源码使用 `v0.12.0` 标签，嵌入式宿主固定 `bailinghub@0.12.0`，镜像使用 `bailinghub:0.12.0`。保留原配置、数据库和卷。已有 Compose 环境如显式设置了镜像覆盖项，需同步更新。
3. 使用新版正式迁移器顺序应用 069–075。源码部署在新版目录运行 `npm ci` 后执行 `npm run db:init`。此命令只处理配置中的 MySQL 状态库。官方 Docker 入口启动时会对该库执行同一命令。独立 MySQL 配置库由宿主调用 `migrateBailingHubCoreSchema({ mysql: configurationDatabase })` 单独迁移。状态库与配置库共库时只需迁移一遍。JSONL 状态文件沿用原格式，其独立 MySQL 配置库仍需迁移。全新安装也使用同一迁移器。[SQL 说明](../sql/README.md) · [Kernel API](KERNEL_HOST_API.md)

| 迁移 | 升级后的数据 |
| --- | --- |
| 069–070 | 新增来源套餐策略、委托和操作审计，以及聊天入口的可选计费配置。已有入口保持原计费设置。 |
| 071–072 | 新增组织授权、短票、模型 Key 及请求归属。保留既有成员、套餐、余额与历史请求。 |
| 073–075 | 新增来源与业务编号映射、账户模型凭据、结果归属。新映射初始为空，由获准的业务后端在首次开通时建立。旧账本保留原归属。 |

## 恢复接单前

- 核对 `GET /version` 的版本与 `GET /health/ready` 的 HTTP 200，分别核实各 MySQL 数据库已应用 069–075。确认原有账户的套餐、到期时间和账本记录可查。
- 使用新业务账户前，检查 `GET /usage/v2/capabilities` 的 `supported`。管理员按来源配置准发模板、全部相关模型和所需操作。用来源身份读取 `GET /usage/v2/billing/plans`，与实际授权对照。写操作使用持久化的 `request_key`。重置和更换同时提交当前发放修订 `expected_revision`。[业务账户](EXTERNAL_BILLING_ACCOUNTS.md)
- 对新网页计费入口，核对 `GET /chat/{entry}/config` 返回 `billing.mode=account_plan` 和 `billing.ticket_version=3`，再切换宿主签票逻辑。既有 `usage_plan` 入口继续使用 v2 网页票据。模型服务的客户端函数调用需要管理员按服务启用，宿主通过目录检查可用能力。[聊天入口](CHAT_ENTRY_BILLING.md)

## 业务 SDK 安装与下载

下载所选归档和本版 [SHA256SUMS.txt](https://github.com/bailinghub/bailinghub/releases/download/v0.12.0/SHA256SUMS.txt)，将下载文件的 SHA-256 与同名条目逐一对照。

| 运行环境 | 安装路径 |
| --- | --- |
| PHP 8.1+ | 解压 [PHP 包](https://github.com/bailinghub/bailinghub/releases/download/v0.12.0/bailing-connect-php.tgz)，按[包说明](../sdk/php/README.md)配置 Composer 本地 path 仓库。 |
| PHP 7.3 兼容包 | 解压 [PHP 7 包](https://github.com/bailinghub/bailinghub/releases/download/v0.12.0/bailing-connect-php7.tgz)，按[包说明](../sdk/php7/README.md)接入。 |
| Node | 下载 [Node 包](https://github.com/bailinghub/bailinghub/releases/download/v0.12.0/bailing-connect-node.tgz)，在业务项目目录运行 `npm install ./bailing-connect-node.tgz`。套餐管理客户端从 `@bailinghub/connect/usage` 导入。 |
| Python、Go、Java、.NET | 使用[该版本 SDK 源码](https://github.com/bailinghub/bailinghub/tree/v0.12.0/sdk)内对应语言的说明。这些 SDK 支持网页签票，套餐管理可使用 v2 HTTP API。 |

PHP 两包还提供模型目录、普通请求、流式请求与原操作查单。图片工具目录和执行使用 HTTP 接口。SDK 按接入功能升级，先确认目标 Core 已启用相应能力。

## 回退与账本核对

停止接单和所有写入，排空在途请求并保存升级后产生的发放、凭据和结算回执。旧程序可能拒绝带有新迁移记录的库。先在副本验证旧制品与数据库组合，必要时将应用、配置和数据库恢复至同一备份点。保留迁移账本。恢复数据库后，按原操作号对账备份点之后已发生的模型消费与下游业务操作。核实结果时使用原单，避免重复执行。[版本说明](RELEASE_NOTES_v0.12.0.md)
