/** Shared filesystem helpers for repository verification gates. */
import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export const IGNORED_DIRECTORIES = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.ruff_cache',
  '.mypy_cache',
  '.test-assistant',
  'lib',
  'dist',
  'coverage',
]);

/** Convert a native path to the repository's forward-slash relative form. */
export function toPosix(value) {
  return value.split(sep).join('/');
}

/** Return repository-relative POSIX paths for files under `root`, in stable order. */
export function listFiles(root, { extensions = null, skipDirectories = IGNORED_DIRECTORIES } = {}) {
  const found = [];
  const visit = (directory) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!skipDirectories.has(entry.name)) visit(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      if (extensions !== null && !extensions.some((extension) => entry.name.endsWith(extension))) continue;
      found.push(toPosix(relative(root, absolute)));
    }
  };
  visit(root);
  return found;
}
