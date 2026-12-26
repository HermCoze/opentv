import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { CanvasDocument } from '../shared/types.ts';
import { canvasFixture } from './helpers/agent-context-fixture.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

async function openCanvas(t: TestContext) {
  const { useAppStore: store, api, canvasSaves } = await loadCanvasStore(t);
  const initial = canvasFixture('a', 'v1');
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', openProjectIds: ['p'], canvases: { 'p:a': initial },
    loadAgentTasks: async () => {}, loadSessions: async () => {}, refreshCanvasMediaHealth: async () => {},
  });
  api.listJobs = async () => [];
  const { handleAppEvent, getActiveCanvas } = store.getState();
  return { store, api, canvasSaves, initial, getActiveCanvas, reconnect: () => handleAppEvent({ type: 'connected' }) };
}

test('reconnecting after a hidden remote save refreshes the active canvas without a canvas event', async t => {
  const { api, initial, reconnect, getActiveCanvas } = await openCanvas(t);
  const remote = { ...initial, revision: 'v2', name: 'Remote edit' };
  const read = t.mock.fn(async (_projectId: string, _canvasId: string) => remote);
  api.getCanvas = read;
  assert.equal(getActiveCanvas().revision, 'v1');
  reconnect();
  assert.deepEqual(read.mock.calls.map(call => call.arguments), [['p', 'a']]);
  await read.mock.calls[0].result;
  assert.equal(getActiveCanvas(), remote);
});

test('reconnecting defers the canvas read until pending local edits are saved', async t => {
  const { store, api, canvasSaves, initial, reconnect, getActiveCanvas } = await openCanvas(t);
  const edit = { ...initial, name: 'Local edit' };
  const saved = { ...edit, revision: 'v3' };
  store.setState({ canvases: { 'p:a': edit } });
  api.saveCanvas = async () => saved;
  const read = t.mock.fn(async () => saved);
  api.getCanvas = read;
  await store.getState().saveActiveCanvas();
  reconnect();
  assert.equal(read.mock.callCount(), 0);
  assert.equal(getActiveCanvas(), edit);
  assert.equal(await canvasSaves.flushAll(), true);
  assert.equal(read.mock.callCount(), 1);
  assert.deepEqual(getActiveCanvas(), saved);
});

test('a late reconnect response cannot replace an edit already saved during the read', async t => {
  const { store, api, canvasSaves, initial, reconnect, getActiveCanvas } = await openCanvas(t);
  const response = Promise.withResolvers<CanvasDocument>();
  const read = t.mock.fn(() => response.promise);
  api.getCanvas = read;
  reconnect();
  assert.equal(read.mock.callCount(), 1);
  const edit = { ...initial, name: 'Local edit' };
  store.setState({ canvases: { 'p:a': edit } });
  api.saveCanvas = async () => ({ ...edit, revision: 'v3' });
  await store.getState().saveActiveCanvas(true);
  assert.equal(canvasSaves.hasUnsavedChanges(), false);
  response.resolve({ ...initial, revision: 'v2', name: 'Stale response' });
  await response.promise;
  assert.equal(getActiveCanvas().name, 'Local edit');
  assert.equal(getActiveCanvas().revision, 'v3');
});
