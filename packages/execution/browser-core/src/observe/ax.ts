/**
 * Accessibility snapshot helpers adapted from brower-use/src/dom/ax.ts.
 * Projects Chrome's full AX tree to the interesting role/name/ignored nodes.
 */
import type { TsBrowserSession } from '../browser/session.ts';

export interface AxNode {
  nodeId: string;
  role: string;
  name: string;
  ignored: boolean;
  properties: Record<string, unknown>;
}

export interface AxSummaryNode extends AxNode {
  depth: number;
}

export interface AxSummaryOptions {
  maxNodes?: number;
  interestingOnly?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function getAxTree(session: TsBrowserSession): Promise<AxNode[]> {
  await session.command('Accessibility.enable');
  const result = await session.command<Record<string, unknown>>('Accessibility.getFullAXTree');
  const rawNodes = Array.isArray(result.nodes) ? result.nodes : [];
  const nodes: AxNode[] = [];
  for (const raw of rawNodes) {
    if (!isRecord(raw)) continue;
    const role = isRecord(raw.role) ? raw.role.value : undefined;
    const name = isRecord(raw.name) ? raw.name.value : undefined;
    const properties: Record<string, unknown> = {};
    if (Array.isArray(raw.properties)) {
      for (const property of raw.properties) {
        if (!isRecord(property)) continue;
        const key = typeof property.name === 'string' ? property.name : '';
        if (key === '') continue;
        const value = isRecord(property.value) ? property.value.value : undefined;
        properties[key] = value ?? null;
      }
    }
    nodes.push({
      nodeId: typeof raw.nodeId === 'string' ? raw.nodeId : String(raw.nodeId ?? ''),
      role: typeof role === 'string' ? role : '',
      name: typeof name === 'string' ? name : '',
      ignored: raw.ignored === true,
      properties,
    });
  }
  return nodes;
}

/** Flatten an AX tree into readable summary nodes (skips empty/ignored nodes by default). */
export function summarizeAxTree(nodes: AxNode[], options: AxSummaryOptions = {}): AxSummaryNode[] {
  const maxNodes = Math.max(1, Math.min(Math.trunc(options.maxNodes ?? 200), 2000));
  const interestingOnly = options.interestingOnly ?? true;
  const out: AxSummaryNode[] = [];
  for (const node of nodes) {
    if (node.role === 'StaticText' || node.role === 'InlineTextBox' || node.role === 'generic') continue;
    if (interestingOnly && node.ignored) continue;
    if (node.name === '' && node.role === '') continue;
    out.push({ ...node, depth: 0 });
    if (out.length >= maxNodes) break;
  }
  return out;
}

/** Render AX nodes as role "name" lines. */
export function formatAxTree(nodes: AxNode[]): string {
  return nodes.map((node) => node.role + (node.name !== '' ? ' "' + node.name + '"' : '') + (node.ignored ? ' (ignored)' : '')).join('\n');
}
