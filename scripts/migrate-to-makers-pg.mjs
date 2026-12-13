import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  getMakersPgClient,
  mapRowIn,
  toUtcTimestamp,
} from '../cloud-functions/_lib/makers-pg-storage.js';

const TABLE_SPECS = [
  {
    key: 'Users',
    pgTable: 'wl_users',
    cols: [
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
    ],
    notNullStrings: new Set(['display_name', 'email', 'password', 'type']),
  },
  {
    key: 'Counter',
    pgTable: 'wl_counter',
    cols: [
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
    ],
    notNullStrings: new Set(['url']),
  },
  {
    key: 'Comment',
    pgTable: 'wl_comment',
    cols: [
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
    ],
    notNullStrings: new Set(['ip', 'status']),
  },
];

function loadEnvLocal() {
  const envPath = path.join(process.cwd(), '.env.local');
  if (!fs.existsSync(envPath)) return;

  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;

    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }

    if (process.env[key] === undefined || process.env[key] === '') {
      process.env[key] = value;
    }
  }
}

function parseArgs(argv) {
  const opts = {
    fromJson: '',
    fromNeon: false,
    includeSmoke: false,
    dryRun: false,
    verifyOnly: false,
    batchSize: 25,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--from-json') opts.fromJson = argv[++i] || '';
    else if (arg === '--from-neon') opts.fromNeon = true;
    else if (arg === '--include-smoke') opts.includeSmoke = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--verify-only') opts.verifyOnly = true;
    else if (arg === '--batch-size') opts.batchSize = Number(argv[++i]);
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }

  if (opts.help) return opts;
  if (!opts.fromJson && !opts.fromNeon) {
    throw new Error('Specify either --from-json <path> or --from-neon');
  }
  if (opts.fromJson && opts.fromNeon) {
    throw new Error('Specify only one of --from-json or --from-neon');
  }
  if (!Number.isInteger(opts.batchSize) || opts.batchSize < 1 || opts.batchSize > 100) {
    throw new Error(`Invalid --batch-size: ${opts.batchSize} (expected integer 1..100)`);
  }
  return opts;
}

function printHelp() {
  console.log(`Usage: node scripts/migrate-to-makers-pg.mjs [options]

Options:
  --from-json <path>   Read Waline backup JSON ({ data: { Comment, Counter, Users } })
  --from-neon          Read wl_users, wl_counter, wl_comment directly from Neon PostgreSQL
  --include-smoke      Include /__waline_smoke__ smoke-test rows (skipped by default)
  --dry-run            Validate source data & print summary stats without writing to Makers PG
  --verify-only        Verify remote Makers PG counts & max IDs against source data
  --batch-size <N>     Upsert batch size (default: 25, max: 100)
  -h, --help           Show this help message`);
}

function loadFromJson(jsonPath) {
  const absPath = path.resolve(jsonPath);
  const parsed = JSON.parse(fs.readFileSync(absPath, 'utf8'));
  const data = parsed?.data;
  if (!data || typeof data !== 'object') {
    throw new Error(`Invalid Waline backup JSON format in ${absPath} (missing data object)`);
  }
  return {
    Users: Array.isArray(data.Users) ? data.Users : [],
    Counter: Array.isArray(data.Counter) ? data.Counter : [],
    Comment: Array.isArray(data.Comment) ? data.Comment : [],
  };
}

async function loadFromNeon() {
  const req = createRequire(import.meta.url);
  const { Client } = req('pg');
  const prefix = process.env.PG_PREFIX || process.env.POSTGRES_PREFIX || 'wl_';
  const connectionString = process.env.POSTGRES_URL;
  const sslEnabled =
    (process.env.PG_SSL || process.env.POSTGRES_SSL) === 'true' ||
    String(connectionString || '').includes('sslmode=require');

  const client = connectionString
    ? new Client({
        connectionString,
        ssl: sslEnabled ? { rejectUnauthorized: false } : undefined,
      })
    : new Client({
        host: process.env.PG_HOST || process.env.POSTGRES_HOST,
        port: Number(process.env.PG_PORT || process.env.POSTGRES_PORT || 5432),
        database: process.env.PG_DB || process.env.POSTGRES_DATABASE,
        user: process.env.PG_USER || process.env.POSTGRES_USER,
        password: process.env.PG_PASSWORD || process.env.POSTGRES_PASSWORD,
        ssl: sslEnabled ? { rejectUnauthorized: false } : undefined,
      });

  await client.connect();
  try {
    const out = {};
    for (const spec of TABLE_SPECS) {
      const table = `${prefix}${spec.key.toLowerCase()}`;
      const res = await client.query(`SELECT * FROM ${table} ORDER BY id ASC`);
      out[spec.key] = res.rows;
    }
    return out;
  } finally {
    await client.end();
  }
}

function normalizeBatchRow(spec, rawRow) {
  const mapped = mapRowIn(spec.pgTable, rawRow, { isInsert: true });
  const nowTs = toUtcTimestamp(new Date());
  const normalized = {};

  for (const col of spec.cols) {
    if (mapped[col] !== undefined && mapped[col] !== null) {
      normalized[col] = mapped[col];
    } else if (spec.notNullStrings.has(col)) {
      normalized[col] = '';
    } else if (col === 'insertedat' || col === 'createdat' || col === 'updatedat') {
      normalized[col] = nowTs;
    } else {
      normalized[col] = null;
    }
  }

  const intId = Number(normalized.id);
  if (!Number.isSafeInteger(intId) || intId <= 0) {
    throw new Error(`Missing valid positive integer ID in ${spec.key}`);
  }
  normalized.id = intId;
  return normalized;
}

function prepareSourceData(rawData, { includeSmoke }) {
  const prepared = {};
  const skippedSmoke = { Counter: 0, Comment: 0 };

  for (const spec of TABLE_SPECS) {
    const rows = rawData[spec.key] || [];
    const filtered = [];
    for (const row of rows) {
      if (
        !includeSmoke &&
        (spec.key === 'Comment' || spec.key === 'Counter') &&
        row?.url === '/__waline_smoke__'
      ) {
        skippedSmoke[spec.key] += 1;
        continue;
      }
      filtered.push(normalizeBatchRow(spec, row));
    }
    filtered.sort((a, b) => a.id - b.id);
    prepared[spec.key] = filtered;
  }

  return { prepared, skippedSmoke };
}

function summarizeSource(prepared, skippedSmoke) {
  const summary = {};
  for (const spec of TABLE_SPECS) {
    const rows = prepared[spec.key];
    const ids = rows.map((r) => r.id);
    const maxId = ids.length ? Math.max(...ids) : 0;
    const minId = ids.length ? Math.min(...ids) : 0;
    const extra = {};

    if (spec.key === 'Comment') {
      extra.base64Comments = rows.filter((r) => /data:image\//i.test(String(r.comment || ''))).length;
    } else if (spec.key === 'Users') {
      extra.adminUsers = rows.filter((r) => r.type === 'administrator').length;
    }

    const keysMatched = spec.cols.every((col) => rows.every((r) => Object.prototype.hasOwnProperty.call(r, col)));
    assert.equal(keysMatched, true, `Normalized rows in ${spec.key} missing expected columns`);

    summary[spec.key] = {
      pgTable: spec.pgTable,
      rows: rows.length,
      minId,
      maxId,
      columnCount: spec.cols.length,
      ...extra,
    };
  }
  return { summary, skippedSmoke };
}

async function verifyRemote(db, prepared, summary) {
  const report = {};
  for (const spec of TABLE_SPECS) {
    const expected = summary[spec.key];
    const cntRes = await db.rpc('waline_count', {
      p_table: spec.pgTable,
      p_where: {},
      p_group: null,
    });
    if (cntRes.error) {
      throw new Error(`RPC waline_count(${spec.pgTable}) failed: ${cntRes.error.message}`);
    }
    const remoteCount = Array.isArray(cntRes.data) ? Number(cntRes.data[0] ?? 0) : Number(cntRes.data ?? 0);

    const maxRes = await db.rpc('waline_select', {
      p_table: spec.pgTable,
      p_where: {},
      p_order: [{ field: 'id', direction: 'desc' }],
      p_fields: ['id'],
      p_limit: 1,
      p_offset: 0,
    });
    if (maxRes.error) {
      throw new Error(`RPC waline_select(${spec.pgTable}) failed: ${maxRes.error.message}`);
    }
    const maxRows = Array.isArray(maxRes.data) && Array.isArray(maxRes.data[0]) ? maxRes.data[0] : maxRes.data;
    const remoteMaxId = Number(maxRows?.[0]?.id ?? 0);

    assert.equal(
      remoteCount,
      expected.rows,
      `${spec.pgTable} row count mismatch: remote=${remoteCount}, expected=${expected.rows}`,
    );
    assert.equal(
      remoteMaxId,
      expected.maxId,
      `${spec.pgTable} max(id) mismatch: remote=${remoteMaxId}, expected=${expected.maxId}`,
    );

    report[spec.pgTable] = { remoteCount, remoteMaxId, expectedCount: expected.rows, expectedMaxId: expected.maxId };
  }

  // Spot-check sample record integrity without printing PII/secrets
  const sampleComment = prepared.Comment[prepared.Comment.length - 1];
  if (sampleComment) {
    const spotRes = await db.rpc('waline_select', {
      p_table: 'wl_comment',
      p_where: { id: sampleComment.id },
      p_fields: ['id', 'url', 'status'],
      p_limit: 1,
    });
    if (spotRes.error) {
      throw new Error(`Spot-check waline_select failed: ${spotRes.error.message}`);
    }
    const rows = Array.isArray(spotRes.data) && Array.isArray(spotRes.data[0]) ? spotRes.data[0] : spotRes.data;
    assert.equal(rows?.[0]?.id, sampleComment.id, 'Spot-check comment ID mismatch');
    assert.equal(rows?.[0]?.url, sampleComment.url, 'Spot-check comment url mismatch');
    assert.equal(rows?.[0]?.status, sampleComment.status, 'Spot-check comment status mismatch');
  }

  return report;
}

async function main() {
  loadEnvLocal();
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const rawData = opts.fromJson ? loadFromJson(opts.fromJson) : await loadFromNeon();
  const { prepared, skippedSmoke } = prepareSourceData(rawData, { includeSmoke: opts.includeSmoke });
  const { summary } = summarizeSource(prepared, skippedSmoke);

  console.log('Source summary:', JSON.stringify({ summary, skippedSmoke }, null, 2));

  if (opts.dryRun) {
    console.log('Dry run complete (no database writes performed).');
    return;
  }

  const db = getMakersPgClient(process.env);

  if (opts.verifyOnly) {
    const verification = await verifyRemote(db, prepared, summary);
    console.log('Verification passed:', JSON.stringify(verification, null, 2));
    return;
  }

  for (const spec of TABLE_SPECS) {
    const rows = prepared[spec.key];
    for (let i = 0; i < rows.length; i += opts.batchSize) {
      const batch = rows.slice(i, i + opts.batchSize);
      const res = await db.from(spec.pgTable).upsert(batch).select('id');
      if (res.error) {
        throw new Error(`Upsert ${spec.pgTable} batch [${i}..${i + batch.length - 1}] failed: ${res.error.message}`);
      }
    }
    console.log(`[UPSERT] ${spec.pgTable}: ${rows.length} rows synced.`);
  }

  const seqRes = await db.rpc('waline_sync_sequences');
  if (seqRes.error) {
    throw new Error(`RPC waline_sync_sequences failed: ${seqRes.error.message}`);
  }
  const syncedSeqs = Array.isArray(seqRes.data) ? seqRes.data[0] : seqRes.data;
  console.log('[SEQUENCES] Synced:', JSON.stringify(syncedSeqs));

  const verification = await verifyRemote(db, prepared, summary);
  console.log('[VERIFY] Remote matches source:', JSON.stringify(verification, null, 2));
  console.log('MIGRATION COMPLETE.');
}

main().catch((err) => {
  console.error('Migration failed:', err?.message || err);
  process.exitCode = 1;
});
