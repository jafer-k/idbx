// api/facilities.js
import { createClient } from '@libsql/client';

const db = createClient({
  url:       process.env.TURSO_DATABASE_URL,
  authToken: process.env.TURSO_AUTH_TOKEN,
});

const TABLE = 'facility_reports';

// Facility-level fields → updating these fans out to all periods of an oid.
const FACILITY_FIELDS = ['facility', 'zone', 'woreda', 'type', 'ownership'];
// Period-level fields → updating these touches exactly one (oid, period) row.
const PERIOD_FIELDS   = ['tested', 'positive'];
// Columns allowed in search filters.
const SEARCH_FIELDS   = ['facility', 'oid', 'zone', 'woreda', 'type', 'ownership'];

const QUERY_TIMEOUT = 15000;
const SEARCH_LIMIT_MAX = 500;

// ── Utilities ──────────────────────────────────────────────────────────

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('db timeout after ' + ms + 'ms')), ms)
    ),
  ]);
}

function escapeLike(s) {
  return String(s).replace(/[\\%_]/g, '\\$&');
}

class HttpError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

async function runInTransaction(fn) {
  const tx = await db.transaction('write');
  try {
    const result = await fn(tx);
    await tx.commit();
    return result;
  } catch (e) {
    try { await tx.rollback(); } catch {}
    throw e;
  } finally {
    try { await tx.close(); } catch {}
  }
}

// ── Parsers / validators ───────────────────────────────────────────────

function parseMode(raw) {
  const m = String(raw || 'search').toLowerCase();
  const allowed = [
    'search', 'get', 'update-facility', 'update-period',
    'correct', 'create-period', 'delete-period',
  ];
  if (!allowed.includes(m))
    throw new HttpError(
      `unknown mode "${m}". Allowed: ${allowed.join(', ')}`
    );
  return m;
}

function parseOid(raw) {
  if (typeof raw !== 'string' || !raw.trim())
    throw new HttpError('oid is required (non-empty string)');
  return raw.trim();
}

function parsePeriod(raw) {
  if (typeof raw !== 'string' || !raw.trim())
    throw new HttpError('period is required (non-empty string)');
  return raw.trim();
}

function parseIntNonNeg(name, raw) {
  if (raw == null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n))
    throw new HttpError(`${name} must be a non-negative integer`);
  return n;
}

function parseNonEmpty(name, raw) {
  if (typeof raw !== 'string' || !raw.trim())
    throw new HttpError(`${name} must be a non-empty string`);
  return raw.trim();
}

function parseFacilityUpdates(body) {
  const updates = {};
  for (const f of FACILITY_FIELDS) {
    if (body[f] != null && body[f] !== '') {
      updates[f] = parseNonEmpty(f, body[f]);
    }
  }
  return updates;
}

function parseLimitOffset(limitRaw, offsetRaw) {
  const limit  = limitRaw  == null || limitRaw  === '' ? 50             : Number(limitRaw);
  const offset = offsetRaw == null || offsetRaw === '' ? 0              : Number(offsetRaw);
  if (!Number.isFinite(limit)  || limit  < 0 || limit  > SEARCH_LIMIT_MAX)
    throw new HttpError(`limit must be 0..${SEARCH_LIMIT_MAX}`);
  if (!Number.isFinite(offset) || offset < 0)
    throw new HttpError('offset must be >= 0');
  return { limit, offset };
}

// ── Mode: search ───────────────────────────────────────────────────────

async function handleSearch({ q, filters, limit, offset }) {
  const where = [];
  const args  = [];

  if (q && String(q).trim()) {
    const needle = `%${escapeLike(String(q).trim())}%`;
    where.push(
      `(facility LIKE ? ESCAPE '\\' OR ` +
      ` oid      LIKE ? ESCAPE '\\' OR ` +
      ` zone     LIKE ? ESCAPE '\\' OR ` +
      ` woreda   LIKE ? ESCAPE '\\')`
    );
    args.push(needle, needle, needle, needle);
  }

  for (const [k, v] of Object.entries(filters ?? {})) {
    if (v == null || v === '') continue;
    if (!SEARCH_FIELDS.includes(k))
      throw new HttpError(
        `filter "${k}" not allowed. Allowed: ${SEARCH_FIELDS.join(', ')}`
      );
    where.push(`"${k}" = ?`);
    args.push(v);
  }

  const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const sql = `
    SELECT
      oid,
      MAX(facility)  AS facility,
      MAX(zone)      AS zone,
      MAX(woreda)    AS woreda,
      MAX(type)      AS type,
      MAX(ownership) AS ownership,
      COUNT(*)       AS period_count,
      MAX(period)    AS latest_period,
      MIN(period)    AS earliest_period,
      SUM(tested)    AS total_tested,
      SUM(positive)  AS total_positive
    FROM "${TABLE}"
    ${whereSql}
    GROUP BY oid
    ORDER BY MAX(facility) ASC, oid ASC
    LIMIT ? OFFSET ?
  `;
  args.push(limit, offset);

  const res = await withTimeout(db.execute({ sql, args }), QUERY_TIMEOUT);
  const facilities = (res.rows ?? []).map((r) => ({
    oid:             r.oid,
    facility:        r.facility,
    zone:            r.zone,
    woreda:          r.woreda,
    type:            r.type,
    ownership:       r.ownership,
    periodCount:     Number(r.period_count ?? 0),
    latestPeriod:    r.latest_period    ?? null,
    earliestPeriod:  r.earliest_period  ?? null,
    totalTested:     Number(r.total_tested   ?? 0),
    totalPositive:   Number(r.total_positive ?? 0),
  }));

  return {
    mode: 'search',
    facilities,
    meta: { q: q ?? null, filters: filters ?? {}, limit, offset,
            resultCount: facilities.length },
  };
}

// ── Mode: get ──────────────────────────────────────────────────────────

async function handleGet({ oid }) {
  const res = await withTimeout(db.execute({
    sql:
      `SELECT oid, period, zone, woreda, facility, type, ownership, tested, positive ` +
      `FROM "${TABLE}" WHERE oid = ? ORDER BY period ASC`,
    args: [oid],
  }), QUERY_TIMEOUT);

  const rows = res.rows ?? [];
  if (rows.length === 0)
    throw new HttpError(`facility oid "${oid}" not found`, 404);

  const first = rows[0];
  return {
    mode: 'get',
    facility: {
      oid:       first.oid,
      facility:  first.facility,
      zone:      first.zone,
      woreda:    first.woreda,
      type:      first.type,
      ownership: first.ownership,
    },
    periods: rows.map((r) => ({
      period:   r.period,
      tested:   Number(r.tested   ?? 0),
      positive: Number(r.positive ?? 0),
    })),
    meta: { periodCount: rows.length },
  };
}

// ── Mode: update-facility ──────────────────────────────────────────────

async function handleUpdateFacility({ oid, updates }) {
  const fields = Object.keys(updates);
  if (fields.length === 0)
    throw new HttpError(
      `at least one facility field is required. Allowed: ${FACILITY_FIELDS.join(', ')}`
    );

  const setSql = fields.map((f) => `"${f}" = ?`).join(', ');
  const args   = [...fields.map((f) => updates[f]), oid];

  const res = await withTimeout(db.execute({
    sql: `UPDATE "${TABLE}" SET ${setSql} WHERE oid = ?`,
    args,
  }), QUERY_TIMEOUT);

  const rowsAffected = res.rowsAffected ?? 0;
  if (rowsAffected === 0)
    throw new HttpError(
      `facility oid "${oid}" not found — use create-period to create a new facility`,
      404
    );

  return {
    mode: 'update-facility',
    oid,
    updates,
    rowsAffected,
    meta: { periodsUpdated: rowsAffected },
  };
}

// ── Mode: update-period (upsert) ───────────────────────────────────────

async function handleUpdatePeriod({ oid, period, tested, positive }) {
  if (tested === undefined && positive === undefined)
    throw new HttpError('at least one of tested or positive is required');

  return runInTransaction(async (tx) => {
    const sets = [];
    const args = [];
    if (tested   !== undefined) { sets.push('tested = ?');   args.push(tested); }
    if (positive !== undefined) { sets.push('positive = ?'); args.push(positive); }

    // 1. Try update
    const upd = await tx.execute({
      sql: `UPDATE "${TABLE}" SET ${sets.join(', ')} WHERE oid = ? AND period = ?`,
      args: [...args, oid, period],
    });
    if ((upd.rowsAffected ?? 0) > 0) {
      return {
        mode: 'update-period', oid, period, action: 'updated',
        tested:   tested   ?? null,
        positive: positive ?? null,
        meta: { rowsAffected: upd.rowsAffected },
      };
    }

    // 2. Row missing → look up metadata from another period of the same facility
    const meta = await tx.execute({
      sql: `SELECT zone, woreda, facility, type, ownership ` +
           `FROM "${TABLE}" WHERE oid = ? LIMIT 1`,
      args: [oid],
    });
    if (!meta.rows?.[0])
      throw new HttpError(
        `facility oid "${oid}" not found — use create-period with full metadata`,
        404
      );

    const m = meta.rows[0];
    await tx.execute({
      sql:
        `INSERT INTO "${TABLE}" ` +
        `(oid, period, zone, woreda, facility, type, ownership, tested, positive) ` +
        `VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        oid, period,
        m.zone, m.woreda, m.facility, m.type, m.ownership,
        tested ?? 0, positive ?? 0,
      ],
    });

    return {
      mode: 'update-period', oid, period, action: 'inserted',
      tested:   tested   ?? 0,
      positive: positive ?? 0,
      meta: { rowsAffected: 1,
              note: 'inserted using metadata from an existing period' },
    };
  });
}

// ── Mode: correct (atomic facility + period) ───────────────────────────

async function handleCorrect({ oid, updates, period, tested, positive }) {
  const hasFacilityUpdate = Object.keys(updates).length > 0;
  const hasPeriodData     = period !== undefined &&
                            (tested !== undefined || positive !== undefined);

  if (!hasFacilityUpdate && !hasPeriodData)
    throw new HttpError(
      'nothing to update — provide facility-level fields and/or a period with tested/positive'
    );

  return runInTransaction(async (tx) => {
    let facilityRowsAffected = 0;
    if (hasFacilityUpdate) {
      const fields = Object.keys(updates);
      const setSql = fields.map((f) => `"${f}" = ?`).join(', ');
      const res = await tx.execute({
        sql: `UPDATE "${TABLE}" SET ${setSql} WHERE oid = ?`,
        args: [...fields.map((f) => updates[f]), oid],
      });
      facilityRowsAffected = res.rowsAffected ?? 0;
      if (facilityRowsAffected === 0)
        throw new HttpError(
          `facility oid "${oid}" not found — use create-period first`,
          404
        );
    }

    let periodResult = null;
    if (hasPeriodData) {
      const sets = [];
      const args = [];
      if (tested   !== undefined) { sets.push('tested = ?');   args.push(tested); }
      if (positive !== undefined) { sets.push('positive = ?'); args.push(positive); }

      const upd = await tx.execute({
        sql: `UPDATE "${TABLE}" SET ${sets.join(', ')} WHERE oid = ? AND period = ?`,
        args: [...args, oid, period],
      });

      if ((upd.rowsAffected ?? 0) > 0) {
        periodResult = { action: 'updated', rowsAffected: upd.rowsAffected };
      } else {
        // Insert path — metadata read AFTER facility update, so it sees new values
        const meta = await tx.execute({
          sql: `SELECT zone, woreda, facility, type, ownership ` +
               `FROM "${TABLE}" WHERE oid = ? LIMIT 1`,
          args: [oid],
        });
        if (!meta.rows?.[0])
          throw new HttpError(
            `facility oid "${oid}" not found — use create-period first`,
            404
          );
        const m = meta.rows[0];
        await tx.execute({
          sql:
            `INSERT INTO "${TABLE}" ` +
            `(oid, period, zone, woreda, facility, type, ownership, tested, positive) ` +
            `VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            oid, period,
            m.zone, m.woreda, m.facility, m.type, m.ownership,
            tested ?? 0, positive ?? 0,
          ],
        });
        periodResult = { action: 'inserted', rowsAffected: 1 };
      }
    }

    return {
      mode: 'correct',
      oid,
      facilityUpdates:       hasFacilityUpdate ? updates : null,
      facilityRowsAffected,
      period:                period ?? null,
      periodResult,
    };
  });
}

// ── Mode: create-period ────────────────────────────────────────────────

async function handleCreatePeriod(body) {
  const oid       = parseOid(body.oid);
  const period    = parsePeriod(body.period);
  const zone      = parseNonEmpty('zone',      body.zone);
  const woreda    = parseNonEmpty('woreda',    body.woreda);
  const facility  = parseNonEmpty('facility',  body.facility);
  const type      = parseNonEmpty('type',      body.type);
  const ownership = parseNonEmpty('ownership', body.ownership);
  const tested    = parseIntNonNeg('tested',   body.tested)   ?? 0;
  const positive  = parseIntNonNeg('positive', body.positive) ?? 0;

  try {
    const res = await withTimeout(db.execute({
      sql:
        `INSERT INTO "${TABLE}" ` +
        `(oid, period, zone, woreda, facility, type, ownership, tested, positive) ` +
        `VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [oid, period, zone, woreda, facility, type, ownership, tested, positive],
    }), QUERY_TIMEOUT);
    return {
      mode: 'create-period',
      oid, period,
      tested, positive,
      meta: { rowsAffected: res.rowsAffected ?? 1 },
    };
  } catch (e) {
    if (/UNIQUE|PRIMARY KEY/i.test(e.message || ''))
      throw new HttpError(
        `row for (oid="${oid}", period="${period}") already exists — ` +
        `use update-period to modify it`,
        409
      );
    throw e;
  }
}

// ── Mode: delete-period ────────────────────────────────────────────────

async function handleDeletePeriod({ oid, period }) {
  const res = await withTimeout(db.execute({
    sql: `DELETE FROM "${TABLE}" WHERE oid = ? AND period = ?`,
    args: [oid, period],
  }), QUERY_TIMEOUT);
  if ((res.rowsAffected ?? 0) === 0)
    throw new HttpError(
      `no row found for oid "${oid}" and period "${period}"`,
      404
    );
  return {
    mode: 'delete-period',
    oid, period,
    meta: { rowsAffected: res.rowsAffected },
  };
}

// ── Request parsing ────────────────────────────────────────────────────

const RESERVED_QS = new Set([
  'mode', 'oid', 'period', 'q', 'limit', 'offset', 'health',
  ...FACILITY_FIELDS, ...PERIOD_FIELDS,
]);

function parseParams(query, body, method) {
  const src = method === 'GET' ? (query ?? {}) : (body ?? {});
  const mode = parseMode(src.mode);

  switch (mode) {
    case 'search': {
      const filters = {};
      for (const [k, v] of Object.entries(src)) {
        if (RESERVED_QS.has(k)) continue;
        if (v == null || v === '') continue;
        filters[k] = v;
      }
      const { limit, offset } = parseLimitOffset(src.limit, src.offset);
      return { mode, q: src.q, filters, limit, offset };
    }
    case 'get':
      return { mode, oid: parseOid(src.oid) };
    case 'update-facility': {
      const oid = parseOid(src.oid);
      const updates = parseFacilityUpdates(src);
      return { mode, oid, updates };
    }
    case 'update-period': {
      return {
        mode,
        oid:      parseOid(src.oid),
        period:   parsePeriod(src.period),
        tested:   parseIntNonNeg('tested',   src.tested),
        positive: parseIntNonNeg('positive', src.positive),
      };
    }
    case 'correct': {
      const oid = parseOid(src.oid);
      const updates = parseFacilityUpdates(src);
      const hasPeriod = src.period != null && src.period !== '';
      return {
        mode, oid, updates,
        period:   hasPeriod ? parsePeriod(src.period) : undefined,
        tested:   parseIntNonNeg('tested',   src.tested),
        positive: parseIntNonNeg('positive', src.positive),
      };
    }
    case 'create-period':
      return { mode, ...src };
    case 'delete-period':
      return { mode, oid: parseOid(src.oid), period: parsePeriod(src.period) };
  }
}

// ── Handler ────────────────────────────────────────────────────────────

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (!['GET', 'POST'].includes(req.method))
    return res.status(405).json({ error: 'GET or POST only' });

  if (req.headers['x-api-key'] !== process.env.API_KEY)
    return res.status(401).json({ error: 'unauthorized' });

  // Health check
  if (req.method === 'GET' && req.query?.health !== undefined) {
    const started = Date.now();
    try {
      const r = await withTimeout(
        db.execute(`SELECT COUNT(DISTINCT oid) AS n FROM "${TABLE}"`),
        4000
      );
      return res.status(200).json({
        ok: true, db: 'connected', table: TABLE,
        facilityCount: Number(r.rows?.[0]?.n ?? 0),
        latencyMs: Date.now() - started,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      return res.status(503).json({
        ok: false, db: 'unreachable',
        error: err.message || String(err),
        latencyMs: Date.now() - started,
        timestamp: new Date().toISOString(),
      });
    }
  }

  let params;
  try {
    params = parseParams(req.query, req.body, req.method);
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 400;
    return res.status(status).json({ error: e.message });
  }

  try {
    let payload;
    switch (params.mode) {
      case 'search':           payload = await handleSearch(params);         break;
      case 'get':              payload = await handleGet(params);            break;
      case 'update-facility':  payload = await handleUpdateFacility(params); break;
      case 'update-period':    payload = await handleUpdatePeriod(params);   break;
      case 'correct':          payload = await handleCorrect(params);        break;
      case 'create-period':    payload = await handleCreatePeriod(params);   break;
      case 'delete-period':    payload = await handleDeletePeriod(params);   break;
      default:
        return res.status(400).json({ error: `unknown mode "${params.mode}"` });
    }
    return res.status(200).json(payload);
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    return res.status(status).json({ error: e.message });
  }
}
