<p align="center"><img src="icon.png" alt="DSH-SYNC" width="128"></p>

<h1 align="center">DSH-SYNC</h1>

<p align="center">
  <img src="https://img.shields.io/badge/DSH-%E2%89%A50.2.2--rc.5-6366F1" alt="DSH">
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A522-339933?logo=node.js&logoColor=white" alt="Node.js">
  <img src="https://img.shields.io/badge/License-Apache--2.0-blue.svg" alt="License">
</p>

DSH-SYNC 是 DeepSeek Harness 的多机同步与远端备份插件：通过 WebDAV 或 Git 在多台机器之间同步 **插件、DSH 设置、模型配置、MCP 配置、Skill 配置** 五大模块，并提供完全独立的远端快照备份与一键恢复。

## 核心特性

- **五大模块独立同步**：
  - **插件**：同步插件清单与启用/禁用状态，自动忽略同一插件在不同机器上的版本号差异（本机版本更新时静默刷新远端记录）。
  - **DSH 设置 / 模型配置 / MCP 配置**：按 `cordis.patch.yml` 块级与 `.mcp.json` 服务级无损合并，API 密钥始终保留在本地 `.credentials.yaml`（`0600`），绝不上传。
  - **Skill 配置**：按 `$DSH_HOME/skills/<skill>/` 目录同步，远端更新时自动清理残留旧文件。
- **三方基线同步与防误删**：
  - **单边变更自动对齐**：配置模块本机修改覆盖上传、远端修改自动覆盖本机；离线双边同时修改同一项时进入冲突确认，并提供可展开的 YAML/JSON/Skill 内容预览。
  - **基线追踪删除**：配合「同步安装」与「同步删除」开关按需同步新增与卸载；远端清空/重置时自动重传本机数据、绝不误清本机，并内置全量误删拦截保护。
- **独立三标签工作台**：
  - **同步**：支持单模块选择「双向同步 / 仅上传 / 仅下载 / 不启用」，支持一键「全部同步」与定时同步（间隔 / 每天定时）。
  - **备份**：与同步完全解耦、互不影响；纯远端存储于 `backup/<主机名>/<模块>/<YYYYMMDD-HHMMSS>/`，支持保留份数配置、手动备份、定时备份（间隔 / 每天 / 每周）、恢复（恢复前自动留安全快照）及批量删除。
  - **连接**：支持 WebDAV（强 ETag 条件写入 + Lock/弱 ETag 兼容，如 TeraCLOUD）与 Git（HTTPS 令牌 / SSH，支持并发推送自动重试）。
- **Agent 工具**：注册 `dsh_plugin_sync` 工具，与设置界面共用同一套状态与校验逻辑。

## 快速开始

需要 DSH `0.2.2-rc.5` 以上（`<0.3.0`）和 Node.js 22+。在「插件 → 添加插件」中安装本插件，然后打开「设置 → DSH-SYNC」。

1. **连接**：在「连接」页选择 WebDAV 或 Git，保存并点击「测试连接」。Git 建议使用私有仓库。
2. **同步**：在「同步」页按模块设置方向，按需开启「同步安装 / 同步删除」或配置定时同步，点击「全部同步」或单模块「同步」。
3. **备份**：在「备份」页设置保留份数（0–50）与定时备份计划，随时点击「立即备份」或从远端快照一键恢复。

## 远端目录结构

- 同步清单：`dsh-sync.json`（插件）、`dsh-sync-settings.json`、`dsh-sync-models.json`、`dsh-sync-mcp.json`、`dsh-sync-skills.json`
- 远端备份：`backup/<主机名>/<模块>/<YYYYMMDD-HHMMSS>/` 与同目录 `index.json`

## 开发

```bash
npm test            # 单元与端到端边界测试
npm run smoke       # React stub 客户端渲染冒烟测试
npm pack --dry-run  # 检查发版打包内容
```

## 许可证

[Apache-2.0](LICENSE)
