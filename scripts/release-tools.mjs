/** Pure helpers shared by release artifact generation and clean-package verification. */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { createReadStream } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PORTABLE_TOP = 'test-assistant/';
export const EXPECTED_PORTABLE_FILES = [
  '用户操作模拟台.exe',
  '用户操作模拟台-electron.exe',
  'resources/app.asar',
  'resources/backend/test-assistant.exe',
  'resources/browser/chromium_headless_shell-1223/chrome-headless-shell-win64/chrome-headless-shell.exe',
];

const FORBIDDEN_BASENAMES = new Map([
  ['accounts.local.tsv', 'real/local account seed'],
  ['config.local.json', 'local config/API key'],
  ['runtime.local.json', 'local runtime settings'],
  ['action-library.json', 'internal action library source'],
  ['profile-sample.xlsx', 'internal employee profile source'],
]);
const FORBIDDEN_SEGMENTS = new Map([
  ['.test-assistant', 'local runtime/build data'],
  ['UserOperationAssistantData', 'Electron/backend runtime data'],
  ['local-data', 'local analysis/private data directory'],
]);

export function toPosix(value) { return value.split(sep).join('/'); }

export async function sha256File(filePath) {
  const hash = createHash('sha256');
  await new Promise((resolvePromise, reject) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolvePromise);
  });
  return hash.digest('hex');
}

export function formatChecksums(entries) {
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('checksum entries must be a non-empty array');
  const seen = new Set();
  const lines = entries.map((entry) => {
    const name = entry?.name;
    const digest = entry?.sha256;
    if (typeof name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`unsafe checksum filename ${JSON.stringify(name)}`);
    if (seen.has(name.toLowerCase())) throw new Error(`duplicate checksum filename ${name}`);
    seen.add(name.toLowerCase());
    if (typeof digest !== 'string' || !/^[0-9a-fA-F]{64}$/.test(digest)) throw new Error(`invalid SHA-256 for ${name}`);
    return `${digest.toLowerCase()}  ${name}`;
  });
  return lines.join('\n') + '\n';
}

export function extractChangelogSection(markdown, version) {
  if (typeof markdown !== 'string') throw new Error('changelog must be text');
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) throw new Error(`invalid version ${JSON.stringify(version)}`);
  const lines = markdown.split(/\r?\n/);
  const heading = new RegExp(`^## \\[v${version.replace(/\./g, '\\.')}\\] - (\\d{4}-\\d{2}-\\d{2})\\s*$`);
  const start = lines.findIndex((line) => heading.test(line));
  if (start < 0) throw new Error(`CHANGELOG.md: missing released section for v${version}`);
  let end = start + 1;
  while (end < lines.length && !/^## \[/.test(lines[end])) end += 1;
  const body = lines.slice(start + 1, end).join('\n').trim();
  if (body === '') throw new Error(`CHANGELOG.md: released section for v${version} is empty`);
  return { date: heading.exec(lines[start])[1], body };
}

/** Return human-readable reasons a packaged relative path must not be published. */
export function forbiddenPathReasons(relativePath, { directory = false } = {}) {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (normalized === '') return [];
  const reasons = [];
  const segments = normalized.split('/');
  const base = segments.at(-1);
  const lowerBase = base.toLowerCase();
  if (segments.some((segment) => segment === '..' || segment === '')) reasons.push('unsafe relative path');
  for (const segment of segments) {
    if (FORBIDDEN_SEGMENTS.has(segment)) reasons.push(`forbidden path segment ${segment}`);
    if (/^_MEI/i.test(segment)) reasons.push(`runtime extraction directory ${segment}`);
  }
  if (!directory) {
    if (FORBIDDEN_BASENAMES.has(base)) reasons.push(`forbidden file ${base} (${FORBIDDEN_BASENAMES.get(base)})`);
    if (/^accounts\.local\./i.test(base) || /^config\.local\./i.test(base)) reasons.push(`forbidden local credential/config file ${base}`);
    if (base === '.env' || base.startsWith('.env.')) reasons.push(`forbidden environment file ${base}`);
    if (/\.(sqlite3?|sqlite-wal|sqlite-shm|db)$/i.test(lowerBase)) reasons.push(`runtime/database file ${base}`);
    if (/\.log$/i.test(lowerBase)) reasons.push(`runtime log file ${base}`);
    if (/^TestAssistant-Setup-.*\.exe$/i.test(base) || /^TestAssistant(?:-.*)?\.zip$/i.test(base)) reasons.push(`nested build artifact ${base}`);
  }
  return [...new Set(reasons)];
}

export function isSeedPath(relativePath) {
  const normalized = relativePath.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized === 'resources/seed' || normalized.startsWith('resources/seed/');
}

/** Walk entries below root as sorted posix paths relative to it. */
export function walkRelative(root) {
  const base = resolve(root);
  const entries = [];
  function visit(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = toPosix(relative(base, full));
      if (entry.isSymbolicLink()) { entries.push({ relative: rel, directory: false, symlink: true, full }); continue; }
      if (entry.isDirectory()) { entries.push({ relative: rel, directory: true, full }); visit(full); }
      else if (entry.isFile()) entries.push({ relative: rel, directory: false, full });
      else entries.push({ relative: rel, directory: false, special: true, full });
    }
  }
  visit(base);
  return entries.sort((a, b) => a.relative.localeCompare(b.relative));
}

/** Collect every .cjs under desktop/updater plus desktop/preload-updater.cjs that electron-builder must pack in app.asar. */
export function listUpdaterSources(root) {
  const desktop = join(resolve(root), 'desktop');
  const files = [];
  const updaterDir = join(desktop, 'updater');
  if (existsSync(updaterDir) && statSync(updaterDir).isDirectory()) {
    for (const item of walkRelative(updaterDir)) {
      if (!item.directory && item.relative.endsWith('.cjs')) files.push('updater/' + item.relative);
    }
  }
  if (existsSync(join(desktop, 'preload-updater.cjs')) && statSync(join(desktop, 'preload-updater.cjs')).isFile()) files.push('preload-updater.cjs');
  return files.sort();
}

/** Read Electron asar header using the Chromium pickle layout (no external asar tool needed). */
export function readAsarIndex(archivePath) {
  const fd = openSync(archivePath, 'r');
  try {
    const prefix = Buffer.alloc(8);
    if (readSync(fd, prefix, 0, 8, 0) !== 8) throw new Error('asar: truncated size header');
    const headerSize = prefix.readUInt32LE(4);
    if (headerSize < 8 || headerSize > 128 * 1024 * 1024) throw new Error(`asar: invalid header size ${headerSize}`);
    const headerBuf = Buffer.alloc(headerSize);
    if (readSync(fd, headerBuf, 0, headerSize, 8) !== headerSize) throw new Error('asar: truncated header');
    const stringLength = headerBuf.readUInt32LE(4);
    if (stringLength > headerSize - 8) throw new Error('asar: invalid header string length');
    const header = JSON.parse(headerBuf.subarray(8, 8 + stringLength).toString('utf8'));
    if (header === null || typeof header !== 'object' || header.files === null || typeof header.files !== 'object') throw new Error('asar: missing files table');
    const files = new Map();
    const visit = (node, prefixName) => {
      for (const [name, child] of Object.entries(node.files)) {
        if (name === '' || name.includes('/') || name.includes('\\') || name === '.' || name === '..') throw new Error(`asar: unsafe entry name ${JSON.stringify(name)}`);
        const entryName = prefixName === '' ? name : prefixName + '/' + name;
        if (child !== null && typeof child === 'object' && child.files !== null && typeof child.files === 'object') visit(child, entryName);
        else if (child !== null && typeof child === 'object' && Number.isSafeInteger(child.size) && child.size >= 0) files.set(entryName, child);
      }
    };
    visit(header, '');
    return { headerSize, header, files };
  } finally { closeSync(fd); }
}

export function readAsarFile(archivePath, index, relativePath) {
  const info = index.files.get(relativePath);
  if (info === undefined) throw new Error(`asar: missing ${relativePath}`);
  if (info.unpacked === true) throw new Error(`asar: ${relativePath} is unpacked; expected inside app.asar`);
  const offset = Number(info.offset);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error(`asar: invalid offset for ${relativePath}`);
  const fd = openSync(archivePath, 'r');
  try {
    const buffer = Buffer.alloc(info.size);
    if (info.size > 0 && readSync(fd, buffer, 0, info.size, 8 + index.headerSize + offset) !== info.size) throw new Error(`asar: truncated entry ${relativePath}`);
    return buffer;
  } finally { closeSync(fd); }
}

/** Read central-directory entry names from a non-ZIP64 archive (our release zip is well below ZIP64 limits). */
export function readZipEntryNames(zipPath) {
  const size = statSync(zipPath).size;
  if (!Number.isSafeInteger(size) || size < 22) throw new Error('zip: truncated archive');
  const fd = openSync(zipPath, 'r');
  try {
    const tailSize = Math.min(size, 65557);
    const tail = Buffer.alloc(tailSize);
    readSync(fd, tail, 0, tailSize, size - tailSize);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('zip: end of central directory not found');
    const total = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error('zip: ZIP64 archives are not supported by this verifier');
    if (cdOffset + cdSize > size || cdSize === 0) throw new Error('zip: invalid central directory');
    const cd = Buffer.alloc(cdSize);
    if (readSync(fd, cd, 0, cdSize, cdOffset) !== cdSize) throw new Error('zip: truncated central directory');
    const names = [];
    let offset = 0;
    for (let i = 0; i < total; i += 1) {
      if (offset + 46 > cd.length || cd.readUInt32LE(offset) !== 0x02014b50) throw new Error(`zip: invalid central directory entry ${i}`);
      const flags = cd.readUInt16LE(offset + 8);
      const nameLength = cd.readUInt16LE(offset + 28);
      const extraLength = cd.readUInt16LE(offset + 30);
      const commentLength = cd.readUInt16LE(offset + 32);
      const next = offset + 46 + nameLength + extraLength + commentLength;
      if (next > cd.length) throw new Error(`zip: truncated entry name ${i}`);
      const rawName = cd.subarray(offset + 46, offset + 46 + nameLength);
      let entryName = rawName.toString((flags & 0x800) === 0 ? 'latin1' : 'utf8');
      if ((flags & 0x800) === 0) {
        const utf8Name = rawName.toString('utf8');
        if (!utf8Name.includes('\uFFFD')) entryName = utf8Name;
      }
      names.push(entryName);
      offset = next;
    }
    if (offset !== cd.length) throw new Error('zip: trailing central-directory bytes');
    return names;
  } finally { closeSync(fd); }
}

/** Validate an extracted win-unpacked tree and the portable zip produced from it. */
export function verifyReleaseClean({ root, appDir, zipPath, expectedVersion }) {
  const repo = resolve(root);
  const errors = [];
  const app = resolve(appDir ?? join(repo, 'desktop', 'release', 'win-unpacked'));
  const zip = resolve(zipPath ?? join(repo, 'desktop', 'release', 'TestAssistant.zip'));
  const summary = { appEntries: 0, asarEntries: 0, zipEntries: 0, updaterSources: 0 };
  if (!existsSync(app) || !statSync(app).isDirectory()) errors.push(`win-unpacked directory missing: ${app}`);
  else {
    const entries = walkRelative(app);
    summary.appEntries = entries.length;
    for (const entry of entries) {
      if (entry.symlink || entry.special) { errors.push(`unexpected non-regular entry in package: ${entry.relative}`); continue; }
      if (isSeedPath(entry.relative)) {
        if (!(entry.directory && entry.relative === 'resources/seed')) errors.push(`resources/seed must be absent or empty; found ${entry.relative}`);
        continue;
      }
      for (const reason of forbiddenPathReasons(entry.relative, { directory: entry.directory })) errors.push(`${entry.relative}: ${reason}`);
    }
    for (const required of ['resources/app.asar', 'resources/backend/test-assistant.exe']) {
      if (!existsSync(join(app, required)) || !statSync(join(app, required)).isFile()) errors.push(`missing packaged file: ${required}`);
    }
    const asarPath = join(app, 'resources', 'app.asar');
    if (existsSync(asarPath) && statSync(asarPath).isFile()) {
      try {
        const index = readAsarIndex(asarPath);
        summary.asarEntries = index.files.size;
        const wanted = listUpdaterSources(repo);
        summary.updaterSources = wanted.length;
        if (!wanted.includes('preload-updater.cjs')) errors.push('desktop/preload-updater.cjs is missing from source');
        if (!wanted.some((name) => name.startsWith('updater/'))) errors.push('desktop/updater has no .cjs source files');
        for (const name of wanted) if (!index.files.has(name)) errors.push(`resources/app.asar: missing updater file ${name}`);
        if (!index.files.has('main.cjs')) errors.push('resources/app.asar: missing main.cjs');
        if (index.files.has('package.json')) {
          try { const pkg = JSON.parse(readAsarFile(asarPath, index, 'package.json').toString('utf8')); if (expectedVersion !== undefined && pkg.version !== expectedVersion) errors.push(`resources/app.asar package.json: version ${pkg.version} != ${expectedVersion}`); } catch (error) { errors.push(`resources/app.asar package.json: ${error instanceof Error ? error.message : String(error)}`); }
        } else errors.push('resources/app.asar: missing package.json');
      } catch (error) { errors.push(`resources/app.asar: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }
  if (!existsSync(zip) || !statSync(zip).isFile()) errors.push(`portable zip missing: ${zip}`);
  else {
    try {
      const names = readZipEntryNames(zip);
      summary.zipEntries = names.length;
      if (names.length === 0) errors.push('portable zip is empty');
      const files = new Set();
      for (const name of names) {
        if (typeof name !== 'string' || !name.startsWith(PORTABLE_TOP) || name === PORTABLE_TOP.slice(0, -1)) { errors.push(`zip entry outside ${PORTABLE_TOP}: ${JSON.stringify(name)}`); continue; }
        if (name.includes('\\') || name.slice(PORTABLE_TOP.length).split('/').some((part) => part === '..' || part === '.')) { errors.push(`zip entry has unsafe path: ${name}`); continue; }
        const directory = name.endsWith('/');
        const rel = name.slice(PORTABLE_TOP.length, directory ? -1 : undefined);
        if (rel === '') continue;
        if (!directory) files.add(rel);
        if (isSeedPath(rel)) { if (!(directory && rel === 'resources/seed')) errors.push(`zip resources/seed must be absent or empty; found ${name}`); continue; }
        for (const reason of forbiddenPathReasons(rel, { directory })) errors.push(`zip ${name}: ${reason}`);
      }
      for (const required of EXPECTED_PORTABLE_FILES) if (!files.has(required)) errors.push(`portable zip missing required file: ${PORTABLE_TOP}${required}`);
    } catch (error) { errors.push(`portable zip: ${error instanceof Error ? error.message : String(error)}`); }
  }
  return { errors, summary, appDir: app, zipPath: zip };
}

export function parseReleaseToolsArgs(argv, defaults) {
  const result = { ...defaults };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`);
    const key = arg.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    if (!(key in defaults)) throw new Error(`unknown option: ${arg}`);
    if (i + 1 >= argv.length) throw new Error(`${arg} requires a value`);
    result[key] = argv[++i];
  }
  return result;
}
