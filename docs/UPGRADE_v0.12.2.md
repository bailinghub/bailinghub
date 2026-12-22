# 升级至 BailingHub Core v0.12.2

[English](UPGRADE_v0.12.2.en.md) · [版本说明](RELEASE_NOTES_v0.12.2.md)

## 从 v0.12.1 升级

保留配置、数据库、持久化卷及可恢复的上一版。暂停写入，排空请求并备份。按原安装方式选择 `v0.12.2` 源码、`npm install --save-exact bailinghub@0.12.2` 或 `bailinghub:0.12.2` 镜像。使用 Compose 时核对显式镜像标签，拉取新镜像并重建容器。使用 npm 的宿主应更新锁文件后重新构建。此补丁无需新增迁移。更早版本请先核对 [v0.12.0 迁移步骤](UPGRADE_v0.12.0.md)。

从新版源码安装时，在仓库根目录执行以下命令。

```sh
npm ci
npm --prefix web-admin ci --include=dev
npm ls mammoth mysql2
npm --prefix web-admin ls mammoth
npm run docx:vendor:check
npm run docx:test
npm run web-admin:check
```

确认库分发为 `1.12.3-bailinghub.1`，驱动为 `3.27.0`。重启服务，核对 `GET /version`、`GET /health/ready`、控制台静态资源和 DOCX 导入，再恢复流量。如需回退，保留数据并恢复上一版应用、静态资源和配置。旧版本仍受相关安全公告影响。

## 业务 SDK 安装与下载

下载所选归档和本版 [SHA256SUMS.txt](https://github.com/bailinghub/bailinghub/releases/download/v0.12.2/SHA256SUMS.txt)，将下载文件的 SHA-256 与同名条目逐一对照。

| 运行环境 | 安装路径 |
| --- | --- |
| PHP 8.1+ | 解压 [PHP 包](https://github.com/bailinghub/bailinghub/releases/download/v0.12.2/bailing-connect-php.tgz)，按[包说明](../sdk/php/README.md)配置 Composer 本地 path 仓库。 |
| PHP 7.3 兼容包 | 解压 [PHP 7 包](https://github.com/bailinghub/bailinghub/releases/download/v0.12.2/bailing-connect-php7.tgz)，按[包说明](../sdk/php7/README.md)接入。 |
| Node | 下载 [Node 包](https://github.com/bailinghub/bailinghub/releases/download/v0.12.2/bailing-connect-node.tgz)，在业务项目目录运行 `npm install ./bailing-connect-node.tgz`。套餐管理客户端从 `@bailinghub/connect/usage` 导入。 |
| Python、Go、Java、.NET | 使用[该版本 SDK 源码](https://github.com/bailinghub/bailinghub/tree/v0.12.2/sdk)内对应语言的说明。这些 SDK 支持网页签票，套餐管理可使用 v2 HTTP API。 |

PHP 两包还提供模型目录、普通请求、流式请求与原操作查单。图片工具目录和执行使用 HTTP 接口。SDK 按接入功能升级，先确认目标 Core 已启用相应能力。
