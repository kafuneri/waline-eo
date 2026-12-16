import { createClient } from '@edgeone/makers-pg';

const PG_CLIENT_CACHE_KEY = Symbol.for('waline-eo.makers-pg.client-cache');
const clientCache = (globalThis[PG_CLIENT_CACHE_KEY] ||= new Map());

const TABLE_MAP = {
  comment: 'wl_comment',
  wl_comment: 'wl_comment',
  counter: 'wl_counter',
  wl_counter: 'wl_counter',
  users: 'wl_users',
  wl_users: 'wl_users',
};

const TABLE_COLUMNS = {
  wl_comment: new Set([
    'id',
    'user_id',
    'comment',
    'insertedat',
    'ip',
    'link',
    'mail',
    'nick',
    'pid',
    'rid',
    'sticky',
    'status',
    'like',
    'ua',
    'url',
    'createdat',
    'updatedat',
  ]),
  wl_counter: new Set([
    'id',
    'time',
    'reaction0',
    'reaction1',
    'reaction2',
    'reaction3',
    'reaction4',
    'reaction5',
    'reaction6',
    'reaction7',
    'reaction8',
    'url',
    'createdat',
    'updatedat',
  ]),
  wl_users: new Set([
    'id',
    'display_name',
    'email',
    'password',
    'type',
    'label',
    'url',
    'avatar',
    'github',
    'twitter',
    'facebook',
    'google',
    'weibo',
    'qq',
    'oidc',
    'huawei',
    '2fa',
    'createdat',
    'updatedat',
  ]),
};

const INT_COLUMNS = new Set([
  'id',
  'user_id',
  'pid',
  'rid',
  'like',
  'time',
  'reaction0',
  'reaction1',
  'reaction2',
  'reaction3',
  'reaction4',
  'reaction5',
  'reaction6',
  'reaction7',
  'reaction8',
]);

const NUMERIC_COLUMNS = new Set(['sticky']);
const TIMESTAMP_COLUMNS = new Set(['insertedat', 'createdat', 'updatedat']);

const NOT_NULL_STRING_COLUMNS = {
  wl_comment: new Set(['status', 'ip']),
  wl_counter: new Set(['url']),
  wl_users: new Set(['display_name', 'email', 'password', 'type']),
};

const QUERY_TIMEOUT_MS = 10000;
const HEALTHZ_TIMEOUT_MS = 8000;

const RETRYABLE_PG_CODES = new Set(['DATABASE_UNAVAILABLE', 'RATE_LIMIT_EXCEEDED', 'DB_TIMEOUT']);
const NON_RETRYABLE_PG_CODES = new Set([
  'API_KEY_INVALID',
  'DATABASE_PERMISSION_DENIED',
  'RESOURCE_NOT_EXPOSED',
  'FILTER_REQUIRED',
  '42501',
  '42P01',
]);

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function toUtcTimestamp(value) {
  if (value == null || value === '') return null;

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)) {
      return trimmed;
    }
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      return trimmed;
    }
    return toUtcTimestamp(parsed);
  }

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return (
      `${value.getUTCFullYear()}-${pad2(value.getUTCMonth() + 1)}-${pad2(value.getUTCDate())} ` +
      `${pad2(value.getUTCHours())}:${pad2(value.getUTCMinutes())}:${pad2(value.getUTCSeconds())}`
    );
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    return toUtcTimestamp(new Date(value));
  }

  return null;
}

export function fromPgTimestamp(value) {
  if (value == null || value === '') return undefined;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  }
  const str = String(value).trim();
  if (!str) return undefined;

  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(str)) {
    const iso = new Date(`${str.replace(' ', 'T')}Z`);
    return Number.isNaN(iso.getTime()) ? str : iso.toISOString();
  }

  const parsed = new Date(str);
  return Number.isNaN(parsed.getTime()) ? str : parsed.toISOString();
}

export function resolveMakersPgConfig(env = process.env) {
  const url = String(env?.WALINE_PG_URL || env?.MY_PG_URL || '').trim();
  const secretKey = String(env?.WALINE_PG_SECRET_KEY || env?.MY_PG_SECRET_KEY || '').trim();
  return { url, secretKey };
}

export function hasMakersPgConfig(env = process.env) {
  const { url, secretKey } = resolveMakersPgConfig(env);
  return Boolean(url && secretKey);
}

export function getMakersPgClient(env = process.env) {
  const { url, secretKey } = resolveMakersPgConfig(env);
  if (!url || !secretKey) {
    throw new Error('Missing WALINE_PG_URL / WALINE_PG_SECRET_KEY (or MY_PG_*) environment variables');
  }

  const cacheKey = `${url}|${secretKey}`;
  if (clientCache.has(cacheKey)) {
    return clientCache.get(cacheKey);
  }

  const db = createClient(url, secretKey);
  if (clientCache.size >= 16) {
    clientCache.clear();
  }
  clientCache.set(cacheKey, db);
  return db;
}

function isRetryablePgError(err) {
  if (!err) return false;
  const code = String(err.code || '');
  if (NON_RETRYABLE_PG_CODES.has(code)) return false;
  if (code.startsWith('PGRST') || code.startsWith('22') || code.startsWith('23') || code.startsWith('42')) {
    return false;
  }
  return RETRYABLE_PG_CODES.has(code);
}

function buildPgError(apiError, fallback = 'Database error') {
  const err = new Error(apiError?.message || fallback);
  if (apiError?.code) err.code = apiError.code;
  return err;
}

async function withTimeout(fn, timeoutMs) {
  let timer;
  const task = Promise.resolve().then(fn);
  task.catch(() => {});
  try {
    return await Promise.race([
      task,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`Database request timed out after ${timeoutMs}ms`);
          err.code = 'DB_TIMEOUT';
          reject(err);
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function withRetry(fn, retries = 1, timeoutMs = QUERY_TIMEOUT_MS) {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await withTimeout(fn, timeoutMs);
    } catch (err) {
      if (!isRetryablePgError(err) || attempt === retries) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
    }
  }
}

async function execQuery(queryFactory, retries = 1, timeoutMs = QUERY_TIMEOUT_MS) {
  return withRetry(
    async () => {
      const res = await queryFactory();
      if (res.error) throw buildPgError(res.error, 'PostgreSQL query failed');
      return res.data;
    },
    retries,
    timeoutMs,
  );
}

async function callRpcArray(db, fnName, args = {}, retries = 1, timeoutMs = QUERY_TIMEOUT_MS) {
  return withRetry(
    async () => {
      const res = await db.rpc(fnName, args);
      if (res.error) throw buildPgError(res.error, `RPC ${fnName} failed`);
      const data = res.data;
      if (!Array.isArray(data)) return [];
      if (data.length === 1 && Array.isArray(data[0])) return data[0];
      return data;
    },
    retries,
    timeoutMs,
  );
}

async function callRpcScalarOrObject(db, fnName, args = {}, retries = 1, timeoutMs = QUERY_TIMEOUT_MS) {
  return withRetry(
    async () => {
      const res = await db.rpc(fnName, args);
      if (res.error) throw buildPgError(res.error, `RPC ${fnName} failed`);
      const data = res.data;
      return Array.isArray(data) ? (data[0] ?? null) : data;
    },
    retries,
    timeoutMs,
  );
}

export function resolvePgTableName(tableName) {
  const key = String(tableName || '').trim().toLowerCase();
  const mapped = TABLE_MAP[key];
  if (!mapped) {
    throw new Error(`Unsupported Waline storage table: ${tableName}`);
  }
  return mapped;
}

function coerceScalarValue(val) {
  if (val === undefined) return null;
  if (val instanceof Date) return toUtcTimestamp(val);
  return val;
}

export function normalizeWhere(where) {
  if (!where || typeof where !== 'object' || Array.isArray(where)) {
    return {};
  }

  const out = {};
  for (const [key, value] of Object.entries(where)) {
    if (key === '_logic') {
      out[key] = value;
      continue;
    }
    if (key === '_complex') {
      out[key] = normalizeWhere(value);
      continue;
    }
    if (value === undefined) {
      out[key] = null;
      continue;
    }
    if (value instanceof Date) {
      out[key] = toUtcTimestamp(value);
      continue;
    }
    if (Array.isArray(value)) {
      const [op, arg] = value;
      if (Array.isArray(arg)) {
        out[key] = [op, arg.map(coerceScalarValue)];
      } else {
        out[key] = [op, coerceScalarValue(arg)];
      }
      continue;
    }
    out[key] = value;
  }
  return out;
}

function normalizeOrder(order, desc) {
  const entries = Array.isArray(order)
    ? order
    : typeof desc === 'string' && desc.trim()
      ? [{ field: desc.trim(), direction: 'desc' }]
      : [];

  return entries
    .filter((entry) => entry && typeof entry.field === 'string' && entry.field.trim())
    .map(({ field, direction = 'asc', nulls }) => {
      const item = {
        field: field.trim(),
        direction: String(direction).toLowerCase() === 'desc' ? 'desc' : 'asc',
      };
      if (nulls) {
        item.nulls = String(nulls).toLowerCase();
      }
      return item;
    });
}

/** Omit SQL NULL columns so @waline/client checks like `!('rid' in comment)` treat root comments accurately. */
export function mapRowOut(row) {
  if (!row || typeof row !== 'object') return row;
  const { id, insertedat, createdat, updatedat, ...rest } = row;
  const out = {};

  for (const [key, val] of Object.entries(rest)) {
    if (val !== null && val !== undefined) {
      out[key] = val;
    }
  }

  if (id !== undefined && id !== null) {
    out.objectId = id;
  }

  const tsMap = {
    insertedAt: fromPgTimestamp(insertedat ?? rest.insertedAt),
    createdAt: fromPgTimestamp(createdat ?? rest.createdAt),
    updatedAt: fromPgTimestamp(updatedat ?? rest.updatedAt),
  };

  for (const [camelKey, iso] of Object.entries(tsMap)) {
    if (iso !== undefined) {
      out[camelKey] = iso;
    }
  }

  return out;
}

function coerceColumnValue(col, val) {
  if (val === undefined) return undefined;
  if (val === null) return null;

  if (TIMESTAMP_COLUMNS.has(col)) {
    return toUtcTimestamp(val);
  }

  if (INT_COLUMNS.has(col)) {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed === '') return null;
      if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
    }
    return typeof val === 'number' ? Math.trunc(val) : val;
  }

  if (NUMERIC_COLUMNS.has(col)) {
    if (typeof val === 'boolean') {
      return val ? 1 : null;
    }
    if (typeof val === 'number') {
      return !Number.isFinite(val) || val === 0 ? null : val;
    }
    if (typeof val === 'string') {
      const trimmed = val.trim();
      const lower = trimmed.toLowerCase();
      if (trimmed === '' || lower === 'false') return null;
      if (lower === 'true') return 1;
      if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
        const num = Number(trimmed);
        return num === 0 ? null : num;
      }
    }
    return val;
  }

  return val;
}

export function mapRowIn(pgTable, data, { isInsert = false } = {}) {
  const allowedCols = TABLE_COLUMNS[pgTable];
  const notNullCols = NOT_NULL_STRING_COLUMNS[pgTable];
  const out = {};

  if (data && typeof data === 'object') {
    for (const [rawKey, rawVal] of Object.entries(data)) {
      if (rawVal === undefined) continue;
      const lower = rawKey.toLowerCase();
      const col = lower === 'objectid' ? 'id' : lower;
      if (!allowedCols.has(col)) continue;

      const coerced = coerceColumnValue(col, rawVal);
      if (coerced === null && notNullCols?.has(col)) {
        out[col] = '';
      } else if (coerced !== undefined) {
        out[col] = coerced;
      }
    }
  }

  const nowTs = toUtcTimestamp(new Date());
  if (isInsert) {
    if (pgTable === 'wl_comment' && (out.insertedat === undefined || out.insertedat === null)) {
      out.insertedat = nowTs;
    }
    if (out.createdat === undefined || out.createdat === null) out.createdat = nowTs;
    if (out.updatedat === undefined || out.updatedat === null) out.updatedat = nowTs;
  } else if (
    !Object.prototype.hasOwnProperty.call(out, 'updatedat') &&
    Object.keys(out).some((k) => k !== 'id')
  ) {
    out.updatedat = nowTs;
  }

  return out;
}

export class MakersPgStorage {
  constructor(tableName, db) {
    this.tableName = tableName;
    this.pgTable = resolvePgTableName(tableName);
    this.db = db;

    if (this.pgTable === 'wl_counter') {
      this.change = async ({ path, type = 'time', action = 'inc' }) => {
        const val = await callRpcScalarOrObject(
          this.db,
          'waline_counter_change',
          {
            p_url: path,
            p_field: type,
            p_action: action,
          },
          0,
        );
        return Math.trunc(Number(val) || 0);
      };
    }

    if (this.pgTable === 'wl_comment') {
      this.adjustLike = async (id, delta) => {
        const intId = Number(id);
        if (!Number.isSafeInteger(intId) || intId <= 0) {
          return undefined;
        }
        const row = await callRpcScalarOrObject(
          this.db,
          'waline_comment_adjust_like',
          {
            p_id: intId,
            p_delta: Math.trunc(Number(delta) || 0),
          },
          0,
        );
        return row ? mapRowOut(row) : undefined;
      };
    }
  }

  async select(where = {}, { desc, field, limit, offset, order } = {}) {
    const rows = await callRpcArray(this.db, 'waline_select', {
      p_table: this.pgTable,
      p_where: normalizeWhere(where),
      p_order: normalizeOrder(order, desc),
      p_fields: Array.isArray(field) && field.length > 0 ? field : null,
      p_limit: limit == null ? null : Number(limit),
      p_offset: offset == null ? null : Number(offset),
    });
    return rows.map(mapRowOut);
  }

  async count(where = {}, { group } = {}) {
    const groupList = Array.isArray(group)
      ? group
      : typeof group === 'string' && group.trim()
        ? group
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean)
        : null;

    if (groupList && groupList.length > 0) {
      const rows = await callRpcArray(this.db, 'waline_count', {
        p_table: this.pgTable,
        p_where: normalizeWhere(where),
        p_group: groupList,
      });
      return rows.map((row) => {
        if (row && typeof row === 'object' && 'id' in row) {
          const { id, count, ...rest } = row;
          return { ...rest, objectId: id, count: Math.trunc(Number(count) || 0) };
        }
        return { ...row, count: Math.trunc(Number(row?.count) || 0) };
      });
    }

    const total = await callRpcScalarOrObject(this.db, 'waline_count', {
      p_table: this.pgTable,
      p_where: normalizeWhere(where),
      p_group: null,
    });
    return Math.trunc(Number(total) || 0);
  }

  async add(data, _options = {}) {
    const payload = mapRowIn(this.pgTable, data, { isInsert: true });
    const inserted = await execQuery(() => this.db.from(this.pgTable).insert(payload).select().single(), 0);
    return mapRowOut(inserted);
  }

  async update(data, where = {}) {
    const list = await this.select(where);
    if (!list.length) return [];

    return Promise.all(
      list.map(async (item) => {
        const patch = typeof data === 'function' ? data(item) : data;
        if (!patch || typeof patch !== 'object') {
          return item;
        }
        const dbPatch = mapRowIn(this.pgTable, patch, { isInsert: false });
        delete dbPatch.id;

        if (Object.keys(dbPatch).length === 0) {
          return item;
        }

        const updated = await execQuery(
          () => this.db.from(this.pgTable).update(dbPatch).eq('id', item.objectId).select().single(),
          1,
        );
        return mapRowOut(updated);
      }),
    );
  }

  async delete(where = {}) {
    return callRpcScalarOrObject(this.db, 'waline_delete', {
      p_table: this.pgTable,
      p_where: normalizeWhere(where),
    });
  }
}

export function createMakersPgModelFactory(env = process.env, dbOverride = null) {
  const db = dbOverride || getMakersPgClient(env);
  return (tableName) => new MakersPgStorage(tableName, db);
}

export async function checkMakersPgHealth(env = process.env, dbOverride = null) {
  const db = dbOverride || getMakersPgClient(env);
  const t0 = performance.now();
  await execQuery(() => db.from('wl_counter').select('id').limit(1), 0, HEALTHZ_TIMEOUT_MS);
  return {
    ok: true,
    latencyMs: Math.round(performance.now() - t0),
  };
}
