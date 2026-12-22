// org-importer.js
// Browser ES module. Imports the cascade JSON into a Turso DB via /api/db.
// Target schema: tblFederal, tblRegion, tblZone, tblWoreda, tblFacility,
//                tblDataElement, tblValue.

export function createOrgImporter({
  baseUrl = '/api/db',
  apiKey,
  batchSize = 100,   // rows per INSERT statement
} = {}) {
  if (!apiKey) throw new Error('apiKey is required');
  if (batchSize < 1) throw new Error('batchSize must be >= 1');

  // ── HTTP ─────────────────────────────────────────────────────────────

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
      const errMsg = parsed.error || `HTTP ${res.status}`;
      throw new Error(`${errMsg} (sql: ${String(body.sql).slice(0, 160)}…)`);
    }
    return parsed;
  }

  const exec = (sql, params = []) => post({ sql, params });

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

  // ── Schema ───────────────────────────────────────────────────────────
  // One statement per request (the /api/db endpoint enforces this).

  const SCHEMA_STATEMENTS = [
    // tblFederal
    `CREATE TABLE IF NOT EXISTS tblFederal (
       federal_id INTEGER PRIMARY KEY,
       oid        TEXT NOT NULL UNIQUE,
       name       TEXT NOT NULL,
       created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
     )`,

    // tblRegion
    `CREATE TABLE IF NOT EXISTS tblRegion (
       region_id  INTEGER PRIMARY KEY,
       oid        TEXT NOT NULL UNIQUE,
       name       TEXT NOT NULL,
       federal_id INTEGER NOT NULL REFERENCES tblFederal(federal_id) ON DELETE RESTRICT,
       created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
     )`,
    `CREATE INDEX IF NOT EXISTS idx_region_federal ON tblRegion(federal_id)`,

    // tblZone
    `CREATE TABLE IF NOT EXISTS tblZone (
       zone_id   INTEGER PRIMARY KEY,
       oid       TEXT NOT NULL UNIQUE,
       name      TEXT NOT NULL,
       region_id INTEGER NOT NULL REFERENCES tblRegion(region_id) ON DELETE RESTRICT,
       created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
     )`,
    `CREATE INDEX IF NOT EXISTS idx_zone_region ON tblZone(region_id)`,

    // tblWoreda
    `CREATE TABLE IF NOT EXISTS tblWoreda (
       woreda_id INTEGER PRIMARY KEY,
       oid       TEXT NOT NULL UNIQUE,
       name      TEXT NOT NULL,
       zone_id   INTEGER NOT NULL REFERENCES tblZone(zone_id) ON DELETE RESTRICT,
       created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
     )`,
    `CREATE INDEX IF NOT EXISTS idx_woreda_zone ON tblWoreda(zone_id)`,

    // tblFacility
    `CREATE TABLE IF NOT EXISTS tblFacility (
       facility_id        INTEGER PRIMARY KEY,
       oid                TEXT NOT NULL UNIQUE,
       name               TEXT NOT NULL,
       woreda_id          INTEGER NOT NULL REFERENCES tblWoreda(woreda_id) ON DELETE RESTRICT,
       facility_type      TEXT NOT NULL CHECK (facility_type IN
                            ('PHCU','HEALTH_CENTER','HEALTH_POST','HOSPITAL','CLINIC','OTHER')),
       parent_facility_id INTEGER REFERENCES tblFacility(facility_id) ON DELETE RESTRICT,
       created_at         TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
     )`,
    `CREATE INDEX IF NOT EXISTS idx_facility_woreda ON tblFacility(woreda_id)`,
    `CREATE INDEX IF NOT EXISTS idx_facility_parent ON tblFacility(parent_facility_id)`,
    `CREATE INDEX IF NOT EXISTS idx_facility_type   ON tblFacility(facility_type)`,

    // tblDataElement
    `CREATE TABLE IF NOT EXISTS tblDataElement (
       data_element_id INTEGER PRIMARY KEY,
       oid             TEXT NOT NULL UNIQUE,
       code            TEXT UNIQUE,
       name            TEXT NOT NULL,
       value_type      TEXT NOT NULL DEFAULT 'NUMBER' CHECK (value_type IN
                         ('INTEGER','INTEGER_POSITIVE','INTEGER_ZERO_OR_POSITIVE',
                          'NUMBER','PERCENTAGE','TEXT','BOOLEAN','DATE')),
       aggregation     TEXT NOT NULL DEFAULT 'SUM' CHECK (aggregation IN
                         ('SUM','AVERAGE','COUNT','MAX','MIN','NONE')),
       is_active       INTEGER NOT NULL DEFAULT 1
     )`,

    // tblValue — the fact table
    `CREATE TABLE IF NOT EXISTS tblValue (
       facility_id     INTEGER NOT NULL REFERENCES tblFacility(facility_id) ON DELETE CASCADE,
       data_element_id INTEGER NOT NULL REFERENCES tblDataElement(data_element_id) ON DELETE CASCADE,
       period_id       TEXT    NOT NULL,
       category_combo  TEXT    NOT NULL DEFAULT '',
       value           TEXT,
       comment         TEXT,
       is_deleted      INTEGER NOT NULL DEFAULT 0,
       updated_by      TEXT,
       updated_at      TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
       PRIMARY KEY (facility_id, data_element_id, period_id, category_combo)
     ) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS idx_value_period_element
       ON tblValue(period_id, data_element_id)`,
    `CREATE INDEX IF NOT EXISTS idx_value_element_period
       ON tblValue(data_element_id, period_id)`,
  ];

  async function initSchema() {
    for (const sql of SCHEMA_STATEMENTS) await exec(sql);
    return { statements: SCHEMA_STATEMENTS.length };
  }

  // ── Walk ─────────────────────────────────────────────────────────────
  // Yields one entry per JSON node, typed by which table it belongs to.
  // Context carries the ancestors needed for FK resolution.

  function inferFacilityType(name) {
    const lower = name.toLowerCase();
    if (lower.includes('hospital')) return 'HOSPITAL';
    if (lower.includes('health center') || lower.includes('health centre')) return 'HEALTH_CENTER';
    if (lower.includes('health post')) return 'HEALTH_POST';
    if (lower.includes('phcu')) return 'PHCU';
    if (lower.includes('clinic')) return 'CLINIC';
    return 'OTHER';
  }

  function* walk(node, ctx = {}) {
    if (!node || typeof node !== 'object') throw new Error('invalid node');
    if (!node.oid)          throw new Error('node missing oid');
    if (!node.name)         throw new Error(`node missing name: oid=${node.oid}`);
    if (node.level == null) throw new Error(`node missing level: oid=${node.oid}`);
    if (!node.org)          throw new Error(`node missing org: oid=${node.oid}`);

    const { level, org, oid, name } = node;

    if (level === 1) {
      yield { table: 'federal', oid, name };
      ctx = { ...ctx, federal_oid: oid };

    } else if (level === 2) {
      if (!ctx.federal_oid) throw new Error(`region without federal context: ${oid}`);
      yield { table: 'region', oid, name, federal_oid: ctx.federal_oid };
      ctx = { ...ctx, region_oid: oid };

    } else if (level === 3) {
      if (!ctx.region_oid) throw new Error(`zone without region context: ${oid}`);
      yield { table: 'zone', oid, name, region_oid: ctx.region_oid };
      ctx = { ...ctx, zone_oid: oid };

    } else if (level === 4) {
      if (!ctx.zone_oid) throw new Error(`woreda without zone context: ${oid}`);
      yield { table: 'woreda', oid, name, zone_oid: ctx.zone_oid };
      ctx = { ...ctx, woreda_oid: oid };

    } else if (level === 5 && org === 'phcu') {
      if (!ctx.woreda_oid) throw new Error(`phcu without woreda context: ${oid}`);
      yield {
        table: 'facility_l5',
        oid, name,
        woreda_oid: ctx.woreda_oid,
        facility_type: 'PHCU',
      };
      ctx = { ...ctx, phcu_oid: oid };

    } else if (level === 5 && org === 'facility') {
      if (!ctx.woreda_oid) throw new Error(`facility without woreda context: ${oid}`);
      yield {
        table: 'facility_l5',
        oid, name,
        woreda_oid: ctx.woreda_oid,
        facility_type: inferFacilityType(name),
      };

    } else if (level === 6 && org === 'facility') {
      if (!ctx.woreda_oid) throw new Error(`facility L6 without woreda context: ${oid}`);
      if (!ctx.phcu_oid)   throw new Error(`facility L6 without phcu context: ${oid}`);
      yield {
        table: 'facility_l6',
        oid, name,
        woreda_oid: ctx.woreda_oid,
        facility_type: inferFacilityType(name),
        parent_facility_oid: ctx.phcu_oid,
      };

    } else {
      throw new Error(`Unknown (level, org) combination: level=${level} org=${org} oid=${oid}`);
    }

    if (Array.isArray(node.children)) {
      for (const child of node.children) yield* walk(child, ctx);
    }
  }

  // ── Insert chunk ─────────────────────────────────────────────────────
  // Builds one INSERT statement per batch with subquery-resolved FKs.

  async function insertChunk(table, rows) {
    if (rows.length === 0) return;

    let sql, params;

    if (table === 'federal') {
      const ph = rows.map(() => '(?, ?)').join(', ');
      sql = `INSERT INTO tblFederal (oid, name) VALUES ${ph}
             ON CONFLICT (oid) DO UPDATE SET name = excluded.name`;
      params = rows.flatMap(r => [r.oid, r.name]);

    } else if (table === 'region') {
      const ph = rows.map(() => '(?, ?, (SELECT federal_id FROM tblFederal WHERE oid = ?))').join(', ');
      sql = `INSERT INTO tblRegion (oid, name, federal_id) VALUES ${ph}
             ON CONFLICT (oid) DO UPDATE SET
               name       = excluded.name,
               federal_id = excluded.federal_id`;
      params = rows.flatMap(r => [r.oid, r.name, r.federal_oid]);

    } else if (table === 'zone') {
      const ph = rows.map(() => '(?, ?, (SELECT region_id FROM tblRegion WHERE oid = ?))').join(', ');
      sql = `INSERT INTO tblZone (oid, name, region_id) VALUES ${ph}
             ON CONFLICT (oid) DO UPDATE SET
               name      = excluded.name,
               region_id = excluded.region_id`;
      params = rows.flatMap(r => [r.oid, r.name, r.region_oid]);

    } else if (table === 'woreda') {
      const ph = rows.map(() => '(?, ?, (SELECT zone_id FROM tblZone WHERE oid = ?))').join(', ');
      sql = `INSERT INTO tblWoreda (oid, name, zone_id) VALUES ${ph}
             ON CONFLICT (oid) DO UPDATE SET
               name    = excluded.name,
               zone_id = excluded.zone_id`;
      params = rows.flatMap(r => [r.oid, r.name, r.zone_oid]);

    } else if (table === 'facility_l5') {
      const ph = rows.map(
        () => '(?, ?, (SELECT woreda_id FROM tblWoreda WHERE oid = ?), ?, NULL)'
      ).join(', ');
      sql = `INSERT INTO tblFacility
               (oid, name, woreda_id, facility_type, parent_facility_id)
             VALUES ${ph}
             ON CONFLICT (oid) DO UPDATE SET
               name               = excluded.name,
               woreda_id          = excluded.woreda_id,
               facility_type      = excluded.facility_type,
               parent_facility_id = excluded.parent_facility_id`;
      params = rows.flatMap(r => [r.oid, r.name, r.woreda_oid, r.facility_type]);

    } else if (table === 'facility_l6') {
      const ph = rows.map(
        () => '(?, ?, (SELECT woreda_id FROM tblWoreda WHERE oid = ?), ?, ' +
              '(SELECT facility_id FROM tblFacility WHERE oid = ?))'
      ).join(', ');
      sql = `INSERT INTO tblFacility
               (oid, name, woreda_id, facility_type, parent_facility_id)
             VALUES ${ph}
             ON CONFLICT (oid) DO UPDATE SET
               name               = excluded.name,
               woreda_id          = excluded.woreda_id,
               facility_type      = excluded.facility_type,
               parent_facility_id = excluded.parent_facility_id`;
      params = rows.flatMap(r =>
        [r.oid, r.name, r.woreda_oid, r.facility_type, r.parent_facility_oid]
      );

    } else {
      throw new Error(`Unknown table: ${table}`);
    }

    return exec(sql, params);
  }

  // ── Import ───────────────────────────────────────────────────────────

  async function importJson(root, { onProgress } = {}) {
    // 1. Walk and bucket
    const buckets = {
      federal: [], region: [], zone: [], woreda: [],
      facility_l5: [], facility_l6: [],
    };
    for (const entry of walk(root)) {
      buckets[entry.table].push(entry);
    }

    const total = Object.values(buckets).reduce((s, b) => s + b.length, 0);
    if (total === 0) throw new Error('no nodes found in JSON');
    let done = 0;

    // 2. Insert in FK-safe order (parents before children)
    const order = ['federal', 'region', 'zone', 'woreda', 'facility_l5', 'facility_l6'];
    for (const table of order) {
      const rows = buckets[table];
      for (let i = 0; i < rows.length; i += batchSize) {
        const chunk = rows.slice(i, i + batchSize);
        await insertChunk(table, chunk);
        done += chunk.length;
        onProgress?.(done, total);
      }
    }

    return { inserted: total, total };
  }

  async function importFile(file, opts) {
    const text = await file.text();
    let parsed;
    try { parsed = JSON.parse(text); }
    catch (e) { throw new Error(`invalid JSON in ${file.name}: ${e.message}`); }
    return importJson(parsed, opts);
  }

  async function importAll(input, { reset = false, ...opts } = {}) {
    await initSchema();
    if (reset) await truncate();

    if (input instanceof Blob)  return importFile(input, opts);   // File extends Blob
    if (typeof input === 'string') return importJson(JSON.parse(input), opts);
    return importJson(input, opts);
  }

  // ── Truncate ─────────────────────────────────────────────────────────
  // Delete in FK-safe order: tblValue first (CASCADE would handle it, but
  // explicit is cheaper), then facility children before parents, then up
  // the chain.

  async function truncate() {
    const order = [
      'DELETE FROM tblValue',
      'DELETE FROM tblFacility WHERE parent_facility_id IS NOT NULL',
      'DELETE FROM tblFacility WHERE parent_facility_id IS NULL',
      'DELETE FROM tblWoreda',
      'DELETE FROM tblZone',
      'DELETE FROM tblRegion',
      'DELETE FROM tblFederal',
    ];
    for (const sql of order) await exec(sql);
    return { truncated: true };
  }

  // ── Counts ───────────────────────────────────────────────────────────

  async function count() {
    const sql = `
      SELECT 'federal'  AS tbl, COUNT(*) AS n FROM tblFederal
      UNION ALL SELECT 'region',   COUNT(*) FROM tblRegion
      UNION ALL SELECT 'zone',     COUNT(*) FROM tblZone
      UNION ALL SELECT 'woreda',   COUNT(*) FROM tblWoreda
      UNION ALL SELECT 'facility', COUNT(*) FROM tblFacility
      UNION ALL SELECT 'value',    COUNT(*) FROM tblValue
    `;
    const { rows } = await query(sql);
    return Object.fromEntries(rows.map(r => [r.tbl, Number(r.n)]));
  }

  // ── Health ───────────────────────────────────────────────────────────

  async function health() {
    const start = performance.now();
    try {
      const { rows } = await query(
        'SELECT COUNT(*) AS n FROM sqlite_master WHERE type = ? AND name = ?',
        ['table', 'tblFacility']
      );
      const schemaReady = Number(rows[0].n) > 0;
      return {
        ok: true,
        schemaReady,
        latencyMs: Math.round(performance.now() - start),
      };
    } catch (e) {
      return {
        ok: false,
        error: e.message,
        latencyMs: Math.round(performance.now() - start),
      };
    }
  }

  // ── Public API ───────────────────────────────────────────────────────

  return {
    health, exec, query,
    initSchema, truncate,
    importJson, importFile, importAll,
    count,
  };
}

/** Bind a <input type="file"> to the importer. */
export function bindFileInput(inputEl, importer, callbacks = {}) {
  const handler = async () => {
    const file = inputEl.files?.[0];
    if (!file) return;
    try {
      callbacks.onStart?.(file);
      const result = await importer.importAll(file, {
        onProgress: callbacks.onProgress,
        reset: callbacks.reset ?? false,
      });
      callbacks.onSuccess?.({ ...result, file });
    } catch (err) {
      callbacks.onError?.(err, file);
    } finally {
      inputEl.value = '';
    }
  };
  inputEl.addEventListener('change', handler);
  return () => inputEl.removeEventListener('change', handler);
}
