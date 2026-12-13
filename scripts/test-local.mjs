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
const { avatarUrl, postSave } = await import('./cloud-functions/_lib/hooks.js');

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
  app(req, res);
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
    assert.equal(received.length, 0);
    await postSave({ nick: 'Alice', mail: 'alice@example.com', comment: 'Hello', url: '/p/1', status: 'approved' });
    assert.equal(received.length, 1);
    assert.equal(received[0].headers['xapitoken'], 'smoke-only-token');
    assert.ok(received[0].body.message.includes('ChinoBlog 有新评论啦'));
    await postSave({ nick: 'Bob', mail: 'bob@example.com', comment: 'Reply', url: '/p/1', status: 'waiting' }, { nick: 'Alice' });
    assert.equal(received.length, 2);
    assert.ok(received[1].body.message.includes('ChinoBlog 有新回复啦'));
  } finally {
    await new Promise((resolve) => hookServer.close(resolve));
  }

  console.log(JSON.stringify({ walineVersion, v4, mappedV4 }));
} finally {
  await new Promise((resolve) => server.close(resolve));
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

    return `${logicalMB.toFixed(2)} MB, ${stats.fileCount} files, 0 symlinks, max=${maxFileMB.toFixed(2)} MB, jsdom=${jsdomVersion}, undici=${undiciVersion}`;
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
