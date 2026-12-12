import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const SAFE_ENV_KEYS = [
  'NODE_ENV',
  'NODE_VERSION',
  'NODE_OPTIONS',
  'TZ',
  'SCF_RUNTIME',
  'TENCENTCLOUD_REGION',
  'REGION',
  'LANG',
];

/**
 * Verify whether the runtime Node binary can synchronously require() an ES module.
 */
export function testRequireEsm() {
  const tmpFile = path.join(os.tmpdir(), 'eo-probe-esm.mjs');
  try {
    if (!fs.existsSync(tmpFile)) {
      fs.writeFileSync(tmpFile, 'export const ok = true;\n', 'utf8');
    }
    const require = createRequire(import.meta.url);
    const mod = require(tmpFile);
    return { ok: true, value: { ok: Boolean(mod?.ok) } };
  } catch (err) {
    return {
      ok: false,
      code: err?.code || null,
      message: err?.message || String(err),
    };
  }
}

/**
 * Collect runtime metadata, require(esm) check, env key names, and safe non-secret env values.
 */
export function collectRuntimeInfo(envObj) {
  const safeEnvValues = {};
  for (const key of SAFE_ENV_KEYS) {
    const procVal = process.env[key];
    const ctxVal = envObj && typeof envObj === 'object' ? envObj[key] : undefined;
    if (procVal !== undefined || ctxVal !== undefined) {
      safeEnvValues[key] = {
        processEnv: procVal ?? null,
        contextEnv: ctxVal ?? null,
      };
    }
  }

  return {
    runtime: {
      nodeVersion: process.version,
      versions: process.versions,
      execArgv: process.execArgv,
      platform: process.platform,
      arch: process.arch,
      cwd: process.cwd(),
    },
    requireEsm: testRequireEsm(),
    processEnvKeys: Object.keys(process.env).sort(),
    contextEnvKeys: envObj && typeof envObj === 'object' ? Object.keys(envObj).sort() : null,
    safeEnvValues,
  };
}
