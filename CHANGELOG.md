# 0.2.0

- Added a same-origin bilingual manager, connection diagnostics and read-only scope-specific similarity hints.
- Added explicit off, local and remote embedding modes. Existing key-only deployments must choose a mode.
- Automatic trash expiry now requires AUTO_PURGE_TRASH=true. Existing retention periods apply only after opt-in.
- Added private setup, staged upgrade, full SQLite snapshot and restore, and explicit migration preview, apply and verification. The importer requires a source path and explicit target for network operations.
- Added normalized source and plugin packaging and a manual multi-platform release workflow. Upgrade the server before the plugin. See OPERATIONS.md.

# 0.1.1

- Purging now removes revision history. Added a one-time SQLite migration and a startup retention sweep.
- Trash actions bind to one deletion, expire on restore and use short IDs. Older clients must upgrade.
- Memory, index and revision writes commit together. Delayed updates detect edited, deleted and recreated targets.
- Migration preserves scope keys and trash, checks lengths and splits payloads. Ambiguous project mappings block uploads.
- Search merges substring, keyword and compatible vector candidates, checks active versions and returns full paginated totals. Added vector rebuilding.
- Fixed first-entry context limits, malformed health responses and unsafe deployment defaults. Added an icon, license text, benchmark and deployment notes.

Back up before upgrading. See README.md for schema and client compatibility.
