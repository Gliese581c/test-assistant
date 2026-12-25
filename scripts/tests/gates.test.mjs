/** Negative and positive fixtures for the repository verification gates. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyWorkspace } from '../verify-workspace.mjs';
import { verifyDocs } from '../verify-docs.mjs';
import { verifyAgentNotes } from '../verify-agent-notes.mjs';
import { verifyPackaging } from '../verify-packaging.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ROOT_VERSION = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version;
const EXCLUDED = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.ruff_cache', '.mypy_cache', '.test-assistant', 'lib', 'dist', 'coverage']);
const NOTE = '.agents/notes/implemented/architecture/2026-12-18-multi-user-operation-mvp.md';

function fixture(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'test-assistant-workspace-'));
  const directory = join(workspace, 'test-assistant');
  cpSync(REPO_ROOT, directory, {
    recursive: true,
    filter: (source) => !source.split(/[\\/]/).some((part) => EXCLUDED.has(part)),
  });
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  return directory;
}

test('workspace gate accepts the real scaffold and rejects version drift', (t) => {
  const root = fixture(t);
  const valid = verifyWorkspace(root);
  assert.deepEqual(valid.errors, []);
  assert.deepEqual(valid.packages, ['@test-assistant/execution-browser-core', '@test-assistant/execution-worker']);
  assert.deepEqual(valid.apps, ['test-assistant']);

  const manifestPath = join(root, 'packages', 'execution', 'worker', 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.version = '9.9.9';
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  const invalid = verifyWorkspace(root);
  assert.ok(invalid.errors.some((message) => message.includes(`version must equal root version ${ROOT_VERSION}`)));
});

test('workspace gate requires the OpenPencil workflow skill and safe client', (t) => {
  const root = fixture(t);
  rmSync(join(root, '.agents', 'skills', 'openpencil-frontend-design', 'SKILL.md'));
  assert.ok(verifyWorkspace(root).errors.some((message) => message.includes('missing required file: .agents/skills/openpencil-frontend-design/SKILL.md')));
  rmSync(join(root, 'scripts', 'openpencil.mjs'));
  assert.ok(verifyWorkspace(root).errors.some((message) => message.includes('missing required file: scripts/openpencil.mjs')));
});
test('workspace gate rejects CLAUDE drift and a package missing README', (t) => {
  const root = fixture(t);
  writeFileSync(join(root, 'CLAUDE.md'), '# pointer only\n');
  rmSync(join(root, 'packages', 'execution', 'worker', 'README.md'));
  const invalid = verifyWorkspace(root);
  assert.ok(invalid.errors.some((message) => message.includes('CLAUDE.md must be a hard link')));
  assert.ok(invalid.errors.some((message) => message.includes('missing README.md')));
});

test('docs gate accepts the real docs and rejects broken links', (t) => {
  const root = fixture(t);
  assert.deepEqual(verifyDocs(root).errors, []);

  const runtimeDir = join(root, '.test-assistant', 'benchmarks');
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(join(runtimeDir, 'runtime-only.md'), '# runtime\r\n\r\n[broken](not-a-repo-doc.md)');
  assert.deepEqual(verifyDocs(root).errors, []);

  const readmePath = join(root, 'README.md');
  const original = readFileSync(readmePath, 'utf8');
  writeFileSync(readmePath, original.replace(/\n$/, '\n\n[broken](missing-file.md)\n'));
  const invalid = verifyDocs(root);
  assert.ok(invalid.errors.some((message) => message.includes('broken relative link missing-file.md')));
});

test('docs gate enforces budgets, LF endings and single trailing newline', (t) => {
  const root = fixture(t);
  const agentsPath = join(root, 'AGENTS.md');
  writeFileSync(agentsPath, readFileSync(agentsPath, 'utf8') + '超'.repeat(5000));
  const testPath = join(root, 'docs', 'testing.md');
  writeFileSync(testPath, readFileSync(testPath, 'utf8') + '\n');
  const invalid = verifyDocs(root);
  assert.ok(invalid.errors.some((message) => message.includes('document exceeds budget: AGENTS.md')));
  assert.ok(invalid.errors.some((message) => message.includes('exactly one newline')));
});

test('Agent Note gate accepts the baseline and rejects unknown lifecycle or missing sections', (t) => {
  const root = fixture(t);
  assert.deepEqual(verifyAgentNotes(root).errors, []);

  const invalidDir = join(root, '.agents', 'notes', 'shipped', 'architecture');
  mkdirSync(invalidDir, { recursive: true });
  const original = readFileSync(join(root, ...NOTE.split('/')), 'utf8');
  writeFileSync(join(invalidDir, '2026-12-18-bad-lifecycle.md'), original);
  const notePath = join(root, ...NOTE.split('/'));
  writeFileSync(notePath, original.replace('## Verification', '## Check'));
  const invalid = verifyAgentNotes(root);
  assert.ok(invalid.errors.some((message) => message.includes('unknown lifecycle shipped')));
  assert.ok(invalid.errors.some((message) => message.includes('missing section ## Verification')));
});

test('packaging gate accepts the real scaffold and rejects lost BOM or launcher env clearing', (t) => {
  const root = fixture(t);
  assert.deepEqual(verifyPackaging(root).errors, []);

  const scriptPath = join(root, 'scripts', 'build-exe.ps1');
  const originalScript = readFileSync(scriptPath);
  writeFileSync(scriptPath, originalScript.subarray(3));
  assert.ok(verifyPackaging(root).errors.some((message) => message.includes('UTF-8 BOM')));
  writeFileSync(scriptPath, originalScript);

  const launcherPath = join(root, 'desktop', 'launcher', 'Program.cs');
  const originalLauncher = readFileSync(launcherPath, 'utf8');
  writeFileSync(launcherPath, originalLauncher.replace('Environment.SetEnvironmentVariable("ELECTRON_RUN_AS_NODE", null);', ''));
  assert.ok(verifyPackaging(root).errors.some((message) => message.includes('ELECTRON_RUN_AS_NODE')));
  writeFileSync(launcherPath, originalLauncher);

  const ignorePath = join(root, '.gitignore');
  const originalIgnore = readFileSync(ignorePath, 'utf8');
  writeFileSync(ignorePath, originalIgnore.replace('desktop/resources/\n', ''));
  assert.ok(verifyPackaging(root).errors.some((message) => message.includes('desktop/resources/')));
  writeFileSync(ignorePath, originalIgnore);
  assert.deepEqual(verifyPackaging(root).errors, []);
});
