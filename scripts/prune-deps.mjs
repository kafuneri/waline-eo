import fs from 'node:fs';
import path from 'node:path';

const PRUNABLE_DIRS = new Set([
  'test',
  'tests',
  '__tests__',
  'example',
  'examples',
  'doc',
  'docs',
  'benchmark',
  'benchmarks',
]);

const PRUNABLE_FILE_RE = /\.(map|d\.ts|d\.mts|d\.cts|md|markdown)$/i;
const LICENSE_FILE_RE = /^license/i;

function measureDir(dirPath) {
  let files = 0;
  let bytes = 0;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return { files, bytes };
  }

  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    const fullPath = path.join(dirPath, ent.name);
    if (ent.isDirectory()) {
      const sub = measureDir(fullPath);
      files += sub.files;
      bytes += sub.bytes;
    } else if (ent.isFile()) {
      files += 1;
      try {
        bytes += fs.statSync(fullPath).size;
      } catch {
        // Ignore transient stat errors
      }
    }
  }
  return { files, bytes };
}

function removeFileIfExists(filePath, stats) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    fs.rmSync(filePath, { force: true });
    stats.removedFiles += 1;
    stats.freedBytes += st.size;
    return true;
  } catch {
    return false;
  }
}

function dereferenceSymlink(fullPath, stats) {
  let realPath;
  let realStat;
  try {
    realPath = fs.realpathSync(fullPath);
    realStat = fs.statSync(realPath);
  } catch {
    return;
  }

  if (realStat.isDirectory()) {
    fs.rmSync(fullPath, { recursive: true, force: true });
    fs.cpSync(realPath, fullPath, { recursive: true, dereference: true });
    stats.dereferencedLinks += 1;
    walkAndPrune(fullPath, stats);
  } else if (realStat.isFile()) {
    fs.rmSync(fullPath, { force: true });
    fs.copyFileSync(realPath, fullPath);
    stats.dereferencedLinks += 1;
  }
}

function walkAndPrune(dirPath, stats) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  for (const ent of entries) {
    if (ent.name === '.bin') continue;
    const fullPath = path.join(dirPath, ent.name);

    if (ent.isSymbolicLink()) {
      dereferenceSymlink(fullPath, stats);
      continue;
    }

    if (ent.isDirectory()) {
      if (PRUNABLE_DIRS.has(ent.name)) {
        const sub = measureDir(fullPath);
        fs.rmSync(fullPath, { recursive: true, force: true });
        stats.removedDirs += 1;
        stats.removedFiles += sub.files;
        stats.freedBytes += sub.bytes;
        continue;
      }

      walkAndPrune(fullPath, stats);
      continue;
    }

    if (!ent.isFile()) continue;

    if (
      (PRUNABLE_FILE_RE.test(ent.name) && !LICENSE_FILE_RE.test(ent.name)) ||
      ent.name === 'ip2region_v6.xdb'
    ) {
      removeFileIfExists(fullPath, stats);
    }
  }
}

function main() {
  const nodeModulesDir = path.join(process.cwd(), 'node_modules');
  if (!fs.existsSync(nodeModulesDir)) {
    console.log('[prune-deps] node_modules not found, skipping.');
    return;
  }

  const stats = {
    removedDirs: 0,
    removedFiles: 0,
    freedBytes: 0,
    dereferencedLinks: 0,
  };

  // Explicitly ensure large bundled IPv6 XDB (~35.55 MB) is removed while preserving v4 + manifest.
  const v6DbPath = path.join(nodeModulesDir, 'ip2region', 'data', 'ip2region_v6.xdb');
  removeFileIfExists(v6DbPath, stats);

  walkAndPrune(nodeModulesDir, stats);

  const freedMB = (stats.freedBytes / (1024 * 1024)).toFixed(2);
  console.log(
    `[prune-deps] removed ${stats.removedFiles} files and ${stats.removedDirs} dirs (${freedMB} MB freed), dereferenced ${stats.dereferencedLinks} links.`,
  );
}

main();
