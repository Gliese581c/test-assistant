/** Validates Agent Note paths, headers, required sections and frozen lifecycle vocabulary. */
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { listFiles } from './lib/files.mjs';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIFECYCLES = new Set(['proposed', 'implemented', 'rejected', 'archived']);
const CLASSES = new Set(['feature', 'bug-fix', 'simplification', 'architecture', 'process', 'testing']);
const REQUIRED_SECTIONS = ['## Context', '## Decision', '## Alternatives Considered', '## Consequences', '## Verification'];
const NAME_PATTERN = /^(\d{4}-\d{2}-\d{2})-([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;

/** Return Agent Note validation errors for a project root. */
export function verifyAgentNotes(root = DEFAULT_ROOT) {
  const errors = [];
  const repo = resolve(root);
  const notesDir = join(repo, '.agents', 'notes');
  if (!existsSync(join(notesDir, 'README.md'))) errors.push('missing .agents/notes/README.md');
  const notes = listFiles(notesDir, { extensions: ['.md'] });
  let active = 0;

  for (const relativePath of notes) {
    if (relativePath === 'README.md') continue;
    const absolutePath = join(notesDir, ...relativePath.split('/'));
    if (basename(relativePath).toLowerCase() === 'index.md') {
      errors.push(`${relativePath}: central indexes are forbidden; the path is the metadata`);
      continue;
    }
    const parts = relativePath.split('/');
    if (parts.length !== 3) {
      errors.push(`${relativePath}: expected {lifecycle}/{class}/yyyy-mm-dd-topic-title.md`);
      continue;
    }
    const [lifecycle, classification, filename] = parts;
    let pathValid = true;
    if (!LIFECYCLES.has(lifecycle)) {
      errors.push(`${relativePath}: unknown lifecycle ${lifecycle}`);
      pathValid = false;
    }
    if (!CLASSES.has(classification)) {
      errors.push(`${relativePath}: unknown class ${classification}`);
      pathValid = false;
    }
    const nameMatch = NAME_PATTERN.exec(filename);
    if (nameMatch === null) {
      errors.push(`${relativePath}: filename must be yyyy-mm-dd-kebab-topic.md`);
      pathValid = false;
    } else {
      const date = nameMatch[1];
      const parsed = new Date(`${date}T00:00:00Z`);
      if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
        errors.push(`${relativePath}: invalid calendar date ${date}`);
        pathValid = false;
      }
    }

    const lines = readFileSync(absolutePath, 'utf8').split('\n');
    const title = lines[0] ?? '';
    if (!/^# Agent Note: \S/.test(title)) errors.push(`${relativePath}: first line must be "# Agent Note: <title>"`);
    if ((lines[1] ?? '') !== '') errors.push(`${relativePath}: second line must be blank`);
    const allowedStatus = lifecycle === 'archived' ? new Set(['implemented', 'archived']) : new Set([lifecycle]);
    const statusMatch = /^Status: (.+)$/.exec(lines[2] ?? '');
    if (statusMatch === null || !allowedStatus.has(statusMatch[1])) {
      errors.push(`${relativePath}: third line must be "Status: ${lifecycle === 'archived' ? 'implemented' : lifecycle}"`);
    }
    for (const heading of REQUIRED_SECTIONS) {
      const start = lines.indexOf(heading);
      if (start === -1) {
        errors.push(`${relativePath}: missing section ${heading}`);
        continue;
      }
      let end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
      if (end === -1) end = lines.length;
      if (!lines.slice(start + 1, end).some((line) => line.trim() !== '')) {
        errors.push(`${relativePath}: section ${heading} must not be empty`);
      }
    }
    if (pathValid) active += 1;
  }
  if (active === 0) errors.push('.agents/notes: expected at least one path-valid Agent Note');
  return { errors };
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const result = verifyAgentNotes();
  if (result.errors.length > 0) {
    for (const error of result.errors) console.error(`verify-notes: ${error}`);
    process.exitCode = 1;
  } else {
    console.log('verify-notes: ok');
  }
}
