/** Generate strict SHA256SUMS.txt and release notes from the built artifacts and CHANGELOG. */
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { STABLE_VERSION } from './release-version.mjs';
import { extractChangelogSection, formatChecksums, parseReleaseToolsArgs, sha256File } from './release-tools.mjs';

export async function generateReleaseArtifacts({ root, version, outDir }) {
  const repo = resolve(root);
  const chosen = version ?? JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version;
  if (typeof chosen !== 'string' || !STABLE_VERSION.test(chosen)) throw new Error(`invalid stable release version ${JSON.stringify(chosen)}`);
  const releaseDir = join(repo, 'desktop', 'release');
  const names = [`TestAssistant-Setup-${chosen}.exe`, 'TestAssistant.zip'];
  const entries = [];
  for (const name of names) {
    const file = join(releaseDir, name);
    if (!statSync(file).isFile() || statSync(file).size <= 0) throw new Error(`missing or empty release artifact: ${file}`);
    entries.push({ name, sha256: await sha256File(file), size: statSync(file).size });
  }
  const section = extractChangelogSection(readFileSync(join(repo, 'CHANGELOG.md'), 'utf8'), chosen);
  const output = resolve(outDir ?? join(repo, 'build', 'release'));
  mkdirSync(output, { recursive: true });
  const sumsPath = join(output, 'SHA256SUMS.txt');
  const notesPath = join(output, 'release-notes.md');
  writeFileSync(sumsPath, formatChecksums(entries), 'utf8');
  writeFileSync(notesPath, `${section.body}\n`, 'utf8');
  return { version: chosen, releaseDir, outDir: output, entries, sumsPath, notesPath };
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  try {
    const args = parseReleaseToolsArgs(process.argv.slice(2), { root, version: undefined, out: undefined });
    const result = await generateReleaseArtifacts({ root: resolve(args.root), version: args.version, outDir: args.out });
    for (const entry of result.entries) console.log(`release-artifacts: ${entry.name} ${entry.size} bytes sha256 ${entry.sha256}`);
    console.log(`release-artifacts: wrote ${result.sumsPath}`);
    console.log(`release-artifacts: wrote ${result.notesPath}`);
  } catch (error) { console.error(`release-artifacts: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; }
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main();
