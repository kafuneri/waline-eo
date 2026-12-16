import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const ROOT_DIR = process.cwd();
const BUILT_DIR = path.join(ROOT_DIR, '.edgeone', 'cloud-functions', 'api-node');
const ASSETS_DIR = path.join(ROOT_DIR, '.edgeone', 'assets');

function parseArgs(argv) {
  const opts = { skipBuild: false, help: false };
  for (const arg of argv) {
    if (arg === '--skip-build') opts.skipBuild = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

function printHelp() {
  console.log(`Usage: node scripts/test-local.mjs [options]

Options:
  --skip-build   Skip prune/validate/makers build and audit existing .edgeone/ output
  -h, --help     Show this help message`);
}

function runCmd(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    cwd: opts.cwd || ROOT_DIR,
    env: { ...process.env, PAGES_SOURCE: 'skills', ...opts.env },
    encoding: 'utf8',
    stdio: opts.stdio || 'pipe',
  });
}

async function runStep(title, fn) {
  const t0 = performance.now();
  try {
    const detail = await fn();
    const ms = Math.round(performance.now() - t0);
    console.log(`[PASS] ${title} (${ms} ms)${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    const ms = Math.round(performance.now() - t0);
    console.error(`[FAIL] ${title} (${ms} ms): ${err?.message || err}`);
    if (err?.stdout) console.error('--- stdout ---\n' + String(err.stdout).trim());
    if (err?.stderr) console.error('--- stderr ---\n' + String(err.stderr).trim());
    throw err;
  }
}

function walkStats(baseDir) {
  let totalBytes = 0;
  let fileCount = 0;
  let symlinkCount = 0;
  let maxFile = { path: '', size: 0 };

  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        symlinkCount += 1;
      } else if (ent.isDirectory()) {
        walk(fullPath);
      } else if (ent.isFile()) {
        fileCount += 1;
        const size = fs.statSync(fullPath).size;
        totalBytes += size;
        if (size > maxFile.size) {
          maxFile = { path: path.relative(baseDir, fullPath), size };
        }
      }
    }
  }

  walk(baseDir);
  return { totalBytes, fileCount, symlinkCount, maxFile };
}

const SMOKE_SUBPROCESS_CODE = `
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

// Simulate EdgeOne SCF Node.js v20.19.3 (V8 11.3) missing Node 22+ APIs
delete Promise.withResolvers;
delete Object.groupBy;

const { default: app } = await import('./cloud-functions/[[default]].js');
const { installOAuthManifestCache } = await import('./cloud-functions/_lib/compat.js');
const { avatarUrl, postSave } = await import('./cloud-functions/_lib/hooks.js');

const fetchAfterFirst = globalThis.fetch;
installOAuthManifestCache();
assert.equal(globalThis.fetch, fetchAfterFirst, 'installOAuthManifestCache must be idempotent');

const oauthRes1 = await fetch('https://oauth.lithub.cc');
const oauthRes2 = await fetch('https://oauth.lithub.cc/');
assert.equal(oauthRes1.status, 200);
assert.equal(oauthRes2.status, 200);
assert.equal(oauthRes1.headers.get('x-waline-eo-oauth-cache'), 'static');
assert.equal(oauthRes2.headers.get('x-waline-eo-oauth-cache'), 'static');
const oauthJson = await oauthRes1.json();
assert.ok(Array.isArray(oauthJson.services) && oauthJson.services.some((s) => s.name === 'github'));

let activeApp = app;

assert.equal(typeof Promise.withResolvers, 'function', 'Promise.withResolvers polyfill missing');
assert.equal(typeof Object.groupBy, 'function', 'Object.groupBy polyfill missing');

const wr = Promise.withResolvers();
wr.resolve('ok');
assert.equal(await wr.promise, 'ok');
const grouped = Object.groupBy(['a', 'bb', 'c'], (x) => x.length);
assert.deepEqual({ ...grouped }, { '1': ['a', 'c'], '2': ['bb'] });

const server = http.createServer((req, res) => {
  req.context = {
    clientIp: '114.114.114.114',
    env: {
      POSTGRES_DATABASE: 'smoke_db',
      POSTGRES_HOST: '127.0.0.1',
      POSTGRES_PASSWORD: 'smoke_password',
      SITE_NAME: 'ChinoBlog',
      SITE_URL: 'https://blog.kafuchino.top',
      AUTHOR_EMAIL: 'author@example.com',
      DISABLE_REGION: 'false',
      MARKDOWN_TEX: 'katex',
    },
  };
  activeApp(req, res);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = \`http://127.0.0.1:\${port}\`;

try {
  const resRoot = await fetch(\`\${baseUrl}/\`);
  assert.equal(resRoot.status, 200);
  const walineVersion = resRoot.headers.get('x-waline-version');
  const htmlRoot = await resRoot.text();
  assert.ok(walineVersion, 'x-waline-version header missing');
  assert.ok(htmlRoot.includes('@waline/server'), 'root HTML missing @waline/server');

  const resUi = await fetch(\`\${baseUrl}/ui\`, {
    headers: {
      'eo-pages-host': 'waline-eo-test.edgeone.run',
      'X-Forwarded-For': '1.2.3.4',
    },
  });
  assert.equal(resUi.status, 200);
  const htmlUi = await resUi.text();
  assert.ok(htmlUi.includes("window.serverURL = 'https://waline-eo-test.edgeone.run/api/'"), '/ui serverURL mismatch');
  assert.ok(htmlUi.includes('window.SITE_NAME = "ChinoBlog"'), '/ui SITE_NAME mismatch');

  // Simulate EdgeOne per-request entrypoint re-evaluation: middleware count must stay constant (13)
  assert.equal(globalThis.think.app.middleware.length, 13, 'unexpected initial ThinkJS middleware count');
  for (const reloadIdx of [1, 2, 3]) {
    const reloaded = await import(\`./cloud-functions/[[default]].js?reload=\${reloadIdx}\`);
    activeApp = reloaded.default;
    const tReload = performance.now();
    const resReload = await fetch(\`\${baseUrl}/\`);
    await resReload.text();
    assert.equal(resReload.status, 200);
    assert.equal(
      globalThis.think.app.middleware.length,
      13,
      \`ThinkJS middleware grew after reload #\${reloadIdx}\`,
    );
    assert.ok(performance.now() - tReload < 1000, \`Reload #\${reloadIdx} GET / too slow\`);
  }

  const t404 = performance.now();
  const res404 = await fetch(\`\${baseUrl}/nonexistent-404-check\`);
  await res404.text();
  assert.equal(res404.status, 404);
  assert.ok(performance.now() - t404 < 500, '404 route took too long');

  const origLog = console.log;
  const logged = [];
  console.log = (...args) => logged.push(args.map(String).join(' '));
  let v4, mappedV4, v6Public, v6Loop;
  try {
    v4 = await globalThis.think.ip2region('114.114.114.114', { depth: 1 });
    mappedV4 = await globalThis.think.ip2region('::ffff:114.114.114.114', { depth: 1 });
    v6Public = await globalThis.think.ip2region('240e:100::1', { depth: 1 });
    v6Loop = await globalThis.think.ip2region('::1', { depth: 1 });
  } finally {
    console.log = origLog;
  }
  assert.equal(logged.length, 0, \`unexpected ip2region console logs: \${logged.join('; ')}\`);
  assert.ok(v4.length > 0 && v4 !== '内网IP', \`unexpected IPv4 region: \${v4}\`);
  assert.equal(mappedV4, v4);
  assert.equal(v6Public, '');
  assert.equal(v6Loop, '');

  const req = createRequire(import.meta.url);
  const { getMarkdownParser } = req('@waline/vercel/src/service/markdown/index.js');
  const parseMd = await getMarkdownParser({ plugin: { tex: 'katex' } });
  const rendered = parseMd('$E=mc^2$ <script>alert(1)</script>');
  assert.ok(rendered.includes('<math'), 'KaTeX MathML missing');
  assert.ok(!rendered.includes('<script'), 'XSS script tag not stripped');

  assert.equal(await avatarUrl({ mail: '123456@qq.com' }), 'https://q1.qlogo.cn/headimg_dl?dst_uin=123456&spec=4');
  assert.equal(await avatarUrl({ mail: ' 123456@QQ.COM ' }), 'https://q1.qlogo.cn/headimg_dl?dst_uin=123456&spec=4');
  assert.equal(await avatarUrl({ mail: 'abc12345@qq.com' }), undefined);
  assert.equal(await avatarUrl({ mail: 'user@example.com' }), undefined);

  const received = [];
  const hookServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      received.push({ headers: req.headers, body: JSON.parse(body) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
  const hookPort = hookServer.address().port;
  process.env.WEBHOOK_URL = \`http://127.0.0.1:\${hookPort}/official_bot_push\`;
  process.env.WEBHOOK_TOKEN = 'smoke-only-token';
  try {
    await postSave({ nick: 'Author', mail: 'author@example.com', comment: 'hi', url: '/p/1' });
    await postSave({ nick: 'Author', mail: 'AUTHOR@EXAMPLE.COM', comment: 'hi', url: '/p/1' });
    assert.equal(received.length, 0);

    // 1. Default mode: Authorization header + empty prefix + message field
    await postSave({ nick: 'Alice', mail: 'alice@example.com', comment: 'Hello', url: '/p/1', status: 'approved' });
    assert.equal(received.length, 1);
    assert.equal(received[0].headers['authorization'], 'smoke-only-token');
    assert.equal(received[0].headers['xapitoken'], undefined);
    assert.ok(received[0].body.message.includes('ChinoBlog 有新评论啦'));

    // 2. Reply notification in default mode
    await postSave({ nick: 'Bob', mail: 'bob@example.com', comment: 'Reply', url: '/p/1', status: 'waiting' }, { nick: 'Alice' });
    assert.equal(received.length, 2);
    assert.ok(received[1].body.message.includes('ChinoBlog 有新回复啦'));

    // 3. Spam notification + explicit Nginx Lua mode (xapitoken + none prefix + message)
    process.env.WEBHOOK_TOKEN_HEADER = 'xapitoken';
    process.env.WEBHOOK_TOKEN_PREFIX = 'none';
    process.env.WEBHOOK_BODY_FIELD = 'message';
    await postSave({ nick: 'Spammer', mail: 'spam@example.com', comment: 'Buy now', url: '/p/1', status: 'spam' });
    assert.equal(received.length, 3);
    assert.equal(received[2].headers['xapitoken'], 'smoke-only-token');
    assert.equal(received[2].headers['authorization'], undefined);
    assert.ok(received[2].body.message.includes('状态: spam'));

    // 4. Bearer + custom body field mode
    process.env.WEBHOOK_TOKEN_HEADER = 'Authorization';
    process.env.WEBHOOK_TOKEN_PREFIX = 'Bearer';
    process.env.WEBHOOK_BODY_FIELD = 'content';
    await postSave({ nick: 'BearerUser', mail: 'bearer@example.com', comment: 'Custom field check', url: '/p/2', status: 'approved' });
    assert.equal(received.length, 4);
    assert.equal(received[3].headers['authorization'], 'Bearer smoke-only-token');
    assert.ok(received[3].body.content.includes('Custom field check'));

    // 5. Tokenless mode + base64 sanitization + truncation + trailing slash dedup
    delete process.env.WEBHOOK_TOKEN;
    delete process.env.WEBHOOK_TOKEN_HEADER;
    delete process.env.WEBHOOK_TOKEN_PREFIX;
    delete process.env.WEBHOOK_BODY_FIELD;

    const origSiteUrl = process.env.SITE_URL;
    process.env.SITE_URL = 'https://blog.kafuchino.top/';
    const longText = 'A'.repeat(600);
    await postSave({
      nick: 'ImgUser',
      mail: 'img@example.com',
      comment: 'Text ![](data:image/png;base64,iVBORw0KGgoAAA==) and <img src="data:image/jpeg;base64,/9j/4AAQ==" alt="pic"> end',
      url: '/p/base64',
      status: 'approved',
    });
    await postSave({
      nick: 'LongUser',
      mail: 'long@example.com',
      comment: longText,
      url: '/p/long',
      status: 'approved',
    });
    process.env.SITE_URL = origSiteUrl;

    assert.equal(received[4].headers['authorization'], undefined);
    assert.equal(received[4].headers['xapitoken'], undefined);
    const imgMsg = received[4].body.message;
    assert.ok(!imgMsg.includes('data:image/'), 'Base64 URI leaked into webhook preview');
    assert.ok(imgMsg.includes('[图片]'), 'Missing [图片] placeholder in webhook preview');
    assert.ok(imgMsg.includes('https://blog.kafuchino.top/p/base64'), 'Double slash in webhook URL');
    assert.ok(!imgMsg.includes('top//p/'), 'Unexpected double slash in webhook URL');

    const longMsg = received[5].body.message;
    assert.ok(longMsg.includes('A'.repeat(500) + '...'), 'Long webhook preview was not truncated cleanly');
    assert.ok(!longMsg.includes('A'.repeat(501)), 'Long webhook preview exceeded max length');

    await postSave({ comment: 'Anon check', url: '/p/anon' });
    const anonMsg = received[6].body.message;
    assert.ok(anonMsg.includes('匿名 评论道:'), 'Missing anonymous nick fallback in webhook preview');
    assert.ok(anonMsg.includes('邮箱: (未填)'), 'Missing empty email fallback in webhook preview');
    assert.ok(!anonMsg.includes('undefined'), 'Unexpected undefined literal in webhook preview');
  } finally {
    delete process.env.WEBHOOK_URL;
    delete process.env.WEBHOOK_TOKEN;
    delete process.env.WEBHOOK_TOKEN_HEADER;
    delete process.env.WEBHOOK_TOKEN_PREFIX;
    delete process.env.WEBHOOK_BODY_FIELD;
    await new Promise((resolve) => hookServer.close(resolve));
  }

  console.log(JSON.stringify({ walineVersion, v4, mappedV4 }));
} finally {
  await new Promise((resolve) => server.close(resolve));
}
`;

const SQL_FILES = [
  'db/01-waline-schema.sql',
  'db/02-waline-rpcs-query.sql',
  'db/03-waline-rpcs-mutate.sql',
];

const MAKERS_PG_SUBPROCESS_CODE = `
import assert from 'node:assert/strict';
import http from 'node:http';

delete Promise.withResolvers;
delete Object.groupBy;

const {
  createMakersPgModelFactory,
  fromPgTimestamp,
  mapRowIn,
  normalizeWhere,
  toUtcTimestamp,
} = await import('./cloud-functions/_lib/makers-pg-storage.js');

assert.equal(fromPgTimestamp('2025-05-10T10:26:35'), '2025-05-10T10:26:35.000Z');
assert.equal(fromPgTimestamp('2025-05-10 10:26:35'), '2025-05-10T10:26:35.000Z');
assert.equal(toUtcTimestamp(new Date('2025-05-10T10:26:35.000Z')), '2025-05-10 10:26:35');

assert.equal(mapRowIn('wl_comment', { sticky: true }, { isInsert: true }).sticky, 1);
assert.equal(mapRowIn('wl_comment', { sticky: false }, { isInsert: true }).sticky, null);
assert.equal(mapRowIn('wl_comment', { sticky: 0 }, { isInsert: true }).sticky, null);
assert.equal(mapRowIn('wl_comment', { sticky: '0' }, { isInsert: true }).sticky, null);
assert.equal(mapRowIn('wl_comment', { sticky: '2' }, { isInsert: true }).sticky, 2);

const userRowIn = mapRowIn(
  'wl_users',
  { email: null, display_name: null, password: null, type: null },
  { isInsert: true },
);
assert.equal(userRowIn.email, '');
assert.equal(userRowIn.display_name, '');
assert.equal(userRowIn.password, '');
assert.equal(userRowIn.type, '');

const commentNullIn = mapRowIn('wl_comment', { status: null, insertedAt: null }, { isInsert: true });
assert.equal(commentNullIn.status, '');
assert.match(commentNullIn.insertedat, /^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}$/);

const nw = normalizeWhere({
  rid: undefined,
  insertedAt: ['>', new Date('2025-05-10T10:26:35.000Z')],
  _complex: { _logic: 'or', status: ['NOT IN', ['waiting', 'spam']], user_id: 1 },
});
assert.equal(nw.rid, null);
assert.deepEqual(nw.insertedAt, ['>', '2025-05-10 10:26:35']);
assert.equal(nw._complex._logic, 'or');

const rpcCalls = [];
const restCalls = [];
const mockComments = [
  {
    id: 10,
    user_id: 1,
    comment: 'Root **hi**',
    insertedat: '2025-05-10T10:26:35',
    ip: '114.114.114.114',
    link: null,
    mail: '10001@qq.com',
    nick: 'Tester',
    pid: null,
    rid: null,
    sticky: 1,
    status: 'approved',
    like: 3,
    ua: 'Mozilla/5.0',
    url: '/',
    createdat: '2025-05-10T10:26:35',
    updatedat: '2025-05-10T10:26:35',
  },
];
const mockUsers = [
  {
    id: 1,
    display_name: 'Admin',
    email: 'admin@example.com',
    password: 'hash',
    type: 'administrator',
    label: 'Owner',
    url: 'https://blog.kafuchino.top',
    avatar: null,
    createdat: '2025-04-17T03:05:50',
    updatedat: '2025-04-17T03:05:50',
  },
];
const mockCounters = [
  {
    id: 1,
    url: '/p/1',
    time: 5,
    createdat: '2025-04-07T07:16:04',
    updatedat: '2025-07-26T05:17:08',
  },
];
let mockCounterTime = 5;

const mockPg = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    const body = raw ? JSON.parse(raw) : undefined;
    res.setHeader('Content-Type', 'application/json');

    if (parsedUrl.pathname.startsWith('/rest/v1/rpc/')) {
      const fn = parsedUrl.pathname.slice('/rest/v1/rpc/'.length);
      rpcCalls.push({ fn, body });

      if (fn === 'waline_select') {
        if (body.p_table === 'wl_comment') {
          if (
            body.p_where?.rid?.[0] === 'IN' ||
            body.p_where?.comment !== undefined ||
            body.p_where?.ip !== undefined ||
            body.p_where?.url === '/p/new'
          ) {
            res.end(JSON.stringify([]));
            return;
          }
          res.end(JSON.stringify(mockComments));
          return;
        }
        if (body.p_table === 'wl_users') {
          res.end(JSON.stringify(mockUsers));
          return;
        }
        if (body.p_table === 'wl_counter') {
          res.end(JSON.stringify(mockCounters));
          return;
        }
        res.end(JSON.stringify([]));
        return;
      }

      if (fn === 'waline_count') {
        if (Array.isArray(body.p_group) && body.p_group.length > 0) {
          res.end(JSON.stringify([{ user_id: 1, mail: '10001@qq.com', count: 1 }]));
          return;
        }
        res.end(JSON.stringify(1));
        return;
      }

      if (fn === 'waline_delete') {
        res.end(JSON.stringify({ deleted: 1 }));
        return;
      }

      if (fn === 'waline_counter_change') {
        mockCounterTime += body.p_action === 'desc' ? -1 : 1;
        res.end(JSON.stringify(mockCounterTime));
        return;
      }

      if (fn === 'waline_comment_adjust_like') {
        const updated = { ...mockComments[0], like: (mockComments[0].like || 0) + (body.p_delta || 0) };
        res.end(JSON.stringify(updated));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ message: 'unknown rpc', code: 'PGRST202' }));
      return;
    }

    const table = parsedUrl.pathname.slice('/rest/v1/'.length);
    restCalls.push({ method: req.method, table, query: parsedUrl.search, body });

    if (req.method === 'GET' && table === 'wl_counter') {
      res.end(JSON.stringify([{ id: 1 }]));
      return;
    }

    if (req.method === 'POST') {
      res.end(
        JSON.stringify([
          {
            id: 99,
            user_id: null,
            pid: null,
            rid: null,
            sticky: null,
            link: null,
            like: null,
            ...body,
          },
        ]),
      );
      return;
    }

    if (req.method === 'PATCH') {
      const baseRow = table === 'wl_counter' ? mockCounters[0] : mockComments[0];
      res.end(JSON.stringify([{ ...baseRow, ...body }]));
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ message: 'not found' }));
  });
});

await new Promise((resolve) => mockPg.listen(0, '127.0.0.1', resolve));
const mockPort = mockPg.address().port;
const mockPgUrl = \`http://127.0.0.1:\${mockPort}/rest/v1\`;

try {
  const modelFactory = createMakersPgModelFactory({
    WALINE_PG_URL: mockPgUrl,
    WALINE_PG_SECRET_KEY: 'sk_smoke_only',
  });
  const commentModel = modelFactory('Comment');
  const counterModel = modelFactory('Counter');

  const selected = await commentModel.select(
    { url: '/', rid: undefined, _complex: { _logic: 'or', status: ['NOT IN', ['waiting', 'spam']], user_id: 1 } },
    {
      order: [
        { field: 'sticky', direction: 'desc', nulls: 'last' },
        { field: 'popularity', direction: 'desc', nulls: 'last' },
      ],
      limit: 10,
      offset: 0,
    },
  );
  assert.equal(selected.length, 1);
  assert.equal(selected[0].objectId, 10);
  assert.equal(selected[0].insertedAt, '2025-05-10T10:26:35.000Z');
  assert.equal('rid' in selected[0], false, 'Root comment select() should omit null rid');
  assert.equal('pid' in selected[0], false, 'Root comment select() should omit null pid');
  assert.equal('link' in selected[0], false, 'Nullable null columns should be omitted');
  assert.equal(await commentModel.count({ url: '/' }), 1);

  const grouped = await commentModel.count({}, { group: ['user_id', 'mail'] });
  assert.deepEqual(grouped, [{ user_id: 1, mail: '10001@qq.com', count: 1 }]);

  const added = await commentModel.add({ comment: 'Hello', url: '/p/1', user_id: '1', pid: '' });
  assert.equal(added.objectId, 99);
  assert.equal('rid' in added, false, 'Root comment add() should omit null rid for @waline/client unshift');
  assert.equal('pid' in added, false, 'Root comment add() should omit null pid');
  assert.equal(restCalls.at(-1).body.user_id, 1);
  assert.equal(restCalls.at(-1).body.pid, null);

  const replyAdded = await commentModel.add({ comment: 'Reply', url: '/p/1', pid: 10, rid: 10 });
  assert.equal(replyAdded.rid, 10);
  assert.equal(replyAdded.pid, 10);

  const updated = await commentModel.update((row) => ({ like: (row.like || 0) + 2 }), { objectId: 10 });
  assert.equal(updated.length, 1);
  assert.equal(updated[0].like, 5);

  const patchCountBefore = restCalls.filter((c) => c.method === 'PATCH').length;
  const noopUpdated = await commentModel.update({ nonexistentField: 'x' }, { objectId: 10 });
  assert.equal(noopUpdated.length, 1);
  const patchCountAfter = restCalls.filter((c) => c.method === 'PATCH').length;
  assert.equal(patchCountAfter, patchCountBefore, 'Expected no PATCH for empty/unknown field update');

  const adjusted = await commentModel.adjustLike(10, 1);
  assert.equal(adjusted.like, 4);

  const deleted = await commentModel.delete({ _complex: { _logic: 'or', objectId: 10, pid: 10, rid: 10 } });
  assert.deepEqual(deleted, { deleted: 1 });

  assert.equal(await counterModel.change({ path: '/p/1', type: 'time', action: 'inc' }), 6);

  rpcCalls.length = 0;
  restCalls.length = 0;
  mockCounterTime = 5;

  const { default: app } = await import('./cloud-functions/[[default]].js');
  const appServer = http.createServer((req, res) => {
    req.context = {
      clientIp: '114.114.114.114',
      env: {
        WALINE_PG_URL: mockPgUrl,
        WALINE_PG_SECRET_KEY: 'sk_smoke_only',
        JWT_TOKEN: 'smoke_jwt_secret_0123456789abcdef',
        SITE_NAME: 'ChinoBlog',
        SITE_URL: 'https://blog.kafuchino.top',
        DISABLE_REGION: 'false',
        MARKDOWN_TEX: 'katex',
        SECURE_DOMAINS: 'blog.kafuchino.top,waline-eo-test.edgeone.run',
      },
    };
    app(req, res);
  });

  await new Promise((resolve) => appServer.listen(0, '127.0.0.1', resolve));
  const appBase = \`http://127.0.0.1:\${appServer.address().port}\`;
  try {
    const resHealth = await fetch(\`\${appBase}/healthz\`);
    assert.equal(resHealth.status, 200);
    assert.ok(String(resHealth.headers.get('cache-control') || '').includes('no-store'));
    const healthJson = await resHealth.json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.storage, 'makers-pg');

    const resBlocked = await fetch(\`\${appBase}/api/comment?path=/&sortBy=like_desc\`);
    await resBlocked.arrayBuffer();
    assert.equal(resBlocked.status, 403, 'Expected 403 without Referer when SECURE_DOMAINS is set');

    const resComments = await fetch(\`\${appBase}/api/comment?path=/&sortBy=like_desc\`, {
      headers: { Referer: 'https://blog.kafuchino.top/' },
    });
    assert.equal(resComments.status, 200);
    const commentsJson = await resComments.json();
    assert.equal(commentsJson.errno, 0);
    assert.equal(commentsJson.data.count, 1);
    assert.equal(commentsJson.data.data[0].objectId, 10);
    assert.equal('rid' in commentsJson.data.data[0], false, 'Root comment response should omit rid');
    assert.equal(
      'ua' in commentsJson.data.data[0],
      false,
      'Anonymous comment response should not expose raw ua',
    );

    const resCreateRoot = await fetch(\`\${appBase}/api/comment\`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Referer: 'https://blog.kafuchino.top/',
      },
      body: JSON.stringify({
        url: '/p/new',
        nick: 'RootUser',
        mail: 'root@example.com',
        comment: 'Root comment check',
      }),
    });
    assert.equal(resCreateRoot.status, 200);
    const createRootJson = await resCreateRoot.json();
    assert.equal(createRootJson.errno, 0);
    assert.equal('rid' in createRootJson.data, false, 'POST root comment must omit rid for immediate client render');
    assert.equal('pid' in createRootJson.data, false, 'POST root comment must omit pid');

    const resCreateReply = await fetch(\`\${appBase}/api/comment\`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Referer: 'https://blog.kafuchino.top/',
      },
      body: JSON.stringify({
        url: '/p/new',
        nick: 'ReplyUser',
        mail: 'reply@example.com',
        pid: 10,
        rid: 10,
        comment: 'Reply comment check',
      }),
    });
    assert.equal(resCreateReply.status, 200);
    const createReplyJson = await resCreateReply.json();
    assert.equal(createReplyJson.errno, 0);
    assert.equal(createReplyJson.data.rid, 10);
    assert.equal(createReplyJson.data.pid, 10);

    const popularityCall = rpcCalls.find(
      (c) => c.fn === 'waline_select' && c.body?.p_order?.some((o) => o.field === 'popularity'),
    );
    assert.ok(popularityCall, 'Expected popularity sort call to waline_select RPC');

    const resArticle = await fetch(\`\${appBase}/api/article\`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Referer: 'https://blog.kafuchino.top/',
      },
      body: JSON.stringify({ path: '/p/1' }),
    });
    assert.equal(resArticle.status, 200);
    const articleJson = await resArticle.json();
    assert.equal(articleJson.errno, 0);
    assert.equal(articleJson.data[0].time, 6);
    assert.ok(
      rpcCalls.some((c) => c.fn === 'waline_counter_change'),
      'Expected counter update via atomic waline_counter_change RPC',
    );

    const resUi = await fetch(\`\${appBase}/ui\`);
    assert.equal(resUi.status, 200);
    const uiHtml = await resUi.text();
    assert.ok(
      uiHtml.includes('window.SECURE_DOMAINS = ["blog.kafuchino.top","waline-eo-test.edgeone.run"];'),
      'window.SECURE_DOMAINS mutated or unexpected after API requests',
    );

    console.log(JSON.stringify({ ok: true, storage: healthJson.storage, time: articleJson.data[0].time }));
  } finally {
    await new Promise((resolve) => appServer.close(resolve));
  }
} finally {
  await new Promise((resolve) => mockPg.close(resolve));
}
`;

const STANDALONE_BOOT_CODE = `
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { installRuntimePolyfills, patchIp2RegionIPv4Only } from '../../../cloud-functions/_lib/compat.js';

delete Promise.withResolvers;
delete Object.groupBy;
installRuntimePolyfills();

process.env.POSTGRES_DATABASE = 'smoke_db';
process.env.POSTGRES_HOST = '127.0.0.1';
process.env.POSTGRES_PASSWORD = 'smoke_password';
process.env.MARKDOWN_TEX = 'katex';

const builtReq = createRequire(import.meta.url);
const pkgPath = builtReq.resolve('./node_modules/@waline/vercel/package.json');
const pkgReq = createRequire(pkgPath);
patchIp2RegionIPv4Only(pkgReq);

const App = builtReq('./node_modules/@waline/vercel/index.js');
const handler = App({ plugins: [] });

const server = http.createServer((req, res) => handler(req, res));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
try {
  const { port } = server.address();
  const res = await fetch(\`http://127.0.0.1:\${port}/\`);
  assert.equal(res.status, 200);
  const v4 = await globalThis.think.ip2region('114.114.114.114', { depth: 1 });
  const v6 = await globalThis.think.ip2region('240e:100::1', { depth: 1 });
  assert.ok(v4.length > 0 && v4 !== '内网IP');
  assert.equal(v6, '');
  console.log(JSON.stringify({ version: res.headers.get('x-waline-version'), v4, jsdom: pkgReq('jsdom/package.json').version }));
} finally {
  await new Promise((resolve) => server.close(resolve));
}
`;

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  console.log('=== Waline-EO Local Automated Tests ===');

  if (!opts.skipBuild) {
    await runStep('Prune dependencies (idempotency & symlink dereference)', () => {
      const out = runCmd(process.execPath, ['scripts/prune-deps.mjs']).trim();
      return out.split('\n').pop();
    });

    await runStep('EdgeOne config validation (edgeone validate)', () => {
      runCmd('edgeone', ['validate']);
    });

    await runStep('Clean & build Cloud Functions (edgeone makers build)', () => {
      // Preserve .edgeone/project.json while resetting build artifacts
      fs.rmSync(BUILT_DIR, { recursive: true, force: true });
      fs.rmSync(ASSETS_DIR, { recursive: true, force: true });
      runCmd('edgeone', ['makers', 'build']);
    });
  } else {
    console.log('[SKIP] Build steps skipped (--skip-build).');
  }

  await runStep('Audit EdgeOne package quotas, versions & assets', () => {
    assert.ok(fs.existsSync(BUILT_DIR), `Missing build output: ${BUILT_DIR}. Run without --skip-build first.`);
    const stats = walkStats(BUILT_DIR);
    const logicalMB = stats.totalBytes / (1024 * 1024);
    const maxFileMB = stats.maxFile.size / (1024 * 1024);

    assert.ok(logicalMB < 128, `Package size ${logicalMB.toFixed(2)} MB exceeds 128 MB limit`);
    assert.ok(stats.fileCount < 20000, `File count ${stats.fileCount} exceeds 20,000 limit`);
    assert.equal(stats.symlinkCount, 0, `Found ${stats.symlinkCount} symlinks in built node_modules`);
    assert.ok(maxFileMB < 25, `Max file ${stats.maxFile.path} (${maxFileMB.toFixed(2)} MB) exceeds 25 MB limit`);

    assert.equal(fs.existsSync(path.join(BUILT_DIR, 'node_modules/ip2region/data/ip2region_v6.xdb')), false, 'ip2region_v6.xdb should be absent');
    assert.equal(fs.existsSync(path.join(BUILT_DIR, 'node_modules/ip2region/data/ip2region_v4.xdb')), true, 'ip2region_v4.xdb missing');
    assert.equal(fs.existsSync(path.join(BUILT_DIR, 'node_modules/think-model-postgresql/package.json')), true, 'think-model-postgresql missing');
    assert.equal(fs.existsSync(path.join(BUILT_DIR, 'node_modules/pg/package.json')), true, 'pg missing');
    assert.equal(fs.existsSync(path.join(BUILT_DIR, 'node_modules/express/package.json')), true, 'express missing from built node_modules');
    assert.equal(fs.existsSync(path.join(BUILT_DIR, 'node_modules/@edgeone/makers-pg/package.json')), true, '@edgeone/makers-pg missing from built node_modules');

    const builtEntrySrc = fs.readFileSync(path.join(BUILT_DIR, 'index.mjs'), 'utf8');
    const entryLines = builtEntrySrc.split('\n');
    const modStart = entryLines.findIndex((line) => line.includes('const mod_0 = (() => {'));
    const modEnd = entryLines.findIndex((line, idx) => idx > modStart && line.includes('return stdin_default;'));
    assert.ok(modStart >= 0 && modEnd > modStart, 'Could not locate mod_0 IIFE in built index.mjs');
    const modLines = entryLines.slice(modStart, modEnd + 1);
    const modSource = modLines.join('\n');
    assert.ok(modLines.length < 1500, `Expected mod_0 < 1500 lines after externalizing express, got ${modLines.length}`);
    assert.equal(modSource.includes('require_express'), false, 'Found inlined require_express inside mod_0');
    assert.equal(modSource.includes('mime_db'), false, 'Found inlined mime_db inside mod_0');

    const builtWr = createRequire(path.join(BUILT_DIR, 'node_modules/@waline/vercel/package.json'));
    const jsdomVersion = builtWr('jsdom/package.json').version;
    const undiciVersion = builtWr('undici/package.json').version;
    assert.ok(jsdomVersion.startsWith('29.'), `Expected jsdom 29.x for Node 20.19 compat, got ${jsdomVersion}`);
    assert.ok(undiciVersion.startsWith('7.'), `Expected undici 7.x for Node 20.19 compat, got ${undiciVersion}`);

    const decompressSrc = fs.readFileSync(builtWr.resolve('undici/lib/interceptor/decompress.js'), 'utf8');
    assert.equal(decompressSrc.includes('createZstdDecompress.bind('), false, 'Found unsafe createZstdDecompress.bind()');

    runCmd(process.execPath, ['--check', path.join(BUILT_DIR, 'index.mjs')]);

    assert.equal(fs.existsSync(path.join(ASSETS_DIR, 'robots.txt')), true, 'assets/robots.txt missing');
    assert.equal(fs.existsSync(path.join(ASSETS_DIR, 'favicon.ico')), true, 'assets/favicon.ico missing');
    assert.equal(fs.existsSync(path.join(ASSETS_DIR, 'index.html')), false, 'assets/index.html must not exist');

    return `${logicalMB.toFixed(2)} MB, ${stats.fileCount} files, 0 symlinks, max=${maxFileMB.toFixed(2)} MB, mod_0=${modLines.length} lines, jsdom=${jsdomVersion}, undici=${undiciVersion}`;
  });

  await runStep('Audit Makers PG SQL scripts (size < 10,000, RLS & security)', () => {
    const sizes = [];
    for (const rel of SQL_FILES) {
      const fullPath = path.join(ROOT_DIR, rel);
      assert.equal(fs.existsSync(fullPath), true, `Missing SQL file: ${rel}`);
      const sql = fs.readFileSync(fullPath, 'utf8');
      assert.ok(sql.length < 10000, `${rel} is ${sql.length} chars (>= 10,000 SQL Editor limit)`);
      assert.equal(/(^|\n)\s*(BEGIN|COMMIT|ROLLBACK)\s*;/i.test(sql), false, `${rel} has top-level transaction statement`);
      assert.equal(/\bCREATE\s+EXTENSION\b/i.test(sql), false, `${rel} contains unsupported CREATE EXTENSION`);
      assert.equal(/(^|\n)\s*COPY\s+/i.test(sql), false, `${rel} contains unsupported COPY command`);
      if (rel.includes('schema')) {
        assert.ok(sql.includes('ENABLE ROW LEVEL SECURITY'), `${rel} missing RLS enablement`);
        assert.ok(sql.includes('FROM PUBLIC, anon, authenticated'), `${rel} missing REVOKE ALL lockdown`);
      } else {
        assert.ok(sql.includes('REVOKE ALL ON FUNCTION'), `${rel} missing function REVOKE`);
        assert.ok(sql.includes('TO service_role'), `${rel} missing service_role GRANT`);
      }
      sizes.push(`${path.basename(rel)}=${sql.length}`);
    }
    return sizes.join(', ');
  });

  await runStep('Makers PG storage adapter & /healthz integration test (V8 11.3 sim)', () => {
    const out = runCmd(process.execPath, ['--input-type=module', '-e', MAKERS_PG_SUBPROCESS_CODE]);
    const parsed = JSON.parse(out.trim().split('\n').pop());
    return `storage=${parsed.storage}, counterTime=${parsed.time}`;
  });

  await runStep('V8 11.3 simulation & entrypoint/hooks smoke test', () => {
    const out = runCmd(process.execPath, ['--input-type=module', '-e', SMOKE_SUBPROCESS_CODE]);
    const lastLine = out.trim().split('\n').pop();
    const parsed = JSON.parse(lastLine);
    return `version=${parsed.walineVersion}, ip2region=${parsed.v4}`;
  });

  await runStep('Built api-node standalone boot verification', () => {
    const out = runCmd(process.execPath, ['--input-type=module', '-e', STANDALONE_BOOT_CODE], { cwd: BUILT_DIR });
    const parsed = JSON.parse(out.trim().split('\n').pop());
    return `version=${parsed.version}, jsdom=${parsed.jsdom}, region=${parsed.v4}`;
  });

  console.log('ALL LOCAL TESTS PASSED.');
}

main().catch(() => {
  process.exitCode = 1;
});
