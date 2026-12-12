import express from 'express';
import { createRequire } from 'node:module';
import { installRuntimePolyfills, patchIp2RegionIPv4Only } from './_lib/compat.js';
import { avatarUrl, postSave } from './_lib/hooks.js';

installRuntimePolyfills();

const app = express();
app.disable('x-powered-by');

let walineHandler = null;

function firstHeaderValue(value) {
  if (Array.isArray(value)) {
    return typeof value[0] === 'string' ? value[0].trim() : '';
  }
  return typeof value === 'string' ? value.trim() : '';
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
  process.env.POSTGRES_SSL ||= 'true';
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

function redactMessage(input) {
  return String(input || '')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^@\s/]+@/gi, '$1***@')
    .replace(/(password|token|secret|pass|key)\s*[:=]\s*\S+/gi, '$1=***')
    .slice(0, 500);
}

function getWalineHandler(ctxEnv, setStage = () => {}) {
  setStage('sync-env');
  syncContextEnv(ctxEnv);

  if (!walineHandler) {
    setStage('resolve-waline');
    const rootRequire = createRequire(import.meta.url);
    const walinePkgPath = rootRequire.resolve('@waline/vercel/package.json');
    const walineRequire = createRequire(walinePkgPath);

    setStage('patch-ip2region');
    patchIp2RegionIPv4Only(walineRequire);

    setStage('require-waline');
    const Application = rootRequire('@waline/vercel');

    setStage('init-waline');
    walineHandler = Application({
      plugins: [],
      postSave,
      avatarUrl,
    });
  }

  return walineHandler;
}

app.use(async (req, res, next) => {
  let stage = 'normalize';
  try {
    normalizeRequestHeaders(req);
    const handler = getWalineHandler(req.context?.env, (nextStage) => {
      stage = nextStage;
    });
    stage = 'handle-request';
    await handler(req, res);
  } catch (err) {
    console.error('[waline-eo] unhandled error:', err);
    if (!res.headersSent) {
      res.status(500).json({
        errno: 500,
        errmsg: 'Internal Server Error',
        diag: {
          stage,
          node: process.version,
          v8: process.versions?.v8 || null,
          cwd: process.cwd(),
          hasCtxEnv: Boolean(req.context?.env && Object.keys(req.context.env).length),
          hasPgDb: Boolean(process.env.POSTGRES_DATABASE || process.env.PG_DB),
          hasPgHost: Boolean(process.env.POSTGRES_HOST || process.env.PG_HOST),
          hasMarkdownTex: process.env.MARKDOWN_TEX || null,
          errName: err?.name || null,
          errCode: err?.code || null,
          errMessage: redactMessage(err?.message || err),
          stackTop: redactMessage(
            String(err?.stack || '')
              .split('\n')
              .slice(0, 8)
              .join('\n'),
          ),
        },
      });
    } else {
      next(err);
    }
  }
});

export default app;
