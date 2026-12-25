/**
 * Executable newline-delimited JSON-RPC entry for the browser execution worker.
 *
 * Run from the repository root:
 *   node --disable-warning=ExperimentalWarning packages/execution/worker/src/main.ts
 *
 * stdin: one JSON request {id, method, params} per line, handled concurrently.
 * stdout: one JSON response {id, ok:true, result} or {id, ok:false, error:{code,message}} per line.
 * Diagnostics go to stderr only. stdin end or the shutdown method closes every session and exits.
 */
import { join } from 'node:path';
import { diagnoseChrome } from '../../browser-core/src/index.ts';
import { createInterface } from 'node:readline';
import { parseMaxSessions } from './pool/browser-pool.ts';
import { RpcError, isRecord } from './pool/protocol.ts';
import { WorkerService } from './pool/worker-service.ts';

type RequestId = string | number;

type RpcResponse =
  | { id: RequestId | null; ok: true; result: unknown }
  | { id: RequestId | null; ok: false; error: { code: string; message: string } };

function isValidRequestId(value: unknown): value is RequestId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function describeError(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

async function run(): Promise<void> {
  const log = (message: string): void => {
    process.stderr.write('[worker] ' + message + '\n');
  };

  const rawMax = process.env.TEST_ASSISTANT_MAX_BROWSERS;
  const maxSessions = parseMaxSessions(rawMax);
  if (rawMax !== undefined && rawMax.trim() !== '' && rawMax.trim() !== String(maxSessions)) {
    log('invalid TEST_ASSISTANT_MAX_BROWSERS=' + JSON.stringify(rawMax) + '; using ' + String(maxSessions));
  }
  const envArtifactDir = process.env.TEST_ASSISTANT_ARTIFACT_DIR?.trim();
  const baseArtifactDir = envArtifactDir !== undefined && envArtifactDir !== ''
    ? envArtifactDir
    : join(process.cwd(), '.test-assistant', 'artifacts');

  const rawHeadless = process.env.TEST_ASSISTANT_HEADLESS?.trim().toLowerCase();
  const headless = !(rawHeadless === '0' || rawHeadless === 'false' || rawHeadless === 'no' || rawHeadless === 'off');
  log('worker starting pid=' + String(process.pid) + ' node=' + process.version + ' headless=' + String(headless) + ' maxSessions=' + String(maxSessions) + ' artifactDir=' + baseArtifactDir);
  const browser = diagnoseChrome(undefined, { headless });
  if (browser.found) {
    log('browser preflight: found ' + String(browser.executable) + ' (source=' + String(browser.source) + ')');
  } else {
    log('browser preflight: NOT FOUND; install Google Chrome or Microsoft Edge, or set TEST_ASSISTANT_CHROME_PATH; checked=' + browser.checked.join(' | '));
  }
  const stdout = process.stdout;
  let exitCode = 0;
  let finishing = false;
  let stopRequested = false;
  const handlers = new Set<Promise<void>>();

  process.stdout.on('error', (error) => {
    process.stderr.write('[worker] stdout error: ' + error.message + '\n');
    process.exit(1);
  });

  const writeResponse = (response: RpcResponse): Promise<void> => new Promise((resolve) => {
    if (stdout.destroyed || stdout.writableEnded) {
      resolve();
      return;
    }
    stdout.write(JSON.stringify(response) + '\n', (error) => {
      if (error !== null && error !== undefined) log('stdout write failed: ' + error.message);
      resolve();
    });
  });

  const notify = (method: string, params: unknown): void => {
    if (stdout.destroyed || stdout.writableEnded) return;
    stdout.write(JSON.stringify({ method, params }) + '\n', (error) => {
      if (error !== null && error !== undefined) log('stdout notification failed: ' + error.message);
    });
  };

  const service = new WorkerService({
    maxSessions,
    baseArtifactDir,
    headless,
    onAction: (event) => notify('browser.action', event),
  });

  const processLine = async (line: string): Promise<boolean> => {
    let id: RequestId | null = null;
    let response: RpcResponse;
    let stop = false;
    try {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch (error) {
        throw new RpcError('INVALID_REQUEST', 'Invalid JSON: ' + (error instanceof Error ? error.message : String(error)));
      }
      if (!isRecord(parsed)) throw new RpcError('INVALID_REQUEST', 'Request must be a JSON object');
      const rawId = parsed['id'];
      if (!isValidRequestId(rawId)) throw new RpcError('INVALID_REQUEST', 'Request id must be a string or finite number');
      id = rawId;
      const method = parsed['method'];
      if (typeof method !== 'string' || method === '') {
        throw new RpcError('INVALID_REQUEST', 'Request method must be a non-empty string');
      }
      let params: Record<string, unknown> = {};
      const rawParams = parsed['params'];
      if (rawParams !== undefined) {
        if (!isRecord(rawParams)) throw new RpcError('INVALID_PARAMS', 'Request params must be a JSON object');
        params = rawParams;
      }
      stop = method === 'shutdown';
      const result = await service.handle(method, params);
      response = { id, ok: true, result: result === undefined ? null : result };
    } catch (error) {
      if (error instanceof RpcError) {
        response = { id, ok: false, error: { code: error.code, message: error.message } };
      } else {
        const message = error instanceof Error ? error.message : String(error);
        log('request failed: ' + (error instanceof Error ? (error.stack ?? message) : message));
        response = { id, ok: false, error: { code: 'INTERNAL_ERROR', message } };
      }
    }
    await writeResponse(response);
    return stop;
  };

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });

  const finish = async (): Promise<void> => {
    if (finishing) return;
    finishing = true;
    rl.removeAllListeners();
    rl.close();
    process.stdin.pause();
    try {
      await service.shutdown();
    } catch (error) {
      log('shutdown cleanup failed: ' + describeError(error));
      if (exitCode === 0) exitCode = 1;
    }
    while (handlers.size > 0) {
      await Promise.allSettled([...handlers]);
    }
    process.exit(exitCode);
  };

  rl.on('line', (rawLine) => {
    const line = rawLine.trim();
    if (line === '' || finishing) return;
    const task = (async () => {
      try {
        const stop = await processLine(line);
        if (stop) stopRequested = true;
      } catch (error) {
        log('request handler failed: ' + describeError(error));
        if (exitCode === 0) exitCode = 1;
      }
    })();
    handlers.add(task);
    void task.then(() => {
      handlers.delete(task);
      if (stopRequested) {
        void finish();
        return;
      }
      if (finishing && handlers.size === 0) void finish();
    });
  });

  rl.on('close', () => {
    void finish();
  });

  process.stdin.on('error', (error) => {
    log('stdin error: ' + error.message);
    void finish();
  });
}

await run();
