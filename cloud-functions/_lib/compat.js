import fs from 'node:fs';
import path from 'node:path';

const OAUTH_FETCH_PATCH_KEY = Symbol.for('waline-eo.oauth-fetch-patched');
const DEFAULT_OAUTH_ORIGIN = 'https://oauth.lithub.cc';
const DEFAULT_OAUTH_MANIFEST_JSON = JSON.stringify({
  version: '1.1.0',
  services: [
    { name: 'github', origin: 'github.com' },
    { name: 'weibo', origin: 'api.weibo.com' },
    { name: 'twitter', origin: 'x.com' },
    { name: 'facebook', origin: 'www.facebook.com' },
    { name: 'qq', origin: 'graph.qq.com' },
  ],
});

export function installOAuthManifestCache() {
  if (typeof globalThis.fetch !== 'function' || globalThis[OAUTH_FETCH_PATCH_KEY]) {
    return;
  }

  const origFetch = globalThis.fetch.bind(globalThis);
  const cachedFetch = async function walineEoFetch(input, init) {
    if (process.env.OAUTH_MANIFEST_CACHE !== 'false') {
      const rawUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : typeof input?.url === 'string'
              ? input.url
              : '';
      const method = String(
        init?.method || (input && typeof input === 'object' ? input.method : '') || 'GET',
      ).toUpperCase();

      if (method === 'GET' && rawUrl) {
        try {
          const parsed = new URL(rawUrl);
          if (
            parsed.origin === DEFAULT_OAUTH_ORIGIN &&
            (parsed.pathname === '/' || parsed.pathname === '') &&
            parsed.search === ''
          ) {
            return new Response(DEFAULT_OAUTH_MANIFEST_JSON, {
              status: 200,
              headers: {
                'content-type': 'application/json; charset=utf-8',
                'x-waline-eo-oauth-cache': 'static',
              },
            });
          }
        } catch {
          // Non-absolute URL; fall through to original fetch
        }
      }
    }

    return origFetch(input, init);
  };

  globalThis[OAUTH_FETCH_PATCH_KEY] = true;
  globalThis.fetch = cachedFetch;
}

export function installRuntimePolyfills() {
  if (typeof Promise.withResolvers !== 'function') {
    Promise.withResolvers = function withResolvers() {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };
  }

  if (typeof Object.groupBy !== 'function') {
    Object.groupBy = function groupBy(items, callback) {
      if (items == null) {
        throw new TypeError('Object.groupBy called on null or undefined');
      }
      if (typeof callback !== 'function') {
        throw new TypeError('Callback must be a function');
      }
      const obj = Object.create(null);
      let index = 0;
      for (const item of items) {
        const key = callback(item, index++);
        if (Object.hasOwn(obj, key)) {
          obj[key].push(item);
        } else {
          obj[key] = [item];
        }
      }
      return obj;
    };
  }
}

export function patchIp2RegionIPv4Only(walineRequire) {
  try {
    const pkgPath = walineRequire.resolve('ip2region/package.json');
    const v6Path = path.join(path.dirname(pkgPath), 'data', 'ip2region_v6.xdb');
    if (fs.existsSync(v6Path)) {
      return;
    }

    const ip2regionNode = walineRequire('ip2region/node');
    const OriginalIP2Region = ip2regionNode?.IP2Region;
    if (typeof OriginalIP2Region !== 'function' || OriginalIP2Region.__walineEoIpv4Only) {
      return;
    }

    class IPv4OnlyIP2Region extends OriginalIP2Region {
      constructor(options = {}) {
        const hasExplicitConfig =
          options &&
          typeof options === 'object' &&
          ('source' in options ||
            'database' in options ||
            'databases' in options ||
            'families' in options);
        super(hasExplicitConfig ? options : { ...options, families: [4] });

        const rawLookup = typeof this.lookup === 'function' ? this.lookup.bind(this) : null;
        if (rawLookup) {
          this.lookup = (address, ...rest) => {
            try {
              return rawLookup(address, ...rest);
            } catch (err) {
              if (err?.code === 'UNSUPPORTED_FAMILY') {
                return null;
              }
              throw err;
            }
          };
        }
      }
    }

    IPv4OnlyIP2Region.__walineEoIpv4Only = true;
    ip2regionNode.IP2Region = IPv4OnlyIP2Region;
  } catch (err) {
    console.warn('[waline-eo] failed to apply ip2region IPv4-only patch:', err?.message || err);
  }
}

export function patchSecureDomainsLeak(walineRequire) {
  try {
    const BaseLogic = walineRequire('./src/logic/base.js');
    const proto = BaseLogic?.prototype;
    if (
      !proto ||
      typeof proto.referrerCheck !== 'function' ||
      proto.referrerCheck.__walineEoPatched
    ) {
      return;
    }

    const origReferrerCheck = proto.referrerCheck;
    function safeReferrerCheck(...args) {
      const domains = typeof this.config === 'function' ? this.config('secureDomains') : null;
      const origLen = Array.isArray(domains) ? domains.length : -1;
      try {
        return origReferrerCheck.apply(this, args);
      } finally {
        if (origLen >= 0 && Array.isArray(domains) && domains.length > origLen) {
          domains.length = origLen;
        }
      }
    }

    safeReferrerCheck.__walineEoPatched = true;
    proto.referrerCheck = safeReferrerCheck;
  } catch (err) {
    console.warn('[waline-eo] failed to apply secureDomains leak patch:', err?.message || err);
  }
}
