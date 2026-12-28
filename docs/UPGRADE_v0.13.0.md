# 升级至 BailingHub Core v0.13.0

[English](UPGRADE_v0.13.0.en.md) · [版本说明](RELEASE_NOTES_v0.13.0.md)

## 从 v0.12.3 升级

本次没有新增 SQL 迁移，无需重新向量化文档或强制更新业务 SDK。更早版本请同时核对 [v0.12.0 数据迁移](UPGRADE_v0.12.0.md)、[MySQL 首次连接](UPGRADE_v0.12.2.md)和[历史附件与缓存](UPGRADE_v0.12.3.md)。

暂停新请求并排空在途任务，备份配置、数据库、数据卷及原版本。按实际安装方式选择一路。

| 方式 | 操作 |
| --- | --- |
| 源码 | 在干净目录检出 `v0.13.0`，依次运行 `npm ci`、`npm run package:build`。保留外置配置和原持久化目录。 |
| npm 宿主 | 在宿主工程运行 `npm install --save-exact bailinghub@0.13.0`，核对锁文件后重新构建宿主。 |
| 容器 | 用本版 [Compose 文件](../docker-compose.images.yml)，核对镜像覆盖项，拉取 `bailinghub:0.13.0` 并重建应用容器，保留原卷。 |

按原部署方式启动，确认 `/health` 返回本版、`/health/ready` 就绪且无待执行迁移，再恢复接流。先用原配置检查一条常用问题及历史消息。

## 逐步启用

- 已有路由默认保留向量检索和参考策略。先在知识库对比一个明确术语、一个跨版本问题和一个资料中没有答案的问题。混合检索复用原向量，关键词索引按需建立，最低向量相关度只限制向量一路。
- 若要重排，先确认问题、可能包含的页面提示、候选标题和片段正文可以发给选定服务，再添加并验证专用重排凭证。先试前 8 段。拆分问题可能按子问分别调用，试答也会产生模型用量。对比操作不会保存为路由设置。
- 按权限绑定知识范围，试查目标版本和歧义问题。核对来源标题、引用位置及跨轮切换。正文标注状态 `references[].cited` 和来源标签 `source_label` 均按可选字段处理。严格档等待完整回复再核对，需评估首段等待时间。详见[控制台指南](user-guide/console-map.md)和[客户端契约](AGENT_CLIENT_RUNTIME_API.md)。
- 再发一条不同的提问，核对最近会话随之更新。检查一条纯通知和一条已有审批详情，无需执行审批。

## 回退

只需调整效果时，在新版本中恢复向量检索、关闭重排并选回参考策略。若需回退二进制版本，先暂停并排空请求，导出最新配置。在新版本移除旧版无法识别的路由字段、范围和重排凭证，或从升级前备份恢复兼容配置并保留后续必要修改。切回原应用及前端，验证就绪、聊天、引用和审批后再恢复服务。保留升级后的业务记录。

## 业务 SDK 安装与下载

下载所选归档和本版 [SHA256SUMS.txt](https://github.com/bailinghub/bailinghub/releases/download/v0.13.0/SHA256SUMS.txt)，将下载文件的 SHA-256 与同名条目逐一对照。

| 运行环境 | 安装路径 |
| --- | --- |
| PHP 8.1+ | 解压 [PHP 包](https://github.com/bailinghub/bailinghub/releases/download/v0.13.0/bailing-connect-php.tgz)，按[包说明](../sdk/php/README.md)配置 Composer 本地 path 仓库。 |
| PHP 7.3 兼容包 | 解压 [PHP 7 包](https://github.com/bailinghub/bailinghub/releases/download/v0.13.0/bailing-connect-php7.tgz)，按[包说明](../sdk/php7/README.md)接入。 |
| Node | 下载 [Node 包](https://github.com/bailinghub/bailinghub/releases/download/v0.13.0/bailing-connect-node.tgz)，在业务项目目录运行 `npm install ./bailing-connect-node.tgz`。套餐管理客户端从 `@bailinghub/connect/usage` 导入。 |
| Python、Go、Java、.NET | 使用[该版本 SDK 源码](https://github.com/bailinghub/bailinghub/tree/v0.13.0/sdk)内对应语言的说明。这些 SDK 支持网页签票，套餐管理可使用 v2 HTTP API。 |

PHP 两包还提供模型目录、普通请求、流式请求与原操作查单。图片工具目录和执行使用 HTTP 接口。SDK 按接入功能升级，先确认目标 Core 已启用相应能力。
