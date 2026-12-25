/** Validates Markdown relative links, line endings and documentation character budgets. */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { listFiles } from './lib/files.mjs';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LINK_PATTERN = /\[[^\]]*\]\(([^)]+)\)/g;

/** Return documentation validation errors for a project root. */
export function verifyDocs(root = DEFAULT_ROOT) {
  const errors = [];
  const repo = resolve(root);
  const budgetPath = join(repo, 'scripts', 'doc-budgets.json');
  let budgets;
  try {
    budgets = JSON.parse(readFileSync(budgetPath, 'utf8'));
  } catch (error) {
    return { errors: [`scripts/doc-budgets.json: cannot read valid JSON (${error.message})`] };
  }
  if (budgets === null || typeof budgets !== 'object' || Array.isArray(budgets)) {
    return { errors: ['scripts/doc-budgets.json: must be an object mapping relative paths to character limits'] };
  }

  let budgeted = 0;
  for (const [relativePath, maximum] of Object.entries(budgets)) {
    budgeted += 1;
    if (!Number.isInteger(maximum) || maximum <= 0) {
      errors.push(`doc-budgets.json: limit for ${relativePath} must be a positive integer`);
      continue;
    }
    const absolutePath = join(repo, relativePath);
    if (!existsSync(absolutePath)) {
      errors.push(`budgeted document is missing: ${relativePath}`);
      continue;
    }
    const characters = [...readFileSync(absolutePath, 'utf8')].length;
    if (characters > maximum) {
      errors.push(`document exceeds budget: ${relativePath} has ${characters} characters, limit ${maximum}`);
    }
  }
  if (budgeted === 0) errors.push('scripts/doc-budgets.json: at least one document must be budgeted');

  for (const relativePath of listFiles(repo, { extensions: ['.md'] })) {
    if (/^(?:build|desktop\/(?:release|resources))\//.test(relativePath)) continue;
    const absolutePath = join(repo, ...relativePath.split('/'));
    const text = readFileSync(absolutePath, 'utf8');
    if (text.includes('\r')) errors.push(`${relativePath}: Markdown must use LF line endings`);
    if (!text.endsWith('\n')) errors.push(`${relativePath}: file must end with a newline`);
    else if (text.endsWith('\n\n')) errors.push(`${relativePath}: file must end with exactly one newline`);

    for (const match of text.matchAll(LINK_PATTERN)) {
      const rawTarget = match[1].trim().replace(/^<|>$/g, '');
      if (rawTarget === '' || rawTarget.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(rawTarget)) continue;
      const rawPath = rawTarget.split('#')[0].split(/\s+(?=["'])/)[0];
      if (rawPath === '') continue;
      let decoded;
      try {
        decoded = decodeURIComponent(rawPath);
      } catch (error) {
        errors.push(`${relativePath}: invalid percent-encoding in link target ${rawTarget} (${error.message})`);
        continue;
      }
      const target = resolve(dirname(absolutePath), decoded);
      if (!existsSync(target)) errors.push(`${relativePath}: broken relative link ${rawTarget}`);
    }
  }
  return { errors };
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const result = verifyDocs();
  if (result.errors.length > 0) {
    for (const error of result.errors) console.error(`verify-docs: ${error}`);
    process.exitCode = 1;
  } else {
    console.log('verify-docs: ok');
  }
}
