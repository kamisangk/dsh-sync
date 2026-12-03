# Changelog

## 0.2.1 (2026-12-03)

### Features
- **Per-Host Isolated Remote Backups**: Remote backups are now organized by hostname under `backup/<host>/<module>/<YYYYMMDD-HHMMSS>/` with per-host indices (`backup/<host>/<module>/index.json`) and a shared host registry (`backup/hosts.json`), so each machine maintains independent retention counts.
- **Cross-Host Restore & Legacy Compatibility**: Added a host selector dropdown in the Backup tab to browse, restore, or delete snapshots from any host (while always saving the pre-restore safety snapshot to the local host), plus automatic read/restore support for legacy un-scoped `backup/<module>/` snapshots.

## 0.2.0 (2026-12-02)

### Features
- **5-Module Sync**: Full support for Plugins, DSH Settings, Model Configuration, MCP Configuration, and Skill Configuration (`cordis.patch.yml`, `.mcp.json`, `$DSH_HOME/skills/`), resolving paths from `ctx.profileContext`.
- **3-Tab Compact Workbench**: Redesigned UI into **Sync / Backup / Connection** tabs with unified policy bars, per-module `Disabled` (`off`) direction, silent focus auto-refresh, and readable expandable YAML/JSON/Skill diff previews.
- **Independent Remote Backups & Clock-Anchored Schedules**: Fully decoupled remote backups (`backup/<category>/`) from sync, removed local `.dsh-sync/backups/` staging files, and added interval / daily / weekly background schedulers.
- **Smart Reconciliation & Safety**:
  - Single-side config edits auto-overwrite cleanly; offline dual edits prompt manual conflict resolution.
  - Baseline-tracked deletion propagation with opt-in `autoRemove` (`同步删除`) and `autoApply` (`同步安装`).
  - Ignore same-plugin version differences (sync presence + enablement only, silently refreshing newer remote versions).
  - Emptied/reset remote protection (`exists: false`) and mass-wipe auto-removal guardrails.

### Fixes
- Fixed WebDAV Lock mode & weak-ETag compatibility (e.g., TeraCLOUD) for manifests, module manifests, and backup indices.
- Fixed Git `--porcelain` stdout rejection detection so concurrent pushes retry cleanly, and preserved proxy/CA environment variables.
- Pruned stale files inside Skill directories during upgrades so hashes converge cleanly.
- Isolated per-module preview plans, `syncAll` error handling, and module failure attribution.

## 0.1.1

- Initial WebDAV & Git plugin inventory sync release.
