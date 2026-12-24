# 升级至 BailingHub Core v0.12.3

[English](UPGRADE_v0.12.3.en.md) · [版本说明](RELEASE_NOTES_v0.12.3.md)

## 从 v0.12.2 升级

暂停新请求，排空在途工作并备份配置、数据库和持久化卷。保留可恢复的上一版。从源码安装请使用 `v0.12.3` 标签，在根目录运行 `npm ci` 和 `npm run package:build`。使用 npm 的宿主请执行 `npm install --save-exact bailinghub@0.12.3`，检查锁文件并重新构建。容器部署请核对显式覆盖项，拉取 `bailinghub:0.12.3` 并重建容器，保留原数据卷。

从 v0.12.2 升级无需新增数据库迁移或更新业务 SDK。更早版本请先核对 [v0.12.0 迁移步骤](UPGRADE_v0.12.0.md)及 [v0.12.2 的 MySQL 8 首次连接要求](UPGRADE_v0.12.2.md)。

## 处理已有文件

1. 本地存储要让文件请求经过 Core。直接映射静态目录会绕开应用层策略。旧文件无需重写，下次回源时使用新策略。
2. 对于 COS 和 OSS，新写入的普通文档会设置下载元数据。请先保存旧对象清单和元数据，再按文档范围更新已有对象，设置 `Content-Type: application/octet-stream`、`Content-Disposition: attachment` 和 `Cache-Control: no-store`。保留媒体预览设置及原访问权限。
3. 检查反向代理、文件域名和 CDN，避免覆盖响应头。清除旧缓存，无法可靠失效的旧链接应停用并更换。建议用独立文件域名。详见[附件契约](CONTRACT.md)。

## 验收和回退

重启后检查 `GET /version` 和 `GET /health/ready`。在最终访问域名用无敏感信息的文档核实 GET 和 HEAD 的下载策略一致，下载后文件内容正确，图片预览与文本提取仍正常。链接的公开范围没有改变。若界面依赖直接打开文档，请改为下载操作。

回退时恢复上一版程序和静态资源，保留持久化数据。旧版缺少本次下载防护，回退期间应在文件服务层继续执行下载策略，或暂时关闭相关访问。

## 业务 SDK 安装与下载

下载所选归档和本版 [SHA256SUMS.txt](https://github.com/bailinghub/bailinghub/releases/download/v0.12.3/SHA256SUMS.txt)，将下载文件的 SHA-256 与同名条目逐一对照。

| 运行环境 | 安装路径 |
| --- | --- |
| PHP 8.1+ | 解压 [PHP 包](https://github.com/bailinghub/bailinghub/releases/download/v0.12.3/bailing-connect-php.tgz)，按[包说明](../sdk/php/README.md)配置 Composer 本地 path 仓库。 |
| PHP 7.3 兼容包 | 解压 [PHP 7 包](https://github.com/bailinghub/bailinghub/releases/download/v0.12.3/bailing-connect-php7.tgz)，按[包说明](../sdk/php7/README.md)接入。 |
| Node | 下载 [Node 包](https://github.com/bailinghub/bailinghub/releases/download/v0.12.3/bailing-connect-node.tgz)，在业务项目目录运行 `npm install ./bailing-connect-node.tgz`。套餐管理客户端从 `@bailinghub/connect/usage` 导入。 |
| Python、Go、Java、.NET | 使用[该版本 SDK 源码](https://github.com/bailinghub/bailinghub/tree/v0.12.3/sdk)内对应语言的说明。这些 SDK 支持网页签票，套餐管理可使用 v2 HTTP API。 |

PHP 两包还提供模型目录、普通请求、流式请求与原操作查单。图片工具目录和执行使用 HTTP 接口。SDK 按接入功能升级，先确认目标 Core 已启用相应能力。
