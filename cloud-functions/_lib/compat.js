import fs from 'node:fs';
import path from 'node:path';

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
