import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CliError, discoveryPath, parseMcpBody, readDiscovery, runCli, withMcp } from '../openpencil.mjs';

function capture() {
  let text = '';
  return { write(chunk) { text += String(chunk); return true; }, get text() { return text; } };
}

async function startFakeOpenPencil(token = 'secret-test-token') {
  const state = { requests: [], openSessions: new Set(), deleted: [], seq: 0, lintResult: { errors: 0, warnings: 0, info: 2, issues: [] } };
  const result = (body, value, isError = false) => ({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], ...(isError ? { isError: true } : {}) } });
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    const session = req.headers['mcp-session-id'] || null;
    state.requests.push({ method: req.method, url: req.url, session, body });
    const json = (status, payload, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(payload === undefined ? '' : JSON.stringify(payload)); };
    if (req.headers.authorization !== 'Bearer ' + token) return json(401, { error: 'unauthorized' });
    if (req.url === '/health') return json(200, { status: 'ok', version: '0.18.0' });
    if (req.url === '/rpc') return json(200, { ok: true, result: { command: body.command, args: body.args } });
    if (req.url !== '/mcp') return json(404, { error: 'not found' });
    if (req.method === 'POST' && body?.method === 'initialize') {
      const id = 'sess-' + (++state.seq); state.openSessions.add(id);
      return json(200, { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fake-openpencil', version: '0.18.0' } } }, { 'mcp-session-id': id });
    }
    if (!session || !state.openSessions.has(session)) return json(400, { error: 'missing or closed session' });
    if (req.method === 'DELETE') { state.openSessions.delete(session); state.deleted.push(session); res.writeHead(204); res.end(); return; }
    if (req.method !== 'POST' || !body) return json(400, { error: 'bad request' });
    if (body.method === 'notifications/initialized') { res.writeHead(202); res.end(); return; }
    if (body.method === 'tools/list') return json(200, { jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'lint' }, { name: 'render' }, { name: 'list_documents' }] } });
    if (body.method === 'tools/call') {
      const { name, arguments: args = {} } = body.params;
      if (name === 'list_documents') return json(200, result(body, { documents: [{ id: 'doc-1', name: 'workspace-design', active: true, current_page_id: 'p1', current_page_name: 'Board', pages: [{ id: 'p1', name: 'Board' }] }] }));
      if (name === 'lint') return json(200, result(body, state.lintResult));
      if (name === 'render') return json(200, result(body, { id: 'node-1', type: 'FRAME', name: 'Rendered', args }));
      if (name === 'get_authoring_reference') return json(200, result(body, 'reference text'));
      if (name === 'fail_tool') return json(200, result(body, { error: 'tool exploded' }, true));
      return json(200, result(body, { name, args }));
    }
    return json(200, { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'method not found' } });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = mkdtempSync(join(tmpdir(), 'openpencil-mcp-test-'));
  const discovery = join(dir, 'mcp.json');
  const info = { pid: process.pid, httpPort: server.address().port, authRequired: true, authToken: token, clientToken: 'client-token', version: '0.18.0', startedAt: new Date().toISOString(), socketPath: null };
  writeFileSync(discovery, JSON.stringify(info));
  return { server, state, dir, discovery, token, close: async () => { await new Promise((resolve) => server.close(resolve)); rmSync(dir, { recursive: true, force: true }); } };
}

test('discovery helpers: env override, missing file error and MCP body parsing', (t) => {
  assert.equal(discoveryPath({ OPENPENCIL_MCP_DISCOVERY_PATH: 'C:/tmp/custom.json' }).endsWith('custom.json'), true);
  assert.throws(() => readDiscovery({ OPENPENCIL_MCP_DISCOVERY_PATH: 'C:/definitely/missing-openpencil.json' }), /未找到 OpenPencil discovery/);
  assert.deepEqual(parseMcpBody('{"jsonrpc":"2.0","id":1,"result":{}}'), { jsonrpc: '2.0', id: 1, result: {} });
  assert.deepEqual(parseMcpBody('event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"ok":true}}\n'), { jsonrpc: '2.0', id: 2, result: { ok: true } });
  assert.equal(parseMcpBody(''), null);
});

test('doctor, docs and lint close every MCP session and never print the auth token', async (t) => {
  const fake = await startFakeOpenPencil(); t.after(() => fake.close());
  const env = { OPENPENCIL_MCP_DISCOVERY_PATH: fake.discovery };
  const run = async (argv) => { const out = capture(); const err = capture(); const code = await runCli(argv, { stdout: out, stderr: err, env }); return { code, out: out.text, err: err.text }; };
  const doctor = await run(['doctor']);
  assert.equal(doctor.code, 0, doctor.err);
  assert.match(doctor.out, /\[OK\] MCP: doc-1 workspace-design \[active\]/);
  assert.match(doctor.out, /MCP session closed/);
  assert.equal(fake.state.openSessions.size, 0);
  assert.ok(fake.state.deleted.length >= 1);
  const docs = await run(['docs']);
  assert.equal(docs.code, 0);
  assert.match(docs.out, /p1=Board/);
  assert.equal(fake.state.openSessions.size, 0);
  const lint = await run(['lint', '--document-id', 'doc-1', '--page-id', 'p1']);
  assert.equal(lint.code, 0, lint.err);
  assert.match(lint.out, /errors=0 warnings=0 info=2/);
  const lintCall = fake.state.requests.find((item) => item.body?.method === 'tools/call' && item.body.params.name === 'lint');
  assert.equal(lintCall.body.params.arguments.document_id, 'doc-1');
  assert.equal(lintCall.body.params.arguments.preset, 'recommended');
  for (const text of [doctor.out, doctor.err, docs.out, docs.err, lint.out, lint.err]) assert.equal(text.includes(fake.token), false, 'token must never be printed');
  assert.equal(fake.state.openSessions.size, 0);
});

test('lint fails on warnings by default, allows diagnostic flag, and fails on errors', async (t) => {
  const fake = await startFakeOpenPencil(); t.after(() => fake.close());
  fake.state.lintResult = { errors: 0, warnings: 1, info: 2, issues: [{ severity: 'warning', rule: 'min-text-size', message: 'Text size 11px is below minimum 12px', node_name: 'label' }] };
  const env = { OPENPENCIL_MCP_DISCOVERY_PATH: fake.discovery };
  const run = async (argv) => { const out = capture(); const err = capture(); const code = await runCli(argv, { stdout: out, stderr: err, env }); return { code, out: out.text, err: err.text }; };
  const strict = await run(['lint']);
  assert.equal(strict.code, 1);
  assert.match(strict.out, /warnings=1/);
  assert.match(strict.out, /min-text-size/);
  const allowed = await run(['lint', '--allow-warnings']);
  assert.equal(allowed.code, 0, allowed.err);
  fake.state.lintResult = { errors: 1, warnings: 0, info: 0, issues: [{ severity: 'error', rule: 'broken', message: 'broken design', node_name: 'root' }] };
  const errored = await run(['lint', '--allow-warnings']);
  assert.equal(errored.code, 1);
  assert.match(errored.out, /errors=1/);
  assert.equal(fake.state.openSessions.size, 0, 'all three lint sessions must be closed');
});

test('tool errors still close the MCP session and RPC commands return target args', async (t) => {
  const fake = await startFakeOpenPencil(); t.after(() => fake.close());
  const env = { OPENPENCIL_MCP_DISCOVERY_PATH: fake.discovery };
  const io = { stdout: capture(), stderr: capture(), env };
  await assert.rejects(() => runCli(['call', 'fail_tool', '{}'], io), /MCP 工具返回错误.*tool exploded/);
  assert.equal(fake.state.openSessions.size, 0);
  const activated = await runCli(['activate', 'doc-1', '--page-id', 'p1'], { stdout: capture(), stderr: capture(), env });
  assert.equal(activated, 0);
  const rpcCall = fake.state.requests.find((item) => item.url === '/rpc');
  assert.equal(rpcCall.body.command, 'activate_document');
  assert.equal(rpcCall.body.args.document_id, 'doc-1');
  assert.equal(rpcCall.body.args.page_id, 'p1');
});

test('render reads UTF-8 JSX and passes target, coordinates and session cleanup', async (t) => {
  const fake = await startFakeOpenPencil(); t.after(() => fake.close());
  const jsxPath = join(fake.dir, 'board.jsx');
  writeFileSync(jsxPath, '<Frame name="Board" w={100} h={50}><Text size={12}>你好</Text></Frame>\n', 'utf8');
  const out = capture(); const err = capture();
  const code = await runCli(['render', '--document-id', 'doc-1', '--page-id', 'p1', jsxPath, '--x', '12', '--y', '34'], { stdout: out, stderr: err, env: { OPENPENCIL_MCP_DISCOVERY_PATH: fake.discovery } });
  assert.equal(code, 0, err.text);
  const call = fake.state.requests.find((item) => item.body?.method === 'tools/call' && item.body.params.name === 'render');
  assert.equal(call.body.params.arguments.document_id, 'doc-1');
  assert.equal(call.body.params.arguments.page_id, 'p1');
  assert.equal(call.body.params.arguments.x, 12);
  assert.equal(call.body.params.arguments.y, 34);
  assert.match(call.body.params.arguments.jsx, /你好/);
  assert.match(out.text, /node-1/);
  assert.equal(fake.state.openSessions.size, 0);
});

test('snapshot validates required arguments and missing source before invoking CLI', async () => {
  const io = { stdout: capture(), stderr: capture(), env: { OPENPENCIL_MCP_DISCOVERY_PATH: 'C:/missing.json' } };
  await assert.rejects(() => runCli(['snapshot'], io), /snapshot 需要/);
  await assert.rejects(() => runCli(['snapshot', '--source', 'C:/missing.fig', '--page', 'X', '--out', 'C:/out.fig'], io), /snapshot source 不存在/);
});
