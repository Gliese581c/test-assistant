#!/usr/bin/env node
/** Safe live OpenPencil client: one MCP session per command, always closed; never prints auth tokens. */
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const DEFAULT_PORT = 7600;
const REQUEST_TIMEOUT_MS = 30000;
const MAX_OUTPUT = 40000;

export class CliError extends Error {
  constructor(message, exitCode = 1) { super(message); this.name = 'CliError'; this.exitCode = exitCode; }
}

function parsePort(value) {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) return null;
  const port = Number(text);
  return port > 0 && port <= 65535 ? port : null;
}

export function discoveryPath(env = process.env) {
  if (env.OPENPENCIL_MCP_DISCOVERY_PATH) return resolve(env.OPENPENCIL_MCP_DISCOVERY_PATH);
  const port = parsePort(env.OPENPENCIL_MCP_PORT);
  const filename = port && port !== DEFAULT_PORT ? 'mcp-' + port + '.json' : 'mcp.json';
  if (process.platform === 'win32') return join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'OpenPencil', filename);
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'OpenPencil', filename);
  const root = env.XDG_RUNTIME_DIR ? join(env.XDG_RUNTIME_DIR, 'openpencil') : join(homedir(), '.openpencil');
  return join(root, filename);
}

export function readDiscovery(env = process.env) {
  const path = discoveryPath(env);
  if (!existsSync(path)) throw new CliError('未找到 OpenPencil discovery：' + path + '。请先启动 OpenPencil 桌面端。');
  let data;
  try { data = JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { throw new CliError('无法读取 OpenPencil discovery：' + error.message); }
  const httpPort = parsePort(data?.httpPort);
  if (!httpPort) throw new CliError('OpenPencil discovery 缺少有效 httpPort');
  return { ...data, httpPort, discoveryPath: path, authToken: typeof data.authToken === 'string' && data.authToken ? data.authToken : null };
}

function authHeaders(discovery, extra = {}) {
  return { ...(discovery.authToken ? { Authorization: 'Bearer ' + discovery.authToken } : {}), ...extra };
}

export function parseMcpBody(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch { /* fall through to SSE frames */ }
  let last = null;
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const chunk = line.slice(5).trim();
    if (!chunk || chunk === '[DONE]') continue;
    try { last = JSON.parse(chunk); } catch { /* ignore keepalive frames */ }
  }
  return last;
}

async function timedFetch(url, options, timeoutMs = REQUEST_TIMEOUT_MS) {
  try { return await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) }); }
  catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new CliError('OpenPencil 请求超时（' + timeoutMs + ' ms）');
    const cause = error?.cause?.code || error?.code || error?.message || String(error);
    throw new CliError('无法连接 OpenPencil 本地自动化服务：' + cause + '。运行 pnpm openpencil doctor 检查。');
  }
}

export async function rpc(discovery, command, args = {}, options = {}) {
  const url = 'http://127.0.0.1:' + discovery.httpPort + '/rpc';
  const response = await timedFetch(url, {
    method: 'POST', headers: authHeaders(discovery, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ command, args }),
  }, options.timeoutMs);
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* handled below */ }
  if (!response.ok) throw new CliError('OpenPencil RPC HTTP ' + response.status + '：' + String(body?.error || text || '').slice(0, 300));
  if (!body || body.ok === false) throw new CliError('OpenPencil RPC 失败：' + String(body?.error || text || '未知错误').slice(0, 500));
  return body.result;
}

export async function health(discovery) {
  const response = await timedFetch('http://127.0.0.1:' + discovery.httpPort + '/health', { headers: authHeaders(discovery) }, 5000);
  if (!response.ok) throw new CliError('OpenPencil 健康检查失败：HTTP ' + response.status);
  return response.text();
}

export function unwrapToolResult(result) {
  if (!result || typeof result !== 'object') return result;
  const text = (Array.isArray(result.content) ? result.content : []).filter((item) => item?.type === 'text').map((item) => item.text).join('\n');
  let value = text;
  if (text !== '') { try { value = JSON.parse(text); } catch { /* plain text stays text */ } }
  if (result.isError) throw new CliError('MCP 工具返回错误：' + String(typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 600));
  if (text === '') {
    const types = (Array.isArray(result.content) ? result.content : []).map((item) => item?.type === 'image' ? '[image ' + (item.mimeType || '') + ' omitted]' : item?.type || 'unknown');
    return types.length ? { content: types } : value;
  }
  return value;
}

/** One initialize -> calls -> DELETE session lifecycle. The session is always closed when callback settles. */
export async function withMcp(discovery, callback, options = {}) {
  const url = 'http://127.0.0.1:' + discovery.httpPort + '/mcp';
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  let sessionId = null;
  let nextId = 1;
  const request = async (payload) => {
    const headers = authHeaders(discovery, { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' });
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;
    const response = await timedFetch(url, { method: 'POST', headers, body: JSON.stringify(payload) }, timeoutMs);
    const idHeader = response.headers.get('mcp-session-id');
    if (idHeader) sessionId = idHeader;
    const text = await response.text();
    if (!response.ok) throw new CliError('OpenPencil MCP HTTP ' + response.status + '：' + text.slice(0, 300));
    return text === '' ? null : parseMcpBody(text);
  };
  try {
    const init = await request({ jsonrpc: '2.0', id: nextId++, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test-assistant-openpencil', version: '1.0' } } });
    if (!init || init.error || !init.result) throw new CliError('OpenPencil MCP 初始化失败：' + String(init?.error?.message || '无有效响应').slice(0, 300));
    if (!sessionId) throw new CliError('OpenPencil MCP 未返回 session id');
    await request({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    return await callback({
      callTool: async (name, args = {}) => {
        const body = await request({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } });
        if (!body || body.error) throw new CliError('MCP 错误：' + String(body?.error?.message || '无有效响应').slice(0, 500));
        return unwrapToolResult(body.result);
      },
      listTools: async () => {
        const body = await request({ jsonrpc: '2.0', id: nextId++, method: 'tools/list', params: {} });
        if (!body || body.error) throw new CliError('MCP 错误：' + String(body?.error?.message || '无有效响应').slice(0, 500));
        return body.result?.tools || [];
      },
    });
  } finally {
    if (sessionId) {
      try { await timedFetch(url, { method: 'DELETE', headers: authHeaders(discovery, { 'Mcp-Session-Id': sessionId }) }, 5000); }
      catch { /* best-effort cleanup; the server also expires idle sessions */ }
    }
  }
}

function parseCli(argv, valueFlags = [], booleanFlags = []) {
  const values = new Set(valueFlags); const booleans = new Set(booleanFlags);
  const flags = {}; const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === '--') { positional.push(...argv.slice(i + 1)); break; }
    if (!item.startsWith('--')) { positional.push(item); continue; }
    const eq = item.indexOf('=');
    const key = eq >= 0 ? item.slice(2, eq) : item.slice(2);
    if (booleans.has(key)) { flags[key] = true; continue; }
    if (!values.has(key)) throw new CliError('未知参数：--' + key);
    const value = eq >= 0 ? item.slice(eq + 1) : argv[++i];
    if (value === undefined) throw new CliError('参数 --' + key + ' 缺少值');
    flags[key] = value;
  }
  return { positional, flags };
}

function targetFlags(flags, args = {}) {
  if (flags['document-id']) args.document_id = String(flags['document-id']);
  if (flags['page-id']) args.page_id = String(flags['page-id']);
  return args;
}

function readJsonInput(raw) {
  const text = raw === '-' ? readFileSync(0, 'utf8') : raw;
  try { return JSON.parse(text || '{}'); }
  catch (error) { throw new CliError('JSON 参数无效：' + error.message); }
}

function printJson(value, io) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  io.stdout.write(text.length > MAX_OUTPUT ? text.slice(0, MAX_OUTPUT) + '\n…（输出已截断）\n' : text + '\n');
}

function summarizeDocs(value) {
  const docs = Array.isArray(value) ? value : (value?.documents || []);
  if (!docs.length) return '0 个打开文档';
  return docs.map((doc) => {
    const pages = (doc.pages || []).map((page) => page.id + '=' + page.name).join(' | ');
    return doc.id + ' ' + doc.name + ' ' + (doc.active ? '[active]' : '[inactive]') + ' 当前页=' + (doc.current_page_id || '?') + ' (' + (doc.current_page_name || '?') + ')\n    页面: ' + (pages || '无');
  }).join('\n');
}

const HELP = [
  'OpenPencil 安全客户端（每个命令一个 MCP 会话，结束自动关闭 DELETE /mcp）',
  '',
  '用法：pnpm openpencil <command> [options]',
  '  doctor                                      检查 discovery / health / MCP 会话',
  '  docs                                        列出已打开文档和页面',
  '  activate <document-id> [--page-id <id>]    激活文档/页面（避免选中 Home tab）',
  '  eval <document-id> (--code <js> | --file <file>) [--page-id <id>]',
  '  render --document-id <id> --page-id <id> <jsx-file> [--x <n>] [--y <n>]',
  '  lint [--document-id <id>] [--page-id <id>] [--allow-warnings] [--limit <n>]',
  '                                              检查 live OpenPencil（默认 errors/warnings 非零即失败）',
  '  call <tool> [json|−] [--document-id <id>] [--page-id <id>]',
  '  rpc <command> [json|−]                      直接调用 OpenPencil /rpc（用于 tool/eval 等底层命令）',
  '  snapshot --source <full.fig> --page <新页面名> --out <clean.fig>',
  '                                              用 headless CLI 只保留一个页面，生成干净 .fig',
  '  tools                                      列出 MCP 工具名',
  '  --help',
  '',
  '环境变量：OPENPENCIL_MCP_DISCOVERY_PATH 指定 discovery；OPENPENCIL_MCP_PORT 非默认端口。',
  '认证 token 只从 discovery 读取，不打印、不写日志。',
].join('\n');

export async function runCli(argv, io = { stdout: process.stdout, stderr: process.stderr, env: process.env }) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h' || command === 'help') { io.stdout.write(HELP + '\n'); return 0; }
  let discovery = null;
  const requireDiscovery = () => { if (!discovery) discovery = readDiscovery(io.env); return discovery; };
  if (command === 'doctor') {
    let ok = true;
    try {
      discovery = requireDiscovery();
      const alive = Number.isInteger(discovery.pid) ? (() => { try { process.kill(discovery.pid, 0); return true; } catch { return false; } })() : true;
      io.stdout.write('[OK] discovery: ' + discovery.discoveryPath + ' (pid=' + (discovery.pid ?? '?') + ', port=' + discovery.httpPort + ', process=' + (alive ? 'alive' : 'dead') + ')\n');
      if (!alive) ok = false;
      const h = await health(discovery);
      io.stdout.write('[OK] health: HTTP 200' + (h ? ' ' + h.trim().slice(0, 160) : '') + '\n');
      const docs = await withMcp(discovery, (client) => client.callTool('list_documents', {}));
      io.stdout.write('[OK] MCP: ' + summarizeDocs(docs).split('\n')[0] + '\n');
      io.stdout.write('[OK] MCP session closed after one command\n');
    } catch (error) { ok = false; io.stderr.write('[FAIL] ' + error.message + '\n'); }
    return ok ? 0 : 1;
  }
  if (command === 'docs') {
    const value = await withMcp(requireDiscovery(), (client) => client.callTool('list_documents', {}));
    io.stdout.write(summarizeDocs(value) + '\n'); return 0;
  }
  if (command === 'tools') {
    const tools = await withMcp(requireDiscovery(), (client) => client.listTools());
    io.stdout.write(tools.map((tool) => tool.name).join('\n') + '\n'); return 0;
  }
  if (command === 'activate') {
    const { positional, flags } = parseCli(rest, ['page-id', 'document-id']);
    const documentId = positional[0] || flags['document-id'];
    if (!documentId) throw new CliError('activate 需要 document-id');
    printJson(await rpc(requireDiscovery(), 'activate_document', targetFlags(flags, { document_id: documentId })) ?? { activated: true }, io); return 0;
  }
  if (command === 'eval') {
    const { positional, flags } = parseCli(rest, ['code', 'file', 'page-id', 'document-id']);
    const documentId = positional[0] || flags['document-id'];
    if (!documentId) throw new CliError('eval 需要 document-id');
    const code = flags.file ? readFileSync(resolve(flags.file), 'utf8') : flags.code;
    if (typeof code !== 'string') throw new CliError('eval 需要 --code 或 --file');
    printJson(await rpc(requireDiscovery(), 'eval', targetFlags(flags, { document_id: documentId, code }), { timeoutMs: 60000 }), io); return 0;
  }
  if (command === 'rpc') {
    const { positional } = parseCli(rest, []);
    if (!positional[0]) throw new CliError('rpc 需要 command 名');
    printJson(await rpc(requireDiscovery(), positional[0], readJsonInput(positional[1] ?? '{}'), { timeoutMs: 60000 }), io); return 0;
  }
  if (command === 'call') {
    const { positional, flags } = parseCli(rest, ['document-id', 'page-id']);
    if (!positional[0]) throw new CliError('call 需要 MCP 工具名');
    const args = targetFlags(flags, readJsonInput(positional[1] ?? '{}'));
    const value = await withMcp(requireDiscovery(), (client) => client.callTool(positional[0], args), { timeoutMs: 60000 });
    printJson(value, io); return 0;
  }
  if (command === 'render') {
    const { positional, flags } = parseCli(rest, ['document-id', 'page-id', 'x', 'y']);
    const documentId = flags['document-id']; const pageId = flags['page-id']; const jsxPath = positional[0];
    if (!documentId || !pageId || !jsxPath) throw new CliError('render 需要 --document-id、--page-id 与 jsx 文件');
    const jsx = readFileSync(resolve(jsxPath), 'utf8');
    const args = targetFlags(flags, { jsx });
    if (flags.x !== undefined) args.x = Number(flags.x);
    if (flags.y !== undefined) args.y = Number(flags.y);
    if ([args.x, args.y].some((value) => value !== undefined && !Number.isFinite(value))) throw new CliError('--x/--y 必须是数字');
    const value = await withMcp(requireDiscovery(), (client) => client.callTool('render', args), { timeoutMs: 120000 });
    printJson(value, io); return 0;
  }
  if (command === 'lint') {
    const { flags } = parseCli(rest, ['document-id', 'page-id', 'limit'], ['allow-warnings']);
    const limit = flags.limit === undefined ? 1000 : Number(flags.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 5000) throw new CliError('--limit 必须是 1–5000 的整数');
    const args = targetFlags(flags, { preset: 'recommended', limit });
    const value = await withMcp(requireDiscovery(), (client) => client.callTool('lint', args), { timeoutMs: 60000 });
    const issues = Array.isArray(value?.issues) ? value.issues : [];
    const errors = Number(value?.errors ?? issues.filter((item) => item.severity === 'error').length);
    const warnings = Number(value?.warnings ?? issues.filter((item) => item.severity === 'warning').length);
    io.stdout.write('OpenPencil lint: errors=' + errors + ' warnings=' + warnings + ' info=' + Number(value?.info ?? 0) + '\n');
    for (const issue of issues.filter((item) => item.severity === 'error' || item.severity === 'warning').slice(0, 40)) {
      io.stdout.write('- [' + issue.severity + '] ' + issue.rule + ': ' + issue.message + ' (' + (issue.node_name || issue.node_id || '?') + ') ' + (issue.path || '') + '\n');
    }
    if (errors > 0) { io.stderr.write('OpenPencil lint 存在 error；修复后再交付。\n'); return 1; }
    if (warnings > 0 && !flags['allow-warnings']) { io.stderr.write('OpenPencil lint 存在 warning；用 --allow-warnings 仅作诊断，不得作为交付状态。\n'); return 1; }
    return 0;
  }
  if (command === 'snapshot') {
    const { flags } = parseCli(rest, ['source', 'page', 'out']);
    if (!flags.source || !flags.page || !flags.out) throw new CliError('snapshot 需要 --source、--page、--out');
    const source = resolve(flags.source); const output = resolve(flags.out);
    if (!existsSync(source) || !statSync(source).isFile()) throw new CliError('snapshot source 不存在：' + source);
    if (source === output) throw new CliError('snapshot 的 --source 与 --out 不能是同一文件');
    mkdirSync(dirname(output), { recursive: true });
    const pageLiteral = JSON.stringify(flags.page);
    const cleanupScript = [
      'const keep = figma.root.children.find((page) => page.name === ' + pageLiteral + ');',
      "if (!keep) throw new Error('未找到目标页面：' + " + pageLiteral + ");",
      'for (const page of [...figma.root.children]) { if (page !== keep) page.remove(); }',
      'figma.currentPage = keep;',
      '({ pages: figma.root.children.length, nodes: keep.children.length, page: keep.name });',
    ].join('\n');
    const shellQuote = (value) => process.platform === 'win32' ? '"' + value + '"' : "'" + value.replace(/'/g, "'\\''") + "'";
    const commandLine = 'openpencil eval ' + shellQuote(source) + ' -o ' + shellQuote(output) + ' --stdin';
    const result = spawnSync(commandLine, { input: cleanupScript, encoding: 'utf8', shell: true, windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    if (result.error) throw new CliError('调用 openpencil CLI 失败：' + result.error.message);
    if (result.status !== 0) throw new CliError('openpencil CLI 退出码 ' + result.status + '：' + String(result.stderr || result.stdout || '').trim().slice(0, 600));
    if (!existsSync(output)) throw new CliError('snapshot 未生成输出文件');
    io.stdout.write('snapshot 已生成：' + output + '（' + statSync(output).size + ' bytes）\n');
    return 0;
  }
  throw new CliError('未知命令：' + command + '。运行 pnpm openpencil --help 查看用法。');
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  runCli(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write('openpencil: ' + (error?.message || String(error)) + '\n');
    process.exitCode = error instanceof CliError ? error.exitCode : 1;
  });
}
