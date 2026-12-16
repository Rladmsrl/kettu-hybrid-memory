// Additive tables keep existing v2 files and the offline snapshot tooling compatible.
export function installAI(sql) {
  const invalidate = `
      DELETE FROM ai_allowed WHERE pk=NEW.pk;
      DELETE FROM ai_notes WHERE pk=NEW.pk;
      DELETE FROM ai_jobs WHERE pk=NEW.pk;
      DELETE FROM ai_reports WHERE pk=NEW.pk;
      DELETE FROM ai_scores WHERE pk=NEW.pk;
      DELETE FROM ai_changes WHERE prior=NEW.pk OR latest=NEW.pk;`
  sql.exec(`
    CREATE TABLE IF NOT EXISTS ai_policy (
      scope_key TEXT PRIMARY KEY, revision INTEGER NOT NULL, roles TEXT NOT NULL,
      signature TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS ai_jobs (
      pk INTEGER REFERENCES memories(pk) ON DELETE CASCADE,
      kind TEXT, version INTEGER NOT NULL, revision INTEGER NOT NULL,
      run_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, issue TEXT,
      PRIMARY KEY(pk,kind)
    );
    CREATE INDEX IF NOT EXISTS ix_ai_scope_page ON memories(scope_key,pk);
    CREATE INDEX IF NOT EXISTS ix_ai_jobs_ready ON ai_jobs(run_at,kind);
    CREATE TABLE IF NOT EXISTS ai_reports (
      pk INTEGER PRIMARY KEY REFERENCES memories(pk) ON DELETE CASCADE,
      version INTEGER NOT NULL, report TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ai_usage (
      day TEXT, scope_key TEXT, role TEXT, calls INTEGER DEFAULT 0, failed INTEGER DEFAULT 0,
      input INTEGER DEFAULT 0, output INTEGER DEFAULT 0, ms INTEGER DEFAULT 0,
      PRIMARY KEY(day,scope_key,role)
    );
    CREATE TABLE IF NOT EXISTS ai_scores (
      pk INTEGER PRIMARY KEY REFERENCES memories(pk) ON DELETE CASCADE,
      version INTEGER NOT NULL, value INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ai_allowed (
      pk INTEGER PRIMARY KEY REFERENCES memories(pk) ON DELETE CASCADE,
      version INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ai_notes (
      pk INTEGER PRIMARY KEY REFERENCES memories(pk) ON DELETE CASCADE,
      source_a INTEGER REFERENCES memories(pk) ON DELETE SET NULL,
      source_b INTEGER REFERENCES memories(pk) ON DELETE SET NULL
    );
    CREATE TABLE IF NOT EXISTS ai_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      prior INTEGER NOT NULL REFERENCES memories(pk) ON DELETE CASCADE,
      latest INTEGER NOT NULL REFERENCES memories(pk) ON DELETE CASCADE,
      effective INTEGER NOT NULL, UNIQUE(prior), UNIQUE(latest)
    );
    CREATE TEMP VIEW recalled AS
      SELECT m.* FROM memories m WHERE m.deleted_at IS NULL AND m.archived_at IS NULL
        AND NOT EXISTS(SELECT 1 FROM ai_changes WHERE prior=m.pk AND effective<=khm_now())
        AND NOT EXISTS(SELECT 1 FROM ai_changes WHERE latest=m.pk AND effective>khm_now());
    -- Upgrade the initial preview's blanket invalidation without touching user records.
    DROP TRIGGER IF EXISTS ai_invalidate;
    CREATE TRIGGER IF NOT EXISTS ai_content_changed
    AFTER UPDATE OF title,description,body,deleted_at,archived_at ON memories
    BEGIN ${invalidate} END;
    CREATE TRIGGER IF NOT EXISTS ai_protection_changed AFTER UPDATE OF is_protected ON memories
    WHEN OLD.is_protected <> NEW.is_protected
    BEGIN ${invalidate} END;
    -- A manual score or expiry edit bumps the record version but does not change the
    -- authorized text. Carry forward only existing grants, never opt an old item in.
    CREATE TRIGGER IF NOT EXISTS ai_metadata_changed AFTER UPDATE OF manual_score ON memories
    WHEN OLD.version<>NEW.version AND OLD.is_protected=NEW.is_protected
    BEGIN
      UPDATE ai_allowed SET version=NEW.version WHERE pk=NEW.pk AND version=OLD.version;
      UPDATE ai_jobs SET version=NEW.version WHERE pk=NEW.pk AND version=OLD.version;
      UPDATE ai_reports SET version=NEW.version WHERE pk=NEW.pk AND version=OLD.version;
      DELETE FROM ai_scores WHERE pk=NEW.pk AND OLD.manual_score IS NOT NEW.manual_score;
      UPDATE ai_scores SET version=NEW.version WHERE pk=NEW.pk AND version=OLD.version;
      DELETE FROM ai_notes WHERE pk=NEW.pk;
    END;
  `)
}
