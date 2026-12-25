/** Single-source release version validation (stable SemVer manifests + optional git tag). */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const RELEASE_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function parseReleaseTag(tag) {
  if (typeof tag !== 'string') throw new Error('release tag must be a string');
  const match = RELEASE_TAG.exec(tag);
  if (match === null) throw new Error(`invalid release tag ${JSON.stringify(tag)}: expected stable vX.Y.Z`);
  return `${match[1]}.${match[2]}.${match[3]}`;
}

export function version4(version) {
  if (typeof version !== 'string' || !STABLE_VERSION.test(version)) throw new Error(`invalid stable version ${JSON.stringify(version)}`);
  return `${version}.0`;
}

function readUtf8(path, errors, label) {
  try { return readFileSync(path, 'utf8'); } catch (error) { errors.push(`${label}: cannot read (${error instanceof Error ? error.message : String(error)})`); return null; }
}

function readJsonVersion(path, errors, label) {
  const text = readUtf8(path, errors, label);
  if (text === null) return null;
  try { const value = JSON.parse(text).version; return typeof value === 'string' ? value : null; } catch (error) { errors.push(`${label}: invalid JSON (${error instanceof Error ? error.message : String(error)})`); return null; }
}

function readMatch(text, pattern) {
  return text === null ? null : (pattern.exec(text)?.[1] ?? null);
}

function escapeRegExp(value) { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/** Validate all committed manifests (and CHANGELOG release heading when tag is supplied). */
export function checkReleaseVersions(root, options = {}) {
  const repo = resolve(root);
  const errors = [];
  const rootPackagePath = join(repo, 'package.json');
  const rootVersion = readJsonVersion(rootPackagePath, errors, 'package.json');
  if (rootVersion !== null && !STABLE_VERSION.test(rootVersion)) errors.push(`package.json: invalid stable SemVer version ${JSON.stringify(rootVersion)}`);
  let tagVersion = null;
  if (options.tag !== undefined) {
    try { tagVersion = parseReleaseTag(options.tag); } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
    if (tagVersion !== null && rootVersion !== null && tagVersion !== rootVersion) errors.push(`tag ${options.tag}: version ${tagVersion} does not match package.json ${rootVersion}`);
  }
  const expected = tagVersion ?? (rootVersion !== null && STABLE_VERSION.test(rootVersion) ? rootVersion : null);
  if (expected === null) return { errors, version: null, tag: options.tag ?? null };
  const observed = [];
  const add = (label, value) => {
    if (value === null) { if (!errors.some((item) => item.startsWith(label + ':'))) errors.push(`${label}: version missing or unreadable`); return; }
    observed.push({ label, value });
    if (value !== expected) errors.push(`${label}: version ${value} != expected ${expected}`);
  };
  add('package.json', rootVersion);
  add('desktop/package.json', readJsonVersion(join(repo, 'desktop/package.json'), errors, 'desktop/package.json'));
  const lockLabel = 'desktop/package-lock.json';
  const lockText = readUtf8(join(repo, lockLabel), errors, lockLabel);
  let lock = null;
  if (lockText !== null) { try { lock = JSON.parse(lockText); } catch (error) { errors.push(`${lockLabel}: invalid JSON (${error instanceof Error ? error.message : String(error)})`); } }
  if (lock !== null) {
    add(`${lockLabel} version`, typeof lock.version === 'string' ? lock.version : null);
    add(`${lockLabel} packages[""]`, typeof lock.packages?.['']?.version === 'string' ? lock.packages[''].version : null);
  }
  const pyproject = 'apps/assistant/pyproject.toml';
  add(`${pyproject} version`, readMatch(readUtf8(join(repo, pyproject), errors, pyproject), /^version\s*=\s*["']([^"']+)["']\s*$/m));
  const initPath = 'apps/assistant/src/test_assistant/__init__.py';
  add(`${initPath} __version__`, readMatch(readUtf8(join(repo, initPath), errors, initPath), /^__version__\s*=\s*["']([^"']+)["']\s*$/m));
  for (const relative of ['packages/execution/worker/package.json', 'packages/execution/browser-core/package.json']) add(relative, readJsonVersion(join(repo, relative), errors, relative));
  const browserIndex = 'packages/execution/browser-core/src/index.ts';
  add(`${browserIndex} BROWSER_CORE_VERSION`, readMatch(readUtf8(join(repo, browserIndex), errors, browserIndex), /BROWSER_CORE_VERSION\s*=\s*["']([^"']+)["']/));
  if (options.tag !== undefined && tagVersion !== null) {
    const changelog = readUtf8(join(repo, 'CHANGELOG.md'), errors, 'CHANGELOG.md');
    const heading = new RegExp(`^## \\[v${escapeRegExp(tagVersion)}\\] - \\d{4}-\\d{2}-\\d{2}\\s*$`, 'm');
    if (changelog !== null && !heading.test(changelog)) errors.push(`CHANGELOG.md: missing released section ## [v${tagVersion}] - YYYY-MM-DD`);
  }
  return { errors, version: expected, tag: options.tag ?? null, versions: observed };
}

function parseArgs(argv) {
  const result = { root: resolve(dirname(fileURLToPath(import.meta.url)), '..'), tag: undefined, githubOutput: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tag') { if (i + 1 >= argv.length) throw new Error('--tag requires a value'); result.tag = argv[++i]; }
    else if (arg === '--root') { if (i + 1 >= argv.length) throw new Error('--root requires a value'); result.root = resolve(argv[++i]); }
    else if (arg === '--github-output') result.githubOutput = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return result;
}

async function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (error) { console.error(String(error instanceof Error ? error.message : error)); process.exitCode = 1; return; }
  const result = checkReleaseVersions(args.root, args.tag === undefined ? {} : { tag: args.tag });
  if (result.errors.length > 0) { for (const error of result.errors) console.error(`release-version: ${error}`); process.exitCode = 1; return; }
  if (result.version === null) { console.error('release-version: no valid version found'); process.exitCode = 1; return; }
  const outputs = { version: result.version, version4: version4(result.version), tag: `v${result.version}` };
  if (args.githubOutput) {
    if (!process.env.GITHUB_OUTPUT) { console.error('release-version: --github-output requires GITHUB_OUTPUT'); process.exitCode = 1; return; }
    appendFileSync(process.env.GITHUB_OUTPUT, `${Object.entries(outputs).map(([key, value]) => `${key}=${value}`).join('\n')}\n`, 'utf8');
  }
  console.log(`release-version: ok ${outputs.tag} (${outputs.version4}) across ${result.versions.length} version fields`);
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main();
