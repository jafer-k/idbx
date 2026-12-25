// api/reports.js
import { createClient } from '@libsql/client';

const db = createClient({
  url:       process.env.TURSO_DATABASE_URL,
  authToken: process.env.TURSO_AUTH_TOKEN,
});

// ── Whitelists (the ONLY thing user input is ever matched against) ─────
const TABLE      = 'facility_reports';
const DIMENSIONS = ['period', 'zone', 'woreda', 'type', 'ownership', 'facility', 'oid'];
const MEASURES   = ['tested', 'positive'];
const MEASURE_ALIAS = { tested: 'total_tested', positive: 'total_positive' };

const DEFAULT_LIMIT = 500;
const MAX_LIMIT     = 5000;
const QUERY_TIMEOUT = 8000;

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('db timeout after ' + ms + 'ms')), ms)
    ),
  ]);
}

// ── Parsers ────────────────────────────────────────────────────────────

function parseFilters(raw) {
  if (raw == null) return {};
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); }
    catch (e) { throw new Error('filters must be valid JSON: ' + e.message); }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new Error('filters must be an object');
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!DIMENSIONS.includes(k))
      throw new Error(
        `filter column "${k}" not allowed. Allowed: ${DIMENSIONS.join(', ')}`
      );
    if (v == null || v === '') continue;
    out[k] = v;
  }
  return out;
}

function parseGroupBy(raw) {
  if (raw == null) return [];
  let arr;
  if (typeof raw === 'string') {
    arr = raw.split(',').map(s => s.trim()).filter(Boolean);
  } else if (Array.isArray(raw)) {
    arr = raw.map(s => String(s).trim()).filter(Boolean);
  } else {
    throw new Error('groupBy must be an array or comma-separated string');
  }
  for (const c of arr) {
    if (!DIMENSIONS.includes(c))
      throw new Error(
        `groupBy column "${c}" not allowed. Allowed: ${DIMENSIONS.join(', ')}`
      );
  }
  return [...new Set(arr)];
}

function parseOrderBy(raw, groupBy) {
  if (raw == null) return [];
  const allowed = new Set([
    ...groupBy,
    ...MEASURES.map(m => MEASURE_ALIAS[m]),
  ]);
  let arr;
  if (typeof raw === 'string') {
    arr = raw.split(',').map(s => s.trim()).filter(Boolean).map(part => {
      const [col, dir] = part.split(':').map(s => s.trim());
      return { column: col, direction: dir || 'asc' };
    });
  } else if (Array.isArray(raw)) {
    arr = raw.map(o => {
      if (typeof o === 'string') {
        const [c, d] = o.split(':').map(s => s.trim());
        return { column: c, direction: d || 'asc' };
      }
      if (!o || typeof o !== 'object')
        throw new Error('orderBy entry must be "col:dir" or {column, direction}');
      return { column: o.column, direction: o.direction || 'asc' };
    });
  } else {
    throw new Error('orderBy must be an array or comma-separated string');
  }
  const out = [];
  for (const { column, direction } of arr) {
    if (!allowed.has(column))
      throw new Error(
        `orderBy column "${column}" not allowed here. Must be one of: ` +
        [...allowed].join(', ')
      );
    out.push({
      column,
      direction: String(direction).toLowerCase() === 'desc' ? 'DESC' : 'ASC',
    });
  }
  return out;
}

function parsePagination(limitRaw, offsetRaw) {
  const limit  = limitRaw  == null || limitRaw  === '' ? DEFAULT_LIMIT : Number(limitRaw);
  const offset = offsetRaw == null || offsetRaw === '' ? 0             : Number(offsetRaw);
  if (!Number.isFinite(limit)  || limit  < 0 || limit  > MAX_LIMIT)
    throw new Error(`limit must be 0..${MAX_LIMIT}`);
  if (!Number.isFinite(offset) || offset < 0)
    throw new Error('offset must be >= 0');
  return { limit, offset };
}

// ── SQL builder (never interpolates user values) ───────────────────────

function buildQuery({ filters, groupBy, orderBy, limit, offset }) {
  const args = [];

  const selectDims = groupBy.length
    ? groupBy.map(c => `"${c}"`).join(', ') + ', '
    : '';
  const selectMeasures = MEASURES
    .map(m => `SUM("${m}") AS "${MEASURE_ALIAS[m]}"`)
    .join(', ');
  const selectClause = `SELECT ${selectDims}${selectMeasures}`;

  const whereParts = [];
  for (const [col, val] of Object.entries(filters)) {
    whereParts.push(`"${col}" = ?`);
    args.push(val);
  }
  const whereClause = whereParts.length ? ' WHERE ' + whereParts.join(' AND ') : '';

  const groupClause = groupBy.length
    ? ' GROUP BY ' + groupBy.map(c => `"${c}"`).join(', ')
    : '';

  let orderClause = '';
  if (orderBy.length) {
    orderClause = ' ORDER BY ' + orderBy.map(({ column, direction }) => {
      // measure aliases are trusted identifiers we generated; dimensions get quoted
      const expr = column in MEASURE_ALIAS ? MEASURE_ALIAS[column] : `"${column}"`;
      return `${expr} ${direction}`;
    }).join(', ');
  } else if (groupBy.length) {
    orderClause = ` ORDER BY "${groupBy[0]}" ASC`;
  }

  const limitClause = ' LIMIT ? OFFSET ?';
  args.push(limit, offset);

  const sql =
    `${selectClause} FROM "${TABLE}"${whereClause}${groupClause}` +
    `${orderClause}${limitClause}`;
  return { sql, args };
}

// ── GET query-string → request object ──────────────────────────────────

const RESERVED_QS = new Set(['groupBy', 'orderBy', 'limit', 'offset', 'health']);

function parseGetRequest(query) {
  const filters = {};
  for (const [k, v] of Object.entries(query)) {
    if (RESERVED_QS.has(k)) continue;
    if (!DIMENSIONS.includes(k))
      throw new Error(
        `query parameter "${k}" is not recognized. ` +
        `Filters must be one of: ${DIMENSIONS.join(', ')}`
      );
    if (v == null || v === '') continue;
    filters[k] = v;
  }
  const groupBy = parseGroupBy(query.groupBy);
  const orderBy = parseOrderBy(query.orderBy, groupBy);
  const { limit, offset } = parsePagination(query.limit, query.offset);
  return { filters, groupBy, orderBy, limit, offset };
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

  // ── Health check (GET ?health) ──────────────────────────────────────
  if (req.method === 'GET' && req.query && req.query.health !== undefined) {
    const started = Date.now();
    try {
      const result = await withTimeout(
        db.execute(`SELECT COUNT(*) AS n FROM "${TABLE}"`),
        4000
      );
      const rows = result.rows || [];
      const rowCount =
        rows.length && rows[0].n != null ? Number(rows[0].n) : null;
      return res.status(200).json({
        ok: true,
        db: 'connected',
        table: TABLE,
        rowCount,
        latencyMs: Date.now() - started,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      return res.status(503).json({
        ok: false,
        db: 'unreachable',
        error: err.message || String(err),
        latencyMs: Date.now() - started,
        timestamp: new Date().toISOString(),
      });
    }
  }

  // ── Parse request ───────────────────────────────────────────────────
  let params;
  try {
    if (req.method === 'GET') {
      params = parseGetRequest(req.query ?? {});
    } else {
      const body = req.body ?? {};
      const filters = parseFilters(body.filters);
      const groupBy = parseGroupBy(body.groupBy);
      const orderBy = parseOrderBy(body.orderBy, groupBy);
      const { limit, offset } = parsePagination(body.limit, body.offset);
      params = { filters, groupBy, orderBy, limit, offset };
    }
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }

  // ── Execute ─────────────────────────────────────────────────────────
  try {
    const { sql, args } = buildQuery(params);
    const result = await withTimeout(
      db.execute({ sql, args }),
      QUERY_TIMEOUT
    );
    return res.status(200).json({
      rows:    result.rows    ?? [],
      columns: result.columns ?? [],
      meta: {
        table:    TABLE,
        filters:  params.filters,
        groupBy:  params.groupBy,
        orderBy:  params.orderBy.map(o => `${o.column}:${o.direction.toLowerCase()}`),
        limit:    params.limit,
        offset:   params.offset,
        rowCount: result.rows?.length ?? 0,
      },
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
