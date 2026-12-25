/** Fast tests for release version gates, artifact metadata, asar/zip readers and clean-package validation. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { generateReleaseArtifacts } from '../release-artifacts.mjs';
import { extractChangelogSection, forbiddenPathReasons, formatChecksums, readAsarFile, readAsarIndex, readZipEntryNames, sha256File, verifyReleaseClean } from '../release-tools.mjs';
import { checkReleaseVersions, parseReleaseTag, version4 } from '../release-version.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CHANGELOG = ['# Changelog', '', '## [Unreleased]', '', '- future work', '', '## [v0.2.0] - 2026-12-25', '', '### Added', '', '- release notes body', '', '## [v0.1.0] - 2026-12-23', '', '- old', ''].join('\n');

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ta-release-tools-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(path, content) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); }

function createVersionFixture(t, version = '0.2.0') {
  const root = tempDir(t);
  put(join(root, 'package.json'), JSON.stringify({ version }));
  put(join(root, 'desktop/package.json'), JSON.stringify({ version }));
  put(join(root, 'desktop/package-lock.json'), JSON.stringify({ version, packages: { '': { version } } }));
  put(join(root, 'apps/assistant/pyproject.toml'), `[project]\nname = "test-assistant"\nversion = "${version}"\n`);
  put(join(root, 'apps/assistant/src/test_assistant/__init__.py'), `__version__ = "${version}"\n`);
  put(join(root, 'packages/execution/worker/package.json'), JSON.stringify({ version }));
  put(join(root, 'packages/execution/browser-core/package.json'), JSON.stringify({ version }));
  put(join(root, 'packages/execution/browser-core/src/index.ts'), `export const BROWSER_CORE_VERSION = '${version}' as const;\n`);
  put(join(root, 'CHANGELOG.md'), CHANGELOG);
  return root;
}

test('release tags and Windows four-part versions are strict stable SemVer', () => {
  assert.equal(parseReleaseTag('v0.2.0'), '0.2.0');
  assert.equal(parseReleaseTag('v1.20.300'), '1.20.300');
  for (const bad of ['0.2.0', 'V0.2.0', 'v0.2', 'v01.2.0', 'v0.2.0-rc.1', 'v0.2.0+build', '', null]) assert.throws(() => parseReleaseTag(bad));
  assert.equal(version4('0.2.0'), '0.2.0.0');
  assert.throws(() => version4('0.2'));
});

test('release version gate checks every manifest and tag', (t) => {
  const root = createVersionFixture(t);
  assert.deepEqual(checkReleaseVersions(root, { tag: 'v0.2.0' }).errors, []);
  const mismatchTag = checkReleaseVersions(root, { tag: 'v0.2.1' });
  assert.ok(mismatchTag.errors.some((line) => line.includes('does not match package.json')));
  put(join(root, 'packages/execution/worker/package.json'), JSON.stringify({ version: '0.1.0' }));
  put(join(root, 'desktop/package-lock.json'), JSON.stringify({ version: '0.2.0', packages: { '': { version: '0.1.0' } } }));
  put(join(root, 'packages/execution/browser-core/src/index.ts'), "export const BROWSER_CORE_VERSION = '0.1.0' as const;\n");
  const drift = checkReleaseVersions(root, { tag: 'v0.2.0' }).errors.join('\n');
  assert.match(drift, /worker\/package\.json: version 0\.1\.0/);
  assert.match(drift, /package-lock\.json packages\[""\]: version 0\.1\.0/);
  assert.match(drift, /BROWSER_CORE_VERSION: version 0\.1\.0/);
  assert.throws(() => parseReleaseTag('v0.2.0-rc.1'));
});

test('current repository versions, changelog and CLI outputs agree on v0.2.0', (t) => {
  const result = checkReleaseVersions(REPO, { tag: 'v0.2.0' });
  assert.deepEqual(result.errors, []);
  assert.equal(result.version, '0.2.0');
  const output = join(tempDir(t), 'github-output.txt');
  const run = spawnSync(process.execPath, [join(REPO, 'scripts/release-version.mjs'), '--root', REPO, '--tag', 'v0.2.0', '--github-output'], { env: { ...process.env, GITHUB_OUTPUT: output }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(readFileSync(output, 'utf8'), 'version=0.2.0\nversion4=0.2.0.0\ntag=v0.2.0\n');
  const bad = spawnSync(process.execPath, [join(REPO, 'scripts/release-version.mjs'), '--root', REPO, '--tag', '0.2.0'], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
});

test('checksum formatting is strict, lowercase and rejects unsafe names', () => {
  const hash = 'A'.repeat(64);
  assert.equal(formatChecksums([{ name: 'TestAssistant-Setup-0.2.0.exe', sha256: hash }, { name: 'TestAssistant.zip', sha256: hash }]), `${'a'.repeat(64)}  TestAssistant-Setup-0.2.0.exe\n${'a'.repeat(64)}  TestAssistant.zip\n`);
  assert.throws(() => formatChecksums([{ name: '../bad.exe', sha256: hash }]));
  assert.throws(() => formatChecksums([{ name: 'bad name.exe', sha256: hash }]));
  assert.throws(() => formatChecksums([{ name: 'a.exe', sha256: 'xyz' }]));
  assert.throws(() => formatChecksums([{ name: 'A.exe', sha256: hash }, { name: 'a.exe', sha256: hash }]));
});

test('changelog section extraction isolates the released version', () => {
  const section = extractChangelogSection(CHANGELOG, '0.2.0');
  assert.equal(section.date, '2026-12-25');
  assert.equal(section.body, '### Added\n\n- release notes body');
  assert.throws(() => extractChangelogSection(CHANGELOG, '0.3.0'), /missing released section/);
  assert.throws(() => extractChangelogSection('# Changelog\n\n## [v0.2.0] - 2026-12-25\n\n## [v0.1.0] - 2026-12-23\n', '0.2.0'), /is empty/);
});

test('release artifacts are hashed into SHA256SUMS and notes are extracted', async (t) => {
  const root = tempDir(t);
  put(join(root, 'package.json'), JSON.stringify({ version: '0.2.0' }));
  put(join(root, 'CHANGELOG.md'), CHANGELOG);
  put(join(root, 'desktop/release/TestAssistant-Setup-0.2.0.exe'), 'installer-bytes');
  put(join(root, 'desktop/release/TestAssistant.zip'), 'zip-bytes');
  const result = await generateReleaseArtifacts({ root, version: '0.2.0', outDir: join(root, 'out') });
  const sums = readFileSync(join(root, 'out/SHA256SUMS.txt'), 'utf8');
  assert.equal(sums.trim().split('\n').length, 2);
  assert.match(sums, /^[0-9a-f]{64}  TestAssistant-Setup-0\.2\.0\.exe\n[0-9a-f]{64}  TestAssistant\.zip\n$/);
  assert.equal(readFileSync(join(root, 'out/release-notes.md'), 'utf8'), '### Added\n\n- release notes body\n');
  assert.equal(result.entries[0].sha256, await sha256File(join(root, 'desktop/release/TestAssistant-Setup-0.2.0.exe')));
  assert.equal(await sha256File(join(root, 'desktop/release/TestAssistant.zip')), '4b9a4ac59f3c3aa32273260df6cf4bf358d1c46f8415126aa35b6380d0abb8f7');
});

function buildAsar(entries) {
  const root = { files: {} };
  const chunks = [];
  let offset = 0;
  for (const [name, value] of Object.entries(entries)) {
    const data = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
    const parts = name.split('/');
    let node = root;
    for (const dir of parts.slice(0, -1)) { node.files[dir] ??= { files: {} }; node = node.files[dir]; }
    node.files[parts.at(-1)] = { size: data.length, offset: String(offset) };
    chunks.push(data); offset += data.length;
  }
  const json = Buffer.from(JSON.stringify(root), 'utf8');
  const padded = json.length + ((4 - (json.length % 4)) % 4);
  const header = Buffer.alloc(8 + padded);
  header.writeUInt32LE(4 + padded, 0);
  header.writeUInt32LE(json.length, 4);
  json.copy(header, 8);
  const prefix = Buffer.alloc(8);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(header.length, 4);
  return Buffer.concat([prefix, header, ...chunks]);
}

test('asar reader lists updater files and reads package metadata without electron', (t) => {
  const dir = tempDir(t);
  const archive = join(dir, 'app.asar');
  const bytes = buildAsar({ 'main.cjs': 'main', 'package.json': '{"version":"0.2.0"}', 'updater/semver.cjs': 'semver', 'updater/nested/helper.cjs': 'nested', 'preload-updater.cjs': 'preload' });
  writeFileSync(archive, bytes);
  const index = readAsarIndex(archive);
  assert.deepEqual([...index.files.keys()].sort(), ['main.cjs', 'package.json', 'preload-updater.cjs', 'updater/nested/helper.cjs', 'updater/semver.cjs']);
  assert.equal(readAsarFile(archive, index, 'package.json').toString('utf8'), '{"version":"0.2.0"}');
  assert.equal(readAsarFile(archive, index, 'updater/nested/helper.cjs').toString('utf8'), 'nested');
  assert.throws(() => readAsarIndex(join(dir, 'missing.asar')));
});

test('forbidden path rules catch private/runtime data but allow vendor licenses and binaries', () => {
  for (const bad of ['resources/seed/accounts.local.tsv', 'resources/config.local.json', 'data/operations.sqlite', 'backend.log', '_MEI123/app.dll', 'UserOperationAssistantData/backend.log', '.test-assistant/accounts.local.tsv', 'local-data/profile-sample.xlsx', 'resources/action-library.json', 'TestAssistant-Setup-0.1.0.exe', 'TestAssistant.zip']) {
    assert.ok(forbiddenPathReasons(bad).length > 0, bad);
  }
  for (const good of ['resources/app.asar', 'resources/backend/_internal/runtime/node.exe', 'resources/browser/chromium_headless_shell-1223/chrome-headless-shell-win64/LICENSE.headless_shell', 'resources/browser/chromium_headless_shell-1223/chrome-headless-shell-win64/icudtl.dat', '用户操作模拟台.exe']) {
    assert.deepEqual(forbiddenPathReasons(good), [], good);
  }
});

test('clean release validation enforces empty seed, updater asar files and test-assistant zip prefix', (t) => {
  const root = tempDir(t);
  put(join(root, 'desktop/updater/semver.cjs'), 'module.exports = {};');
  put(join(root, 'desktop/updater/nested/helper.cjs'), 'module.exports = {};');
  put(join(root, 'desktop/preload-updater.cjs'), 'module.exports = {};');
  const app = join(root, 'desktop/release/win-unpacked');
  const asar = buildAsar({ 'main.cjs': 'main', 'package.json': '{"version":"0.2.0"}', 'updater/semver.cjs': 's', 'updater/nested/helper.cjs': 'h', 'preload-updater.cjs': 'p' });
  for (const name of ['用户操作模拟台.exe', '用户操作模拟台-electron.exe', 'resources/app.asar', 'resources/backend/test-assistant.exe', 'resources/browser/chromium_headless_shell-1223/chrome-headless-shell-win64/chrome-headless-shell.exe']) put(join(app, name), name === 'resources/app.asar' ? asar : 'stub');
  mkdirSync(join(app, 'resources/seed'), { recursive: true });
  const zip = join(root, 'desktop/release/TestAssistant.zip');
  const pack = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(REPO, 'scripts/pack-portable.ps1'), '-SourceDir', app, '-ZipPath', zip], { encoding: 'utf8' });
  assert.equal(pack.status, 0, pack.stderr || pack.stdout);
  const names = readZipEntryNames(zip);
  assert.ok(names.length > 0 && names.every((name) => name.startsWith('test-assistant/')));
  assert.ok(names.includes('test-assistant/用户操作模拟台.exe'), JSON.stringify(names.filter((name) => name.endsWith('.exe'))));
  assert.ok(names.includes('test-assistant/resources/app.asar'));
  const clean = verifyReleaseClean({ root, expectedVersion: '0.2.0' });
  assert.deepEqual(clean.errors, []);
  assert.equal(clean.summary.updaterSources, 3);
  put(join(app, 'resources/seed/accounts.local.tsv'), 'not-a-real-account');
  const seeded = verifyReleaseClean({ root, expectedVersion: '0.2.0' });
  assert.ok(seeded.errors.some((line) => line.includes('resources/seed') && line.includes('accounts.local.tsv')));
  rmSync(join(app, 'resources/seed/accounts.local.tsv'));
  put(join(app, 'resources/backend.log'), 'runtime');
  const logged = verifyReleaseClean({ root, expectedVersion: '0.2.0' });
  assert.ok(logged.errors.some((line) => line.includes('resources/backend.log') && line.includes('runtime log')));
  assert.throws(() => readZipEntryNames(join(root, 'desktop/release/TestAssistant-Setup-0.2.0.exe')));
});
