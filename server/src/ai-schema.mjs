// Additive tables keep existing v2 files and the offline snapshot tooling compatible.
export function installAI(sql) {
  const columns = sql.prepare('PRAGMA table_info(ai_auto)').all()
  if (columns.length && !columns.some((c) => c.name === 'paused_for'))
    sql.exec('ALTER TABLE ai_auto ADD COLUMN paused_for TEXT')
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
    CREATE TABLE IF NOT EXISTS ai_meta (
      key TEXT PRIMARY KEY, value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ai_jobs (
      pk INTEGER REFERENCES memories(pk) ON DELETE CASCADE,
      kind TEXT, version INTEGER NOT NULL, revision INTEGER NOT NULL,
      run_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, issue TEXT,
      PRIMARY KEY(pk,kind)
    );
    CREATE INDEX IF NOT EXISTS ix_ai_scope_page ON memories(scope_key,pk);
    CREATE INDEX IF NOT EXISTS ix_ai_jobs_ready ON ai_jobs(run_at,kind);
    -- A validated generation awaiting its second model. Tie its lifetime to
    -- the queue entry, retaining only the draft facts, not a copy of both inputs.
    CREATE TABLE IF NOT EXISTS ai_verifications (
      pk INTEGER PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'chat' CHECK(kind='chat'),
      peer INTEGER NOT NULL REFERENCES memories(pk) ON DELETE CASCADE,
      version INTEGER NOT NULL, peer_version INTEGER NOT NULL,
      revision INTEGER NOT NULL, facts TEXT NOT NULL,
      FOREIGN KEY(pk,kind) REFERENCES ai_jobs(pk,kind) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS ix_verify_peer ON ai_verifications(peer);
    CREATE TRIGGER IF NOT EXISTS ai_verify_source AFTER UPDATE OF version,is_protected,
      archived_at,deleted_at,title,description,body ON memories
    BEGIN
      DELETE FROM ai_verifications WHERE pk=NEW.pk OR peer=NEW.pk;
    END;
    DROP TRIGGER IF EXISTS ai_verify_policy;
    CREATE TRIGGER ai_verify_policy AFTER UPDATE OF revision ON ai_policy
    BEGIN
      DELETE FROM ai_verifications WHERE NEW.scope_key='*' OR pk IN (SELECT pk FROM memories WHERE scope_key=NEW.scope_key);
    END;
    CREATE TRIGGER IF NOT EXISTS ai_verify_job AFTER UPDATE OF revision ON ai_jobs
    BEGIN
      DELETE FROM ai_verifications WHERE pk=NEW.pk AND revision<>NEW.revision;
    END;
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
    -- Derived context only. Never place generated text in memories, FTS or the embedding queue.
    CREATE TABLE IF NOT EXISTS ai_auto (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pk INTEGER NOT NULL REFERENCES memories(pk) ON DELETE CASCADE,
      peer INTEGER NOT NULL REFERENCES memories(pk) ON DELETE CASCADE,
      kind TEXT NOT NULL, detail TEXT NOT NULL, at INTEGER NOT NULL,
      disabled INTEGER NOT NULL DEFAULT 0, paused_for TEXT, UNIQUE(pk,peer,kind)
    );
    CREATE INDEX IF NOT EXISTS ix_auto_peer ON ai_auto(peer,kind);
    CREATE INDEX IF NOT EXISTS ix_auto_primary ON ai_auto(pk,kind);
    -- Withdraw projections generated before the condition and replacement checks.
    -- Never delete an explicit undo or enqueue new external calls on upgrade.
    DELETE FROM ai_auto WHERE disabled=0 AND kind IN ('summary','supersedes')
      AND json_extract(detail,'$.guarded') IS NULL;
    DROP TRIGGER IF EXISTS ai_auto_invalidate;
    CREATE TRIGGER ai_auto_invalidate
    AFTER UPDATE OF title,description,body,deleted_at,archived_at,is_protected ON memories
    WHEN OLD.title<>NEW.title OR OLD.description<>NEW.description OR OLD.body<>NEW.body
      OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.archived_at IS NOT NEW.archived_at
      OR OLD.is_protected<>NEW.is_protected
    BEGIN
      -- A paired result consumed both jobs. Revisit only the surviving source
      -- under its existing grant. The worker checks the role and version again.
      INSERT OR IGNORE INTO ai_jobs(pk,kind,version,revision,run_at)
        SELECT m.pk,'chat',m.version,p.revision,0 FROM ai_auto x
        JOIN memories m ON m.pk=CASE WHEN x.pk=NEW.pk THEN x.peer ELSE x.pk END
        JOIN ai_allowed g ON g.pk=m.pk AND g.version=m.version
        JOIN ai_policy p ON p.scope_key='*'
        WHERE x.kind='summary' AND x.disabled=0 AND x.paused_for IS NULL
          AND x.pk<>x.peer AND (x.pk=NEW.pk OR x.peer=NEW.pk)
          AND EXISTS(SELECT 1 FROM json_each(g.extras) WHERE value='chat')
          AND m.scope_key=NEW.scope_key AND m.is_protected=0
          AND m.deleted_at IS NULL AND m.archived_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM ai_auto s WHERE s.pk=m.pk AND s.peer=m.pk AND s.kind='summary');
      DELETE FROM ai_auto WHERE pk=NEW.pk OR peer=NEW.pk;
    END;
    DROP TRIGGER IF EXISTS ai_auto_manual;
    CREATE TRIGGER ai_auto_manual
    AFTER UPDATE OF manual_score,expires_at ON memories
    WHEN OLD.manual_score IS NOT NEW.manual_score OR OLD.expires_at IS NOT NEW.expires_at
    BEGIN
      DELETE FROM ai_auto WHERE disabled=0 AND (pk=NEW.pk OR peer=NEW.pk) AND
        (pk<>peer OR (kind='score' AND OLD.manual_score IS NOT NEW.manual_score));
    END;
    CREATE TRIGGER IF NOT EXISTS ai_auto_ignore AFTER INSERT ON dismissed_pairs
    BEGIN
      DELETE FROM ai_auto WHERE (pk=NEW.a AND peer=NEW.b) OR (pk=NEW.b AND peer=NEW.a);
    END;
    CREATE TABLE IF NOT EXISTS ai_allowed (
      pk INTEGER PRIMARY KEY REFERENCES memories(pk) ON DELETE CASCADE,
      version INTEGER NOT NULL, extras TEXT NOT NULL DEFAULT '[]'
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
    DROP TRIGGER IF EXISTS ai_auto_schedule;
    CREATE TRIGGER ai_auto_schedule AFTER INSERT ON ai_changes
    BEGIN
      DELETE FROM ai_auto WHERE disabled=0 AND pk<>peer AND (pk IN (NEW.prior,NEW.latest) OR peer IN (NEW.prior,NEW.latest));
    END;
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
  // disabled=1 is a permanent undo. A paused result instead remembers which
  // model configuration produced it. The normal source/peer invalidations still apply.
  sql.exec(`
    CREATE TEMP VIEW active_auto AS SELECT * FROM ai_auto WHERE disabled=0 AND paused_for IS NULL;
    CREATE TRIGGER IF NOT EXISTS ai_auto_paused_version AFTER UPDATE OF version ON memories
    WHEN OLD.version<>NEW.version
    BEGIN
      DELETE FROM ai_auto WHERE paused_for IS NOT NULL AND (pk=NEW.pk OR peer=NEW.pk);
    END;
  `)
  // Older previews cached a blended score. Recover the original model rating
  // where possible and otherwise let the ordinary time-based rules take over.
  sql.exec(`
    UPDATE ai_auto AS a SET detail=json_set(detail,'$.rating',
      (SELECT json_extract(r.report,'$.importance.score') FROM ai_reports r WHERE r.pk=a.pk))
      WHERE kind='score' AND disabled=0 AND json_extract(detail,'$.rating') IS NULL;
    DELETE FROM ai_auto WHERE kind='score' AND disabled=0 AND json_extract(detail,'$.rating') IS NULL;
  `)
  // Grants issued before independent switches only cover the roles authorized at the time.
  if (
    !sql
      .prepare('PRAGMA table_info(ai_allowed)')
      .all()
      .some((c) => c.name === 'extras')
  ) {
    sql.exec(`ALTER TABLE ai_allowed ADD COLUMN extras TEXT NOT NULL DEFAULT '[]';
      UPDATE ai_allowed SET extras=COALESCE(
        (SELECT p.roles FROM memories m JOIN ai_policy p ON p.scope_key=m.scope_key WHERE m.pk=ai_allowed.pk),
        (SELECT p.roles FROM ai_policy p WHERE p.scope_key='*'),
        '[]')`)
  }
  // Consolidate legacy per-scope AI policies and daily quotas into one site-wide row ('*').
  // Require explicit site-wide consent before resuming any outbound model calls.
  const legacyPolicies = sql.prepare("SELECT * FROM ai_policy WHERE scope_key<>'*'").all()
  if (legacyPolicies.length) {
    const hasSite = sql.prepare("SELECT 1 FROM ai_policy WHERE scope_key='*'").get()
    if (!hasSite) {
      const order = ['embedding', 'rerank', 'decision', 'chat']
      const maxRev = Math.max(1, ...legacyPolicies.map((r) => Number(r.revision) || 1))
      const activeRows = legacyPolicies
        .map((r) => ({ ...r, parsed: JSON.parse(r.roles) }))
        .filter((r) => Array.isArray(r.parsed) && r.parsed.length > 0)
      if (activeRows.length) {
        const union = order.filter((role) => activeRows.some((r) => r.parsed.includes(role)))
        const paused = Number(activeRows.some((r) => r.paused))
        sql
          .prepare(
            `INSERT INTO ai_policy(scope_key,revision,roles,signature,paused)
          VALUES('*',?,?,'changed',?)`,
          )
          .run(maxRev, JSON.stringify(union), paused)
        // Per-scope verification drafts are incompatible with unconfirmed site-wide consent.
        sql.prepare('DELETE FROM ai_verifications').run()
        sql.prepare('UPDATE ai_jobs SET revision=?').run(maxRev)
      } else {
        sql.prepare('DELETE FROM ai_verifications').run()
      }
    }
    sql.prepare("DELETE FROM ai_policy WHERE scope_key<>'*'").run()
  }
  if (sql.prepare("SELECT 1 FROM ai_usage WHERE scope_key<>'*' LIMIT 1").get()) {
    sql.exec(`
      INSERT INTO ai_usage(day,scope_key,role,calls,failed,input,output,ms)
        SELECT day,'*',role,SUM(calls),SUM(failed),SUM(input),SUM(output),SUM(ms)
        FROM ai_usage WHERE scope_key<>'*' GROUP BY day,role
      ON CONFLICT(day,scope_key,role) DO UPDATE SET
        calls=calls+excluded.calls,
        failed=failed+excluded.failed,
        input=input+excluded.input,
        output=output+excluded.output,
        ms=ms+excluded.ms;
      DELETE FROM ai_usage WHERE scope_key<>'*';
    `)
  }
}
