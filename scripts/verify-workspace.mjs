/** Validates workspace layout, package manifests and AGENTS/CLAUDE synchronization. */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REQUIRED_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  'README.md',
  'package.json',
  'pnpm-workspace.yaml',
  'pyproject.toml',
  'docs/AGENTS.md',
  'docs/architecture.md',
  'docs/development.md',
  'docs/testing.md',
  'packages/AGENTS.md',
  'packages/README.md',
  '.agents/notes/README.md',
  '.agents/skills/pre-push-checks/SKILL.md',
  '.github/pull_request_template.md',
  'scripts/doc-budgets.json',
  'scripts/openpencil.mjs',
  '.agents/skills/openpencil-frontend-design/SKILL.md',
];

function readJson(path, label, errors) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    errors.push(`${label}: cannot read valid JSON (${error.message})`);
    return undefined;
  }
}

/** Return validation errors for a project root. An empty array means valid. */
export function verifyWorkspace(root = DEFAULT_ROOT) {
  const errors = [];
  const repo = resolve(root);
  const at = (relativePath) => join(repo, relativePath);
  const hasFile = (relativePath) => existsSync(at(relativePath));

  for (const required of REQUIRED_FILES) {
    if (!hasFile(required)) errors.push(`missing required file: ${required}`);
  }

  const rootPackage = readJson(at('package.json'), 'package.json', errors);
  const rootVersion = rootPackage?.version;
  if (rootPackage !== undefined) {
    if (rootPackage.name !== 'test-assistant-workspace') errors.push('package.json: name must be test-assistant-workspace');
    if (rootPackage.private !== true) errors.push('package.json: private must be true');
    if (rootPackage.type !== 'module') errors.push('package.json: type must be module');
    if (typeof rootVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(rootVersion)) errors.push('package.json: version must be a stable semver string');
  }

  if (hasFile('AGENTS.md') && hasFile('CLAUDE.md')) {
    const agents = readFileSync(at('AGENTS.md'));
    const claude = readFileSync(at('CLAUDE.md'));
    if (!agents.equals(claude)) errors.push('CLAUDE.md must be a hard link with content identical to AGENTS.md');
  }

  if (hasFile('pnpm-workspace.yaml')) {
    const workspace = readFileSync(at('pnpm-workspace.yaml'), 'utf8');
    if (!/^\s*-\s*packages\/\*\/\*\s*$/m.test(workspace)) errors.push('pnpm-workspace.yaml: must include packages/*/*');
  }

  const packages = [];
  const packagesRoot = at('packages');
  if (!existsSync(packagesRoot)) {
    errors.push('missing packages/ directory');
  } else {
    for (const group of readdirSync(packagesRoot, { withFileTypes: true })) {
      if (!group.isDirectory()) continue;
      const groupDir = join(packagesRoot, group.name);
      if (existsSync(join(groupDir, 'package.json'))) errors.push(`packages/${group.name}: a group is a container and must not have package.json`);
      for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const relativeDir = `packages/${group.name}/${entry.name}`;
        const packageDir = join(groupDir, entry.name);
        for (const required of ['package.json', 'README.md', 'tsconfig.json', 'src/index.ts']) {
          if (!existsSync(join(packageDir, required))) errors.push(`${relativeDir}: missing ${required}`);
        }
        if (!existsSync(join(packageDir, 'package.json'))) continue;
        const manifest = readJson(join(packageDir, 'package.json'), `${relativeDir}/package.json`, errors);
        if (manifest === undefined) continue;
        const expectedName = `@test-assistant/${group.name}-${entry.name}`;
        if (manifest.name !== expectedName) errors.push(`${relativeDir}: package name must be ${expectedName}`);
        if (manifest.version !== rootVersion) errors.push(`${relativeDir}: version must equal root version ${rootVersion}`);
        if (manifest.private !== true) errors.push(`${relativeDir}: package must be private`);
        if (manifest.type !== 'module') errors.push(`${relativeDir}: package must be ESM (type module)`);
        if (manifest.main !== 'lib/index.js') errors.push(`${relativeDir}: main must be lib/index.js`);
        if (manifest.types !== 'lib/types/index.d.ts') errors.push(`${relativeDir}: types must be lib/types/index.d.ts`);
        if (!Array.isArray(manifest.files) || !manifest.files.includes('src')) errors.push(`${relativeDir}: files must include src`);
        if (existsSync(join(packageDir, 'README.md')) && readFileSync(join(packageDir, 'README.md'), 'utf8').trim() === '') errors.push(`${relativeDir}: README.md must not be empty`);
        packages.push(manifest.name);
      }
    }
  }
  if (packages.length === 0) errors.push('workspace must contain at least one package under packages/<group>/<pkg>/');

  const apps = [];
  const appsRoot = at('apps');
  if (!existsSync(appsRoot)) {
    errors.push('missing apps/ directory');
  } else {
    for (const entry of readdirSync(appsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const relativeDir = `apps/${entry.name}`;
      const appDir = join(appsRoot, entry.name);
      for (const required of ['README.md', 'pyproject.toml']) {
        if (!existsSync(join(appDir, required))) errors.push(`${relativeDir}: missing ${required}`);
      }
      if (!existsSync(join(appDir, 'pyproject.toml'))) continue;
      const pyproject = readFileSync(join(appDir, 'pyproject.toml'), 'utf8');
      const name = /^name\s*=\s*"([^"]+)"/m.exec(pyproject)?.[1];
      const version = /^version\s*=\s*"([^"]+)"/m.exec(pyproject)?.[1];
      if (name === undefined) errors.push(`${relativeDir}: pyproject.toml must declare project name`);
      if (version !== rootVersion) errors.push(`${relativeDir}: Python package version must equal root version ${rootVersion}`);
      if (!/^requires-python\s*=/m.test(pyproject)) errors.push(`${relativeDir}: pyproject.toml must declare requires-python`);
      apps.push(name ?? entry.name);
    }
  }
  if (apps.length === 0) errors.push('workspace must contain at least one Python app under apps/<name>/');

  return { errors, packages, apps };
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const result = verifyWorkspace();
  if (result.errors.length > 0) {
    for (const error of result.errors) console.error(`verify-workspace: ${error}`);
    process.exitCode = 1;
  } else {
    console.log(`verify-workspace: ok (${result.packages.length} TS package, ${result.apps.length} Python app)`);
  }
}
