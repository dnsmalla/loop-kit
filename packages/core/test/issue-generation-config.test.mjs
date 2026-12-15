import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeProjectStore, encodeProjectStore } from '../src/model.ts';

test('Issue Generation keeps its preview and explicit repository options through load/save', () => {
  const store = decodeProjectStore({
    schemaVersion: 2,
    loops: [{ id: 'l', name: 'Issue Generation', defaultKey: 'issue-generation', config: { issuePreview: true, issueTarget: 'gitlab:g/sub/p', stages: [] } }],
  });
  assert.equal(store.loops[0].config.issuePreview, true);
  assert.equal(store.loops[0].config.issueTarget, 'gitlab:g/sub/p');
  const again = decodeProjectStore(JSON.parse(encodeProjectStore(store)));
  assert.equal(again.loops[0].config.issuePreview, true);
  assert.equal(again.loops[0].config.issueTarget, 'gitlab:g/sub/p');
});
