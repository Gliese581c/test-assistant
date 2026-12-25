import test from 'node:test';
import assert from 'node:assert/strict';
import { formatAxTree, getAxTree, summarizeAxTree } from '../src/index.ts';

test('AX snapshot projects roles, names, ignored state and properties', async () => {
  const fakeSession = {
    async command(method) {
      if (method === 'Accessibility.enable') return {};
      return {
        nodes: [
          { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Demo' }, ignored: false, properties: [] },
          { nodeId: '2', role: { value: 'button' }, name: { value: 'Save' }, ignored: false, properties: [{ name: 'disabled', value: { value: false } }] },
          { nodeId: '3', role: { value: 'StaticText' }, name: { value: 'Saved' }, ignored: false, properties: [] },
          { nodeId: '4', role: { value: 'generic' }, name: { value: '' }, ignored: true, properties: [] },
        ],
      };
    },
  };
  const nodes = await getAxTree(fakeSession);
  assert.equal(nodes.length, 4);
  assert.equal(nodes[1].properties.disabled, false);
  const summary = summarizeAxTree(nodes);
  assert.deepEqual(summary.map((node) => node.role + ':' + node.name), ['RootWebArea:Demo', 'button:Save']);
  assert.equal(formatAxTree(summary), 'RootWebArea "Demo"\nbutton "Save"');
});
