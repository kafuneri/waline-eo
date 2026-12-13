import express from 'express';
import { createRequire } from 'node:module';
import {
  installOAuthManifestCache,
  installRuntimePolyfills,
  patchIp2RegionIPv4Only,
  patchSecureDomainsLeak,
} from './_lib/compat.js';
import { avatarUrl, postSave } from './_lib/hooks.js';
import {
  checkMakersPgHealth,
  createMakersPgModelFactory,
  hasMakersPgConfig,
} from './_lib/makers-pg-storage.js';

installRuntimePolyfills();
installOAuthManifestCache();

const app = express();
app.disable('x-powered-by');

const RUNTIME_STATE_KEY = Symbol.for('waline-eo.runtime.state');
const runtimeState = (globalThis[RUNTIME_STATE_KEY] ||= {
  walineHandler: null,
  storageMode: null,
});

function firstHeaderValue(value) {
  if (Array.isArray(value)) {
    return typeof value[0] === 'string' ? value[0].trim() : '';
  }
  return typeof value === 'string' ? value.trim() : '';
}

function resolveStorageMode(env = process.env) {
  if (String(env?.WALINE_STORAGE || '').trim().toLowerCase() === 'neon') {
    return 'neon';
  }
  if (hasMakersPgConfig(env)) {
    return 'makers-pg';
  }
  return 'neon';
}

function syncContextEnv(ctxEnv) {
  if (ctxEnv && typeof ctxEnv === 'object') {
    for (const [key, value] of Object.entries(ctxEnv)) {
      if (process.env[key] !== undefined && process.env[key] !== '') {
        continue;
      }
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        process.env[key] = String(value);
      }
    }
  }

  process.env.MARKDOWN_TEX ||= 'katex';

  const mode = resolveStorageMode(process.env);
  if (mode === 'makers-pg') {
    process.env.JWT_TOKEN ||=
      process.env.POSTGRES_PASSWORD ||
      process.env.WALINE_PG_SECRET_KEY ||
      process.env.MY_PG_SECRET_KEY;
    process.env.PG_DB ||= 'makers_pg';
    process.env.PG_PASSWORD ||= process.env.JWT_TOKEN;
  } else {
    process.env.POSTGRES_SSL ||= 'true';
  }

  return mode;
}

function normalizeRequestHeaders(req) {
  const clientIp =
    (typeof req.context?.clientIp === 'string' && req.context.clientIp.trim()) ||
    firstHeaderValue(req.headers['eo-connecting-ip']);

  if (clientIp) {
    req.headers['x-forwarded-for'] = clientIp;
    req.headers['x-real-ip'] = clientIp;
  }

  const externalHost = firstHeaderValue(req.headers['eo-pages-host']);
  if (externalHost) {
    req.headers['x-forwarded-host'] = externalHost;
    req.headers.host = externalHost;
    req.headers['x-forwarded-proto'] = 'https';
  } else {
    req.headers['x-forwarded-proto'] ||= req.protocol || 'https';
  }
}

function getWalineHandler(ctxEnv) {
  const mode = syncContextEnv(ctxEnv);

  if (!runtimeState.walineHandler) {
    const rootRequire = createRequire(import.meta.url);
    const walinePkgPath = rootRequire.resolve('@waline/vercel/package.json');
    const walineRequire = createRequire(walinePkgPath);

    patchIp2RegionIPv4Only(walineRequire);

    const Application = rootRequire('@waline/vercel');
    const options = {
      plugins: [],
      postSave,
      avatarUrl,
    };

    if (mode === 'makers-pg') {
      options.model = createMakersPgModelFactory(process.env);
    }

    runtimeState.walineHandler = Application(options);
    // Must run after Application(options) initializes globalThis.think (BaseLogic extends think.Logic)
    patchSecureDomainsLeak(walineRequire);
    runtimeState.storageMode = mode;
  }

  return runtimeState.walineHandler;
}

app.get('/healthz', async (req, res) => {
  const mode = syncContextEnv(req.context?.env);
  res.set('Cache-Control', 'no-store');

  if (mode === 'makers-pg') {
    try {
      const health = await checkMakersPgHealth(process.env);
      res.status(200).json({
        ok: true,
        storage: 'makers-pg',
        dbLatencyMs: health.latencyMs,
      });
    } catch (err) {
      console.error('[waline-eo] healthz failed:', err?.code || err?.message || err);
      res.status(503).json({
        ok: false,
        storage: 'makers-pg',
        error: err?.code || 'db_error',
      });
    }
    return;
  }

  res.status(200).json({
    ok: true,
    storage: 'neon',
  });
});

app.use(async (req, res, next) => {
  try {
    normalizeRequestHeaders(req);
    const handler = getWalineHandler(req.context?.env);
    await handler(req, res);
  } catch (err) {
    console.error('[waline-eo] unhandled error:', err);
    if (!res.headersSent) {
      res.status(500).json({ errno: 500, errmsg: 'Internal Server Error' });
    } else {
      next(err);
    }
  }
});

export default app;
