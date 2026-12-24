// api/pivots.js
import { createClient } from '@libsql/client';

const db = createClient({
  url:       process.env.TURSO_DATABASE_URL,
  authToken: process.env.TURSO_AUTH_TOKEN,
});

const TABLE = 'facility_reports';

// ── Single source of truth for allowed columns ─────────────────────────
// To add a new column: add a line here. Nothing else to touch.
const COLUMN_DEFS = [
  { name: 'oid',       type: 'string', role: 'identifier', pivotable: false },
  { name: 'period',    type: 'string', role: 'dimension',  pivotable: true  },
  { name: 'zone',      type: 'string', role: 'dimension',  pivotable: true  },
  { name: 'woreda',    type: 'string', role: 'dimension',  pivotable: true  },
  { name: 'facility',  type: 'string', role: 'dimension',  pivotable: true  },
  { name: 'type',      type: 'string', role: 'dimension',  pivotable: true  },
  { name: 'ownership', type: 'string', role: 'dimension',  pivotable: true  },
  { name: 'tested',    type: 'number', role: 'measure',    pivotable: false },
  { name: 'positive',  type: 'number', role: 'measure',    pivotable: false },
];

const COLUMN_NAMES = COLUMN_DEFS.map(c => c.name);
const DIMENSIONS   = COLUMN_DEFS.filter(c => c.role === 'dimension').map(c => c.name);
const MEASURES     = COLUMN_DEFS.filter(c => c.role === 'measure').map(c => c.name);

// What `mode=rows` returns by default — everything except the opaque `oid`.
const DEFAULT_COLUMNS = [...DIMENSIONS, ...MEASURES];

// Per-mode row caps. Tuned so pivot tools don't get a 20 MB JSON payload.
const LIMITS = {
  rows:      { default: 10000,  max: 100000 },
  aggregate: { default: 10000,  max: 10000  },
  distinct:  { default: 1000,   max: 10000  },
};

const QUERY_TIMEOUT = 15000;

// ── Small utilities ────────────────────────────────────────────────────

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('db timeout after ' + ms + 'ms')), ms)
    ),
  ]);
}

// ── Filter parsing ─────────────────────────────────────────────────────
// Keys are "col" (equality) or "col__op" (explicit operator).
// Values are ALWAYS bound as ? parameters; only whitelisted identifiers
// ever reach the SQL string.

const FILTER_OPS = {
  eq:   (c, v) => ({ sql: `"${c}" = ?`,  args: [v] }),
  ne:   (c, v) => ({ sql: `"${c}" != ?`, args: [v] }),
  gt:   (c, v) => ({ sql: `"${c}" > ?`,  args: [v] }),
  gte:  (c, v) => ({ sql: `"${c}" >= ?`, args: [v] }),
  lt:   (c, v) => ({ sql: `"${c}" < ?`,  args: [v] }),
  lte:  (c, v) => ({ sql: `"${c}" <= ?`, args: [v] }),
  like: (c, v) => ({ sql: `"${c}" LIKE ?`, args: [v] }),
  in:   (c, v) => ({ sql: `"${c}" IN (${v.map(() => '?').join(',')})`,     args: v }),
  nin:  (c, v) => ({ sql: `"${c}" NOT IN (${v.map(() => '?').join(',')})`, args: v }),
};

function parseFilters(raw) {
  if (raw == null) return { where: null, args: [] };
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); }
    catch (e) { throw new Error('filters must be valid JSON: ' + e.message); }
  }
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('filters must be an object');

  const parts = [];
  const args  = [];

  for (const [key, value] of Object.entries(raw)) {
    if (value == null || value === '') continue;

    const [col, opName = 'eq'] = key.split('__');
    if (!COLUMN_NAMES.includes(col))
      throw new Error(`filter column "${col}" not allowed. Allowed: ${COLUMN_NAMES.join(', ')}`);
    const opFn = FILTER_OPS[opName];
    if (!opFn)
      throw new Error(`filter operator "${opName}" not allowed. Allowed: ${Object.keys(FILTER_OPS).join(', ')}`);

    let v = value;
    if (opName === 'in' || opName === 'nin') {
      if (typeof v === 'string')
        v = v.split(',').map(s => s.trim()).filter(Boolean);
      if (!Array.isArray(v) || v.length === 0)
        throw new Error(`filter "${key}" requires a non-empty array`);
    }

    const frag = opFn(col, v);
    parts.push(frag.sql);
    args.push(...frag.args);
  }

  return { where: parts.length ? parts.join(' AND ') : null, args };
}

// ── Column / groupBy / orderBy parsing ─────────────────────────────────

function parseColumns(raw) {
  if (raw == null || raw === '') return DEFAULT_COLUMNS;
  let arr;
  if (typeof raw === 'string') arr = raw.split(',').map(s => s.trim()).filter(Boolean);
  else if (Array.isArray(raw)) arr = raw.map(s => String(s).trim()).filter(Boolean);
  else throw new Error('columns must be an array or comma-separated string');
  if (arr.length === 0) throw new Error('columns cannot be empty');
  for (const c of arr)
    if (!COLUMN_NAMES.includes(c))
      throw new Error(`column "${c}" not allowed. Allowed: ${COLUMN_NAMES.join(', ')}`);
  return [...new Set(arr)];
}

function parseGroupBy(raw) {
  if (raw == null || raw === '') return [];
  let arr;
  if (typeof raw === 'string') arr = raw.split(',').map(s => s.trim()).filter(Boolean);
  else if (Array.isArray(raw)) arr = raw.map(s => String(s).trim()).filter(Boolean);
  else throw new Error('groupBy must be an array or comma-separated string');
  for (const c of arr)
    if (!DIMENSIONS.includes(c))
      throw new Error(`groupBy column "${c}" not allowed. Allowed: ${DIMENSIONS.join(', ')}`);
  return [...new Set(arr)];
}

function parseOrderBy(raw, allowedCols) {
  if (raw == null || raw === '') return [];
  const allowed = new Set(allowedCols);
  const entries = typeof raw === 'string'
    ? raw.split(',').map(s => s.trim()).filter(Boolean).map(s => {
        const [column, dir] = s.split(':').map(x => x.trim());
        return { column, direction: dir || 'asc' };
      })
    : Array.isArray(raw) ? raw.map(o => {
        if (typeof o === 'string') {
          const [c, d] = o.split(':').map(x => x.trim());
          return { column: c, direction: d || 'asc' };
        }
        if (!o || typeof o !== 'object')
          throw new Error('orderBy entry must be "col:dir" or {column, direction}');
        return { column: o.column, direction: o.direction || 'asc' };
      })
    : (() => { throw new Error('orderBy must be an array or comma-separated string'); })();

  return entries.map(({ column, direction }) => {
    if (!allowed.has(column))
      throw new Error(
        `orderBy column "${column}" not allowed. Allowed here: ${[...allowed].join(', ')}`
      );
    return {
      column,
      direction: String(direction).toLowerCase() === 'desc' ? 'DESC' : 'ASC',
    };
  });
}

function parseLimitOffset(limitRaw, offsetRaw, mode) {
  const cap     = LIMITS[mode] || LIMITS.rows;
  const limit   = limitRaw  == null || limitRaw  === '' ? cap.default : Number(limitRaw);
  const offset  = offsetRaw == null || offsetRaw === '' ? 0           : Number(offsetRaw);
  if (!Number.isFinite(limit)  || limit  < 0 || limit  > cap.max)
    throw new Error(`limit must be 0..${cap.max} for mode "${mode}"`);
  if (!Number.isFinite(offset) || offset < 0)
    throw new Error('offset must be >= 0');
  return { limit, offset };
}

// ── SQL builders ───────────────────────────────────────────────────────

function buildRowsQuery({ columns, filters, orderBy, limit, offset }) {
  const { where, args: wargs } = parseFilters(filters);
  const select = columns.map(c => `"${c}"`).join(', ');
  const whereSql = where ? ` WHERE ${where}` : '';
  const orderSql = orderBy.length
    ? ' ORDER BY ' + orderBy.map(o => `"${o.column}" ${o.direction}`).join(', ')
    : '';
  const sql = `SELECT ${select} FROM "${TABLE}"${whereSql}${orderSql} LIMIT ? OFFSET ?`;
  return { sql, args: [...wargs, limit, offset] };
}

function buildAggregateQuery({ groupBy, filters, orderBy, limit, offset }) {
  const { where, args: wargs } = parseFilters(filters);
  const selectDims = groupBy.map(c => `"${c}"`).join(', ');
  const selectMeasures = MEASURES.map(m => `SUM("${m}") AS "${m}"`).join(', ');
  const select = groupBy.length
    ? `${selectDims}, ${selectMeasures}`
    : selectMeasures;
  const whereSql = where ? ` WHERE ${where}` : '';
  const groupSql = groupBy.length
    ? ' GROUP BY ' + groupBy.map(c => `"${c}"`).join(', ')
    : '';
  const orderSql = orderBy.length
    ? ' ORDER BY ' + orderBy.map(o => `"${o.column}" ${o.direction}`).join(', ')
    : (groupBy.length ? ` ORDER BY "${groupBy[0]}" ASC` : '');
  const sql =
    `SELECT ${select} FROM "${TABLE}"${whereSql}${groupSql}${orderSql} LIMIT ? OFFSET ?`;
  return { sql, args: [...wargs, limit, offset] };
}

function buildDistinctQuery({ column, filters, limit, offset }) {
  const { where, args: wargs } = parseFilters(filters);
  const whereSql = where ? ` WHERE ${where}` : '';
  const sql =
    `SELECT DISTINCT "${column}" AS value FROM "${TABLE}"${whereSql} ` +
    `ORDER BY "${column}" ASC LIMIT ? OFFSET ?`;
  return { sql, args: [...wargs, limit, offset] };
}

function buildCountQuery({ filters }) {
  const { where, args } = parseFilters(filters);
  const whereSql = where ? ` WHERE ${where}` : '';
  return { sql: `SELECT COUNT(*) AS n FROM "${TABLE}"${whereSql}`, args };
}

// ── Mode handlers ──────────────────────────────────────────────────────

async function handleRows(p) {
  const columns = parseColumns(p.columns);
  const orderBy = parseOrderBy(p.orderBy, columns);
  const { limit, offset } = parseLimitOffset(p.limit, p.offset, 'rows');
  const { sql, args } = buildRowsQuery({
    columns, filters: p.filters, orderBy, limit, offset,
  });
  const result = await withTimeout(db.execute({ sql, args }), QUERY_TIMEOUT);
  return {
    mode: 'rows',
    rows: result.rows ?? [],
    columns: columns.slice(),
    meta: { filters: p.filters || {}, orderBy, limit, offset,
            rowCount: result.rows?.length ?? 0,
            truncated: (result.rows?.length ?? 0) === limit },
  };
}

async function handleAggregate(p) {
  const groupBy = parseGroupBy(p.groupBy);
  const orderBy = parseOrderBy(
    p.orderBy,
    [...groupBy, ...MEASURES]  // may sort by dimension or aggregated measure
  );
  const { limit, offset } = parseLimitOffset(p.limit, p.offset, 'aggregate');
  const { sql, args } = buildAggregateQuery({
    groupBy, filters: p.filters, orderBy, limit, offset,
  });
  const result = await withTimeout(db.execute({ sql, args }), QUERY_TIMEOUT);
  const columns = [...groupBy, ...MEASURES];
  return {
    mode: 'aggregate',
    rows: result.rows ?? [],
    columns,
    meta: { filters: p.filters || {}, groupBy, orderBy, limit, offset,
            rowCount: result.rows?.length ?? 0 },
  };
}

async function handleDistinct(p) {
  if (!p.column)
    throw new Error('mode=distinct requires a "column" parameter');
  if (!COLUMN_NAMES.includes(p.column))
    throw new Error(`column "${p.column}" not allowed. Allowed: ${COLUMN_NAMES.join(', ')}`);
  const { limit, offset } = parseLimitOffset(p.limit, p.offset, 'distinct');
  const { sql, args } = buildDistinctQuery({
    column: p.column, filters: p.filters, limit, offset,
  });
  const result = await withTimeout(db.execute({ sql, args }), QUERY_TIMEOUT);
  const values = (result.rows ?? []).map(r => r.value);
  return {
    mode: 'distinct',
    column: p.column,
    values,
    meta: { filters: p.filters || {}, limit, offset, valueCount: values.length },
  };
}

async function handleCount(p) {
  const { sql, args } = buildCountQuery({ filters: p.filters });
  const result = await withTimeout(db.execute({ sql, args }), QUERY_TIMEOUT);
  const n = result.rows?.[0]?.n;
  return {
    mode: 'count',
    count: n != null ? Number(n) : 0,
    meta: { filters: p.filters || {} },
  };
}

async function handleSchema(p) {
  const withStats = p.withStats === '1' || p.withStats === 'true';
  const columns = COLUMN_DEFS.map(c => ({ ...c }));
  let stats = null;

  if (withStats) {
    stats = {};
    for (const def of COLUMN_DEFS) {
      const sql = `SELECT COUNT(DISTINCT "${def.name}") AS n, ` +
                  `COUNT("${def.name}") AS nn FROM "${TABLE}"`;
      const r = await withTimeout(db.execute(sql), QUERY_TIMEOUT);
      stats[def.name] = {
        distinct: Number(r.rows?.[0]?.n ?? 0),
        nonNull:  Number(r.rows?.[0]?.nn ?? 0),
      };
    }
  }

  return {
    mode: 'schema',
    table: TABLE,
    columns,
    defaultColumns: DEFAULT_COLUMNS,
    measures: MEASURES,
    dimensions: DIMENSIONS,
    limits: LIMITS,
    filters: {
      operators: Object.keys(FILTER_OPS),
      syntax:    'col=value  |  col__op=value  |  col__in=a,b,c',
    },
    stats, // present only when withStats=1
  };
}

// ── Request parsing ────────────────────────────────────────────────────

const RESERVED_QS = new Set([
  'mode', 'groupBy', 'orderBy', 'columns', 'limit', 'offset',
  'column', 'withStats', 'health',
]);

function parseParams(query, body, method) {
  // GET: query-string carries flat filters + named options.
  // POST: body carries JSON — filters as nested object, options alongside.
  if (method === 'GET') {
    const filters = {};
    for (const [k, v] of Object.entries(query ?? {})) {
      if (RESERVED_QS.has(k)) continue;
      if (v == null || v === '') continue;
      filters[k] = v;
    }
    return {
      mode:      String(query.mode || 'rows'),
      filters,
      groupBy:   query.groupBy,
      orderBy:   query.orderBy,
      columns:   query.columns,
      column:    query.column,
      limit:     query.limit,
      offset:    query.offset,
      withStats: query.withStats,
    };
  }
  const b = body ?? {};
  return {
    mode:      String(b.mode || 'rows'),
    filters:   b.filters ?? {},
    groupBy:   b.groupBy,
    orderBy:   b.orderBy,
    columns:   b.columns,
    column:    b.column,
    limit:     b.limit,
    offset:    b.offset,
    withStats: b.withStats,
  };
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
        db.execute(`SELECT COUNT(*) AS n FROM "${TABLE}"`),
        4000
      );
      return res.status(200).json({
        ok: true, db: 'connected', table: TABLE,
        rowCount: Number(r.rows?.[0]?.n ?? 0),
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
    return res.status(400).json({ error: e.message });
  }

  try {
    let payload;
    switch (params.mode) {
      case 'rows':      payload = await handleRows(params);      break;
      case 'aggregate': payload = await handleAggregate(params); break;
      case 'distinct':  payload = await handleDistinct(params);  break;
      case 'count':     payload = await handleCount(params);     break;
      case 'schema':    payload = await handleSchema(params);    break;
      default:
        return res.status(400).json({
          error: `unknown mode "${params.mode}". ` +
                 `Allowed: rows, aggregate, distinct, count, schema`,
        });
    }
    return res.status(200).json(payload);
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
