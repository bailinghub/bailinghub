# BailingHub Core v0.12.1 · 控制台开发服务器安全更新

[English](RELEASE_NOTES_v0.12.1.en.md) · [升级与 SDK 下载](UPGRADE_v0.12.1.md) · [上一版](RELEASE_NOTES_v0.12.0.md)

开发者调试管理后台时，可能会让同一网络中的其他设备访问 Vite 开发服务器。根据 [Vite 安全公告 GHSA-p4f5-76q4-ffq7](https://github.com/vitejs/vite/security/advisories/GHSA-p4f5-76q4-ffq7)，受影响的开发服务器向网络开放时存在远程代码执行风险。

本版将控制台开发依赖和锁文件中的 Vite 从 6.4.5 更新至 6.4.6。请停止旧开发服务，在新版本源码中重新安装依赖，再按需启动。使用已构建的静态控制台不会自行启动 Vite 开发服务器。

从 v0.12.0 升级无需新增数据库迁移、修改配置或更新业务 SDK。应用接口和套餐行为保持不变。
