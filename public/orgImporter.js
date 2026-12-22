// org-importer.js
// Browser ES module. Imports the cascade JSON into a Turso DB via /api/db.

export function createOrgImporter({
  baseUrl = '/api/db',
  apiKey,
  batchSize = 50,          // rows per INSERT (single statement)
} = {}) {
  if (!apiKey) throw new Error('apiKey is required');
  if (batchSize < 1) throw new Error('batchSize must be >= 1');

  // ── HTTP layer ────────────────────────────────────────────────────

  async function post(body) {
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': apiKey,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed;
    try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text }; }
    if (!res.ok) {
      throw new Error(
        (parsed.error || `HTTP ${res.status}`) +
        ` (sql: ${String(body.sql).slice(0, 120)}…)`
      );
    }
    return parsed;
  }

  const exec  = (sql, params = []) => post({ sql, params });

  async function query(sql, params = []) {
    const u = new URL(baseUrl, location.origin);
    u.searchParams.set('sql', sql);
    if (params.length) u.searchParams.set('params', JSON.stringify(params));
    const res = await fetch(u, { headers: { 'X-API-Key': apiKey } });
    const text = await res.text();
    let parsed;
    try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text }; }
    if (!res.ok) throw new Error(parsed.error || `HTTP ${res.status}`);
    return parsed;
  }

  async function health() {
    const u = new URL(baseUrl, location.origin);
    u.searchParams.set('health', '');
    const res = await fetch(u, { headers: { 'X-API-Key': apiKey } });
    return res.json();
  }

  // ── Schema (each statement is its own request) ────────────────────

  const SCHEMA_STATEMENTS = [
    `CREATE TABLE IF NOT EXISTS org_units (
       oid         TEXT PRIMARY KEY,
       source_id   INTEGER NOT NULL,
       name        TEXT NOT NULL,
       level       INTEGER NOT NULL CHECK (level BETWEEN 1 AND 6),
       org_type    TEXT NOT NULL CHECK (org_type IN
                     ('federal','region','zone','woreda','phcu','facility')),
       parent_oid  TEXT REFERENCES org_units(oid) ON DELETE CASCADE,
       raw_json    TEXT,
       created_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
     )`,
    `CREATE INDEX IF NOT EXISTS idx_org_units_parent
       ON org_units(parent_oid)`,
    `CREATE INDEX IF NOT EXISTS idx_org_units_type_level
       ON org_units(org_type, level)`,
    `CREATE INDEX IF NOT EXISTS idx_org_units_name
       ON org_units(name)`,
    `CREATE TABLE IF NOT EXISTS org_closure (
       ancestor_oid   TEXT NOT NULL REFERENCES org_units(oid) ON DELETE CASCADE,
       descendant_oid TEXT NOT NULL REFERENCES org_units(oid) ON DELETE CASCADE,
       depth          INTEGER NOT NULL CHECK (depth >= 0),
       PRIMARY KEY (ancestor_oid, descendant_oid)
     )`,
    `CREATE INDEX IF NOT EXISTS idx_org_closure_descendant
       ON org_closure(descendant_oid)`,
  ];

  async function initSchema() {
    for (const sql of SCHEMA_STATEMENTS) await exec(sql);
    return { statements: SCHEMA_STATEMENTS.length };
  }

  async function truncate() {
    await exec('DELETE FROM org_closure');
    await exec('DELETE FROM org_units');   // cascades if needed
    return { truncated: true };
  }

  // ── Import ────────────────────────────────────────────────────────

  function* walk(node, parentOid = null) {
    if (!node || typeof node !== 'object') throw new Error('invalid node');
    if (!node.oid)          throw new Error('node missing oid');
    if (node.id == null)    throw new Error(`node missing id: oid=${node.oid}`);
    if (!node.name)         throw new Error(`node missing name: oid=${node.oid}`);
    if (!node.org)          throw new Error(`node missing org: oid=${node.oid}`);
    if (node.level == null) throw new Error(`node missing level: oid=${node.oid}`);

    // Store raw_json WITHOUT children to keep row size small.
    const { children, ...self } = node;
    yield {
      oid:        node.oid,
      source_id:  node.id,
      name:       node.name,
      level:      node.level,
      org_type:   node.org,
      parent_oid: parentOid,
      raw_json:   JSON.stringify(self),
    };

    if (Array.isArray(children)) {
      for (const child of children) yield* walk(child, node.oid);
    }
  }

  async function insertBatch(batch) {
    const ph = batch.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ');
    const sql = `
      INSERT INTO org_units
        (oid, source_id, name, level, org_type, parent_oid, raw_json)
      VALUES ${ph}
      ON CONFLICT(oid) DO UPDATE SET
        source_id  = excluded.source_id,
        name       = excluded.name,
        level      = excluded.level,
        org_type   = excluded.org_type,
        parent_oid = excluded.parent_oid,
        raw_json   = excluded.raw_json
    `;
    const params = batch.flatMap(n => [
      n.oid, n.source_id, n.name, n.level, n.org_type, n.parent_oid, n.raw_json,
    ]);
    return exec(sql, params);
  }

  async function importJson(root, { onProgress } = {}) {
    const nodes = [...walk(root)];       // pre-order → FK-safe
    if (!nodes.length) throw new Error('no nodes found');

    let inserted = 0;
    let batch = [];
    for (const n of nodes) {
      batch.push(n);
      if (batch.length >= batchSize) {
        await insertBatch(batch);
        inserted += batch.length;
        onProgress?.(inserted, nodes.length);
        batch = [];
      }
    }
    if (batch.length) {
      await insertBatch(batch);
      inserted += batch.length;
      onProgress?.(inserted, nodes.length);
    }
    return { inserted, total: nodes.length };
  }

  async function importFile(file, opts) {
    const text = await file.text();
    let parsed;
    try { parsed = JSON.parse(text); }
    catch (e) { throw new Error(`invalid JSON in ${file.name}: ${e.message}`); }
    return importJson(parsed, opts);
  }

  // ── Closure ───────────────────────────────────────────────────────

  const CLOSURE_SQL = `
    WITH RECURSIVE hierarchy(ancestor_oid, descendant_oid, depth) AS (
      SELECT oid, oid, 0 FROM org_units
      UNION ALL
      SELECT h.ancestor_oid, child.oid, h.depth + 1
      FROM hierarchy h
      JOIN org_units child ON child.parent_oid = h.descendant_oid
    )
    INSERT OR IGNORE INTO org_closure(ancestor_oid, descendant_oid, depth)
    SELECT ancestor_oid, descendant_oid, depth FROM hierarchy
  `;

  async function buildClosure() {
    await exec(CLOSURE_SQL);
    const { rows } = await query('SELECT COUNT(*) AS n FROM org_closure');
    return { closureRows: Number(rows[0].n) };
  }

  // ── Convenience ───────────────────────────────────────────────────

  async function importAll(input, opts = {}) {
    await initSchema();
    let result;
    if (typeof input === 'string') {
      result = await importJson(JSON.parse(input), opts);
    } else if (input instanceof Blob) {       // File extends Blob
      result = await importFile(input, opts);
    } else {
      result = await importJson(input, opts);
    }
    const closure = await buildClosure();
    return { ...result, ...closure };
  }

  async function count() {
    const [u] = (await query('SELECT COUNT(*) AS n FROM org_units')).rows;
    const [c] = (await query('SELECT COUNT(*) AS n FROM org_closure')).rows;
    return { orgUnits: Number(u.n), closureRows: Number(c.n) };
  }

  return {
    health, exec, query,
    initSchema, truncate,
    importJson, importFile, importAll,
    buildClosure, count,
  };
}

/** Wire a <input type="file"> to an importer. */
export function bindFileInput(inputEl, importer, callbacks = {}) {
  const handler = async () => {
    const file = inputEl.files?.[0];
    if (!file) return;
    try {
      callbacks.onStart?.(file);
      const result = await importer.importAll(file, {
        onProgress: callbacks.onProgress,
      });
      callbacks.onSuccess?.({ ...result, file });
    } catch (err) {
      callbacks.onError?.(err, file);
    } finally {
      inputEl.value = '';          // allow re-uploading same file
    }
  };
  inputEl.addEventListener('change', handler);
  return () => inputEl.removeEventListener('change', handler);
}
