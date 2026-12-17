# 升级至 BailingHub Core v0.12.1

[English](UPGRADE_v0.12.1.en.md) · [版本说明](RELEASE_NOTES_v0.12.1.md)

## 从 v0.12.0 升级

保留现有配置、数据库、持久化卷及可恢复的上一个版本。按原方式暂停写入、排空请求并备份。使用 `v0.12.1` 源码、`bailinghub@0.12.1` 或 `bailinghub:0.12.1` 镜像。检查 Compose 中显式指定的镜像标签。此补丁没有新增迁移。更早的版本请先核对 [v0.12.0 的迁移步骤](UPGRADE_v0.12.0.md)。

从源码开发控制台时，先停止旧的 Vite 进程，在新版源码根目录执行以下命令。

```bash
npm ci
npm --prefix web-admin ci --include=dev
npm --prefix web-admin ls vite
npm run web-admin:check
```

确认 Vite 使用 6.4.6。开发服务仅在需要时启动，并限制网络访问。部署后检查 `GET /version`、`GET /health/ready` 及控制台静态资源加载，再恢复流量。需要回退时保留现有数据并恢复原应用和配置，不要重新开放旧版开发服务器。

## 业务 SDK 安装与下载

下载所选归档和本版 [SHA256SUMS.txt](https://github.com/bailinghub/bailinghub/releases/download/v0.12.1/SHA256SUMS.txt)，将下载文件的 SHA-256 与同名条目逐一对照。

| 运行环境 | 安装路径 |
| --- | --- |
| PHP 8.1+ | 解压 [PHP 包](https://github.com/bailinghub/bailinghub/releases/download/v0.12.1/bailing-connect-php.tgz)，按[包说明](../sdk/php/README.md)配置 Composer 本地 path 仓库。 |
| PHP 7.3 兼容包 | 解压 [PHP 7 包](https://github.com/bailinghub/bailinghub/releases/download/v0.12.1/bailing-connect-php7.tgz)，按[包说明](../sdk/php7/README.md)接入。 |
| Node | 下载 [Node 包](https://github.com/bailinghub/bailinghub/releases/download/v0.12.1/bailing-connect-node.tgz)，在业务项目目录运行 `npm install ./bailing-connect-node.tgz`。套餐管理客户端从 `@bailinghub/connect/usage` 导入。 |
| Python、Go、Java、.NET | 使用[该版本 SDK 源码](https://github.com/bailinghub/bailinghub/tree/v0.12.1/sdk)内对应语言的说明。这些 SDK 支持网页签票，套餐管理可使用 v2 HTTP API。 |

PHP 两包还提供模型目录、普通请求、流式请求与原操作查单。图片工具目录和执行使用 HTTP 接口。SDK 按接入功能升级，先确认目标 Core 已启用相应能力。
