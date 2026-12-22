# BailingHub Core v0.12.2 · DOCX 解析与 MySQL 驱动安全更新

[English](RELEASE_NOTES_v0.12.2.en.md) · [升级与 SDK 下载](UPGRADE_v0.12.2.md) · [上一版](RELEASE_NOTES_v0.12.1.md)

- [Mammoth](https://github.com/advisories/GHSA-fp33-4hh4-xjj5) 从 1.12.0 升至 1.12.3，修复处理 DOCX 样式映射时的正则表达式拒绝服务问题。更新覆盖服务端文件文本提取和控制台知识库导入所用的库分发。
- [mysql2](https://github.com/advisories/GHSA-f763-mv98-7rv9) 的锁定版本从 3.24.3 升至 3.27.0，同时提高直接依赖下限。上游公告涉及 MySQL 在 `NO_BACKSLASH_ESCAPES` 模式下的客户端参数转义。

MySQL 8 请在无认证缓存时验证首次连接。内置 Compose 使用共享 Unix 套接字，外接数据库请先按升级指南配置可信连接。

从 v0.12.1 升级没有新增数据库迁移，不需要修改业务接口、套餐配置或 SDK。请更新服务端依赖并同时替换控制台构建产物。
