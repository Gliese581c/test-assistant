/** Fail-closed check that win-unpacked and the portable zip contain no private/runtime data and include updater code. */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseReleaseToolsArgs, verifyReleaseClean } from './release-tools.mjs';

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  try {
    const args = parseReleaseToolsArgs(process.argv.slice(2), { root, version: undefined, appDir: undefined, zip: undefined });
    const repo = resolve(args.root);
    const expectedVersion = args.version ?? JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version;
    const result = verifyReleaseClean({ root: repo, appDir: args.appDir === undefined ? undefined : resolve(repo, args.appDir), zipPath: args.zip === undefined ? undefined : resolve(repo, args.zip), expectedVersion });
    if (result.errors.length > 0) { for (const error of result.errors) console.error(`verify-release-clean: ${error}`); process.exitCode = 1; return; }
    console.log(`verify-release-clean: ok (win-unpacked ${result.summary.appEntries} entries; app.asar ${result.summary.asarEntries} files; updater sources ${result.summary.updaterSources}; zip ${result.summary.zipEntries} entries; top-level test-assistant/)`);
  } catch (error) { console.error(`verify-release-clean: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; }
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) main();
