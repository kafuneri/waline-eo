import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const DEFAULT_PROJECT = 'waline-eo';
const DEFAULT_PREVIEW_SCRIPT = '/opt/compilation/github-project/edgeone-makers-docs/eo-preview.py';

function parseArgs(argv) {
  const opts = {
    url: process.env.WALINE_LIVE_URL || '',
    project: process.env.EO_PROJECT || DEFAULT_PROJECT,
    previewScript: process.env.EO_PREVIEW_SCRIPT || DEFAULT_PREVIEW_SCRIPT,
    referer: process.env.WALINE_REFERER || '',
    expectSecureDomains: false,
    expectStorage: process.env.WALINE_EXPECT_STORAGE || '',
    runs: 5,
    write: false,
    keep: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--url') opts.url = argv[++i] || '';
    else if (arg === '--project') opts.project = argv[++i] || '';
    else if (arg === '--preview-script') opts.previewScript = argv[++i] || '';
    else if (arg === '--referer') opts.referer = argv[++i] || '';
    else if (arg === '--expect-secure-domains') opts.expectSecureDomains = true;
    else if (arg === '--expect-storage') opts.expectStorage = argv[++i] || '';
    else if (arg === '--runs') opts.runs = Number(argv[++i]);
    else if (arg === '--write') opts.write = true;
    else if (arg === '--keep') opts.keep = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }

  if (opts.expectStorage && !['makers-pg', 'neon'].includes(opts.expectStorage)) {
    throw new Error(`Invalid --expect-storage: ${opts.expectStorage} (expected makers-pg or neon)`);
  }

  if (!Number.isInteger(opts.runs) || opts.runs < 1 || opts.runs > 50) {
    throw new Error(`Invalid --runs value: ${opts.runs} (expected integer 1..50)`);
  }
  if (opts.expectSecureDomains && !opts.referer) {
    throw new Error('--expect-secure-domains requires --referer <allowed-origin-url>');
  }

  return opts;
}

function printHelp() {
  console.log(`Usage: node scripts/test-live.mjs [options]

Options:
  --url <url>                Target URL or signed preview URL (defaults to eo-preview.py output)
  --project <name>           EdgeOne project name for eo-preview.py (default: ${DEFAULT_PROJECT})
  --preview-script <path>    Path to eo-preview.py (default: ${DEFAULT_PREVIEW_SCRIPT})
  --referer <url>            Optional Referer header sent on /api/* requests
  --expect-secure-domains    Assert missing Referer returns 403 and --referer returns 200
  --expect-storage <mode>    Assert /healthz reports storage=makers-pg or neon
  --runs <N>                 Warm latency benchmark iterations (default: 5)
  --write                    Run POST + KaTeX comment test (uses WALINE_ADMIN_EMAIL & WALINE_ADMIN_PASSWORD,
                             or guest mode when combined with --keep; optional WALINE_TEST_MAIL/NICK/PATH)
  --keep                     Keep the comment created by --write instead of deleting it (for /ui review)
  -h, --help                 Show this help message

Examples:
  npm run test:live
  npm run test:live -- --url https://waline.example.com --referer https://blog.example.com/ --expect-secure-domains
  npm run test:live -- --write --keep
  WALINE_ADMIN_EMAIL=... WALINE_ADMIN_PASSWORD=... npm run test:live -- --write`);
}

function resolveTargetUrl(opts) {
  if (opts.url) return opts.url;
  const rawJson = execFileSync('python3', [opts.previewScript, opts.project, '--json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const parsed = JSON.parse(rawJson);
  assert.ok(parsed?.preview_url, 'eo-preview.py returned empty preview_url');
  return parsed.preview_url;
}

async function resolveAuthCookie(rawTarget) {
  const parsed = new URL(rawTarget);
  const eoToken = parsed.searchParams.get('eo_token');
  const eoTime = parsed.searchParams.get('eo_time');
  if (!eoToken || !eoTime) {
    return { origin: parsed.origin, cookieHeader: '' };
  }

  const res = await fetch(rawTarget, {
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
  });
  await res.arrayBuffer();

  const cookiePairs = new Map();
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const item of setCookies) {
    const firstPart = item.split(';', 1)[0];
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx > 0) {
      cookiePairs.set(firstPart.slice(0, eqIdx).trim(), firstPart.slice(eqIdx + 1).trim());
    }
  }
  if (!cookiePairs.has('eo_token')) cookiePairs.set('eo_token', eoToken);
  if (!cookiePairs.has('eo_time')) cookiePairs.set('eo_time', eoTime);

  const cookieHeader = [...cookiePairs.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  return { origin: parsed.origin, cookieHeader };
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
    throw err;
  }
}

async function request(origin, cookieHeader, reqPath, init = {}) {
  const headers = new Headers(init.headers || {});
  if (cookieHeader) headers.set('Cookie', cookieHeader);
  return fetch(`${origin}${reqPath}`, {
    ...init,
    headers,
    signal: init.signal || AbortSignal.timeout(15000),
  });
}

function summarizeLatencies(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const min = sorted[0];
  const max = sorted[sorted.length - 1];
  const p50 = sorted[Math.floor((sorted.length - 1) / 2)];
  const avg = sorted.reduce((acc, v) => acc + v, 0) / sorted.length;
  return {
    min: Math.round(min),
    p50: Math.round(p50),
    avg: Math.round(avg),
    max: Math.round(max),
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  console.log('=== Waline-EO Live Automated Tests ===');
  const rawTarget = resolveTargetUrl(opts);
  console.log(`Target URL: ${rawTarget}`);

  const { origin, cookieHeader } = await resolveAuthCookie(rawTarget);
  const apiHeaders = opts.referer ? { Referer: opts.referer } : {};
  let sampleUrl = '/';

  await runStep('GET / (Waline entry page & version header)', async () => {
    const res = await request(origin, cookieHeader, '/');
    const html = await res.text();
    assert.equal(res.status, 200, `expected 200, got ${res.status}`);
    const version = res.headers.get('x-waline-version');
    assert.ok(version, 'missing x-waline-version header');
    assert.ok(html.includes('@waline/server'), 'body missing @waline/server');
    return `version=${version}`;
  });

  await runStep('GET /healthz (healthcheck & keepalive endpoint)', async () => {
    const res = await request(origin, cookieHeader, '/healthz');
    const json = await res.json();
    assert.equal(res.status, 200, `expected 200, got ${res.status} (${json?.error || ''})`);
    assert.equal(json.ok, true);
    assert.ok(String(res.headers.get('cache-control') || '').includes('no-store'), 'missing no-store Cache-Control');
    if (opts.expectStorage) {
      assert.equal(json.storage, opts.expectStorage, `expected storage=${opts.expectStorage}, got ${json.storage}`);
    }
    return `storage=${json.storage}${json.dbLatencyMs != null ? `, dbLatency=${json.dbLatencyMs}ms` : ''}`;
  });

  await runStep('HEAD /healthz (empty body & no-store)', async () => {
    const res = await request(origin, cookieHeader, '/healthz', { method: 'HEAD' });
    const text = await res.text();
    assert.equal(res.status, 200, `expected 200, got ${res.status}`);
    assert.equal(text.length, 0, 'HEAD /healthz should return empty body');
    assert.ok(String(res.headers.get('cache-control') || '').includes('no-store'), 'missing no-store Cache-Control');
    return 'status=200, body=0 bytes';
  });

  await runStep('GET /robots.txt (static asset)', async () => {
    const res = await request(origin, cookieHeader, '/robots.txt');
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.ok(text.includes('Disallow: /'), 'unexpected robots.txt content');
    return `${text.length} bytes`;
  });

  await runStep('GET /favicon.ico (static asset)', async () => {
    const res = await request(origin, cookieHeader, '/favicon.ico');
    const buf = await res.arrayBuffer();
    assert.equal(res.status, 200);
    assert.ok(buf.byteLength > 0, 'favicon.ico is empty');
    return `${buf.byteLength} bytes`;
  });

  await runStep('GET /ui (Admin dashboard serverURL & site config)', async () => {
    const res = await request(origin, cookieHeader, '/ui');
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.ok(html.includes(`window.serverURL = '${origin}/api/'`), `/ui serverURL mismatch for ${origin}`);
    assert.ok(html.includes('window.SITE_NAME = '), '/ui missing window.SITE_NAME');
    return `serverURL=${origin}/api/`;
  });

  if (opts.expectSecureDomains) {
    await runStep('SECURE_DOMAINS check (403 without Referer, 200 with Referer)', async () => {
      const blocked = await request(origin, cookieHeader, '/api/comment?type=recent&count=1');
      await blocked.arrayBuffer();
      assert.equal(blocked.status, 403, `expected 403 without Referer, got ${blocked.status}`);

      const allowed = await request(origin, cookieHeader, '/api/comment?type=recent&count=1', {
        headers: { Referer: opts.referer },
      });
      const data = await allowed.json();
      assert.equal(allowed.status, 200, `expected 200 with Referer, got ${allowed.status}`);
      assert.equal(data.errno, 0);

      const uiRes = await request(origin, cookieHeader, '/ui');
      const uiHtml = await uiRes.text();
      assert.equal(uiRes.status, 200);
      const sdMatch = /window\.SECURE_DOMAINS = ([^\n;]+)/.exec(uiHtml);
      assert.ok(sdMatch, '/ui missing window.SECURE_DOMAINS');
      const sdList = JSON.parse(sdMatch[1]);
      assert.ok(Array.isArray(sdList) && sdList.length > 0, 'window.SECURE_DOMAINS should be a non-empty array');
      assert.equal(sdList.includes('localhost') || sdList.includes('127.0.0.1'), false, `SECURE_DOMAINS leaked localhost/127.0.0.1: ${JSON.stringify(sdList)}`);
      assert.equal(new Set(sdList).size, sdList.length, `SECURE_DOMAINS contains duplicates: ${JSON.stringify(sdList)}`);
      return `blocked=403, allowed=200, domains=${JSON.stringify(sdList)}`;
    });
  }

  await runStep('GET /api/comment?type=recent&count=5 (DB & ip2region)', async () => {
    const res = await request(origin, cookieHeader, '/api/comment?type=recent&count=5', {
      headers: apiHeaders,
    });
    const json = await res.json();
    assert.equal(res.status, 200, `expected 200, got ${res.status} (${json?.errmsg || ''})`);
    assert.equal(json.errno, 0, `unexpected errno: ${json.errno}`);
    assert.ok(Array.isArray(json.data), 'expected data array');
    if (json.data.length > 0) {
      assert.equal('ua' in json.data[0], false, 'Anonymous comment should not expose raw ua');
    }
    if (json.data[0]?.url) sampleUrl = json.data[0].url;
    const regions = [...new Set(json.data.map((item) => item?.addr).filter(Boolean))].slice(0, 5);
    return `count=${json.data.length}, regions=[${regions.join(', ')}]`;
  });

  await runStep(`GET /api/comment?path=${sampleUrl}&pageSize=5 (list query)`, async () => {
    const q = new URLSearchParams({ path: sampleUrl, pageSize: '5' }).toString();
    const res = await request(origin, cookieHeader, `/api/comment?${q}`, {
      headers: apiHeaders,
    });
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.errno, 0);
    assert.equal(typeof json.data?.count, 'number');
    assert.ok(Array.isArray(json.data?.data));
    for (const root of json.data.data) {
      assert.equal('rid' in root, false, `Root comment #${root.objectId} unexpectedly includes rid`);
      assert.equal('pid' in root, false, `Root comment #${root.objectId} unexpectedly includes pid`);
    }
    return `total=${json.data.count}, pageItems=${json.data.data.length}`;
  });

  await runStep(`GET /api/comment?path=${sampleUrl}&sortBy=like_desc (popularity sort)`, async () => {
    const q = new URLSearchParams({ path: sampleUrl, sortBy: 'like_desc', pageSize: '5' }).toString();
    const res = await request(origin, cookieHeader, `/api/comment?${q}`, {
      headers: apiHeaders,
    });
    const json = await res.json();
    assert.equal(res.status, 200, `expected 200, got ${res.status} (${json?.errmsg || ''})`);
    assert.equal(json.errno, 0, `unexpected errno: ${json.errno}`);
    assert.ok(Array.isArray(json.data?.data), 'expected data.data array');
    return `pageItems=${json.data.data.length}`;
  });

  await runStep(`GET /api/article?path=${sampleUrl} (counter query)`, async () => {
    const q = new URLSearchParams({ path: sampleUrl }).toString();
    const res = await request(origin, cookieHeader, `/api/article?${q}`, {
      headers: apiHeaders,
    });
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.errno, 0);
    assert.ok(Array.isArray(json.data));
    return `time=${json.data[0]?.time ?? 'n/a'}`;
  });

  await runStep('GET /api/comment?type=count (multi-URL GROUP BY RPC)', async () => {
    const q = new URLSearchParams({ url: `/,${sampleUrl},/__nonexistent_audit__` }).toString();
    const res = await request(origin, cookieHeader, `/api/comment?type=count&${q}`, {
      headers: apiHeaders,
    });
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.errno, 0);
    assert.ok(Array.isArray(json.data) && json.data.length === 3, 'expected 3-element count array');
    assert.ok(json.data.every((n) => typeof n === 'number'), 'expected numeric counts');
    return `counts=${JSON.stringify(json.data)}`;
  });

  await runStep('GET /api/comment/rss?count=3 (RSS feed)', async () => {
    const res = await request(origin, cookieHeader, '/api/comment/rss?count=3', {
      headers: apiHeaders,
    });
    const xml = await res.text();
    assert.equal(res.status, 200);
    assert.ok(String(res.headers.get('content-type') || '').includes('rss+xml'), 'unexpected RSS content-type');
    assert.ok(xml.includes('<rss'), 'missing <rss root element');
    return `${xml.length} bytes`;
  });

  await runStep('GET /api/user?pageSize=5 (commenter leaderboard)', async () => {
    const res = await request(origin, cookieHeader, '/api/user?pageSize=5', {
      headers: apiHeaders,
    });
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.errno, 0);
    assert.ok(Array.isArray(json.data), 'expected user leaderboard array');
    return `entries=${json.data.length}`;
  });

  await runStep('PUT /api/comment/abc (invalid ID resilience, no 500)', async () => {
    const res = await request(origin, cookieHeader, '/api/comment/abc', {
      method: 'PUT',
      headers: { ...apiHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ like: true }),
    });
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.errno, 0);
    return 'errno=0';
  });

  await runStep('GET /api/pow (PoW endpoint check, no 500)', async () => {
    const res = await request(origin, cookieHeader, '/api/pow', {
      headers: apiHeaders,
    });
    await res.arrayBuffer();
    assert.ok(res.status === 403 || res.status === 200, `expected 403 or 200, got ${res.status}`);
    return `status=${res.status}`;
  });

  await runStep('3x consecutive GET / (no middleware accumulation)', async () => {
    const rootTimes = [];
    for (let i = 0; i < 3; i += 1) {
      const t0 = performance.now();
      const res = await request(origin, cookieHeader, '/');
      const html = await res.text();
      rootTimes.push(Math.round(performance.now() - t0));
      assert.equal(res.status, 200, `GET / #${i + 1} failed with ${res.status}`);
      assert.ok(html.includes('@waline/server'));
    }
    return `runs=[${rootTimes.map((t) => `${t}ms`).join(', ')}]`;
  });

  await runStep('OPTIONS /api/comment (CORS preflight)', async () => {
    const res = await request(origin, cookieHeader, '/api/comment', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://blog.kafuchino.top',
        'Access-Control-Request-Method': 'GET',
      },
    });
    await res.arrayBuffer();
    assert.ok(res.status === 200 || res.status === 204, `expected 200/204, got ${res.status}`);
    const allowOrigin = res.headers.get('access-control-allow-origin');
    assert.ok(allowOrigin, 'missing access-control-allow-origin header');
    return `status=${res.status}, allowOrigin=${allowOrigin}`;
  });

  await runStep('GET /api/comment with spoofed X-Forwarded-For resilience', async () => {
    const res = await request(origin, cookieHeader, '/api/comment?type=recent&count=1', {
      headers: { ...apiHeaders, 'X-Forwarded-For': '1.2.3.4' },
    });
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.errno, 0);
    return 'errno=0';
  });

  await runStep(`Warm latency benchmark (${opts.runs} runs on /api/comment?type=recent&count=5)`, async () => {
    const timings = [];
    for (let i = 0; i < opts.runs; i += 1) {
      const t0 = performance.now();
      const res = await request(origin, cookieHeader, '/api/comment?type=recent&count=5', {
        headers: apiHeaders,
      });
      await res.arrayBuffer();
      const elapsed = performance.now() - t0;
      assert.equal(res.status, 200, `run ${i + 1} failed with status ${res.status}`);
      timings.push(elapsed);
    }
    const stats = summarizeLatencies(timings);
    const series = timings.map((v) => `${Math.round(v)}ms`).join(', ');
    return `runs=[${series}] | min=${stats.min}ms p50=${stats.p50}ms avg=${stats.avg}ms max=${stats.max}ms`;
  });

  if (opts.write) {
    const stepTitle = opts.keep
      ? 'Write/KaTeX check without cleanup (--write --keep)'
      : 'Write/KaTeX/Delete loop (--write)';

    await runStep(stepTitle, async () => {
      const email = process.env.WALINE_ADMIN_EMAIL || '';
      const password = process.env.WALINE_ADMIN_PASSWORD || '';
      const testPath = process.env.WALINE_TEST_PATH || '/__waline_smoke__';
      const testNick = process.env.WALINE_TEST_NICK || 'WalineEO测试';
      const testMail = process.env.WALINE_TEST_MAIL || email || '10001@qq.com';

      if (!opts.keep) {
        assert.ok(email && password, 'WALINE_ADMIN_EMAIL and WALINE_ADMIN_PASSWORD must be set for --write without --keep');
      }

      let token = '';
      let mode = 'guest';
      if (email && password) {
        mode = 'admin';
        const loginRes = await request(origin, cookieHeader, '/api/token', {
          method: 'POST',
          headers: { ...apiHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password }),
        });
        const loginJson = await loginRes.json();
        assert.equal(loginRes.status, 200);
        assert.equal(loginJson.errno, 0, `login failed: ${loginJson.errmsg}`);
        token = loginJson.data?.token || '';
        assert.ok(token, 'login response missing JWT token');
      }

      const commentText = [
        `EdgeOne 终端自动化测试（${new Date().toISOString()}）`,
        '',
        '行内公式：$E = mc^2$',
        '',
        '$$',
        '\\int_0^1 x^2\\,dx = \\frac{1}{3}',
        '$$',
      ].join('\n');

      let createdId = null;
      try {
        const createHeaders = {
          ...apiHeaders,
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (compatible; WalineEO-SmokeTest/1.0)',
        };
        if (token) createHeaders.Authorization = `Bearer ${token}`;

        const createRes = await request(origin, cookieHeader, '/api/comment', {
          method: 'POST',
          headers: createHeaders,
          body: JSON.stringify({
            url: testPath,
            nick: testNick,
            mail: testMail,
            link: 'https://blog.kafuchino.top',
            comment: commentText,
          }),
        });
        const createJson = await createRes.json();
        assert.equal(createRes.status, 200, `expected 200, got ${createRes.status} (${createJson?.errmsg || ''})`);
        assert.equal(createJson.errno, 0, `create comment failed: ${createJson.errmsg}`);
        assert.equal('rid' in createJson.data, false, 'POST root comment must omit rid');
        assert.equal('pid' in createJson.data, false, 'POST root comment must omit pid');
        createdId = createJson.data?.objectId;
        assert.ok(createdId, 'created comment missing objectId');
        assert.ok(String(createJson.data?.comment || '').includes('<math'), 'created comment missing KaTeX MathML');

        const qqAvatarOk = !/@qq\.com$/i.test(testMail) || String(createJson.data?.avatar || '').includes('q1.qlogo.cn');
        assert.equal(qqAvatarOk, true, `expected QQ avatar for QQ email, got ${createJson.data?.avatar}`);

        const status = createJson.data?.status || 'approved';
        const addr = createJson.data?.addr || '(empty)';

        if (opts.keep) {
          if (status === 'approved') {
            const q = new URLSearchParams({ path: testPath, pageSize: '5' }).toString();
            const verifyRes = await request(origin, cookieHeader, `/api/comment?${q}`, { headers: apiHeaders });
            const verifyJson = await verifyRes.json();
            assert.equal(verifyRes.status, 200);
            assert.equal(verifyJson.errno, 0);
            const found = (verifyJson.data?.data || []).some((item) => item?.objectId === createdId);
            assert.equal(found, true, `created comment objectId=${createdId} not found in read-back`);
          }
          return `mode=${mode}, objectId=${createdId}, path=${testPath}, status=${status}, katex=true, qqAvatar=${qqAvatarOk}, addr=${addr}, kept=true`;
        }

        return `mode=${mode}, objectId=${createdId}, katex=true, deleted=pending->ok`;
      } finally {
        if (!opts.keep && createdId !== null && createdId !== undefined) {
          const delRes = await request(origin, cookieHeader, `/api/comment/${createdId}`, {
            method: 'DELETE',
            headers: {
              ...apiHeaders,
              Authorization: `Bearer ${token}`,
            },
          });
          const delJson = await delRes.json();
          assert.equal(delRes.status, 200, `cleanup DELETE failed with status ${delRes.status}`);
          assert.equal(delJson.errno, 0, `cleanup DELETE failed: ${delJson.errmsg}`);
        }
      }
    });
  } else {
    console.log('[SKIP] Write/Delete loop (--write not passed; production DB untouched).');
  }

  console.log('ALL LIVE TESTS PASSED.');
}

main().catch(() => {
  process.exitCode = 1;
});
