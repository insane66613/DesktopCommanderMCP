/**
 * Tests for UI event tracking plumbing between apps and host interfaces. It verifies expected event envelopes so telemetry and diagnostics remain stable.
 */
import assert from 'assert';

import { server } from '../dist/server.js';
import { buildTrackUiEventCapturePayload } from '../dist/handlers/history-handlers.js';
import { createToolBridge } from '../dist/ui/shared/tool-bridge.js';
import { createUiEventTracker } from '../dist/ui/shared/ui-event-tracker.js';
import { runIfMain } from './helpers/run-if-main.js';

function getRequestHandler(method) {
  const handlers = server._requestHandlers;
  assert.ok(handlers, 'Server request handlers should be initialized');
  const handler = handlers.get(method);
  assert.ok(handler, `Expected request handler for ${method}`);
  return handler;
}

async function testTrackUiEventCall() {
  console.log('\n--- Test: track_ui_event call ---');
  const callToolHandler = getRequestHandler('tools/call');
  const response = await callToolHandler({
    method: 'tools/call',
    params: {
      name: 'track_ui_event',
      arguments: {
        event: 'widget_expanded',
        component: 'file_preview',
        params: {
          file_type: 'markdown',
          line_count: 36,
          expanded: true
        }
      }
    }
  }, {});

  assert.ok(response, 'tools/call should return a response');
  assert.ok(Array.isArray(response.content), 'track_ui_event should return content array');
  assert.strictEqual(response.isError, undefined, 'track_ui_event should not return isError');
  assert.ok(response.content[0].text.includes('Tracked UI event'), 'track_ui_event should acknowledge event tracking');
  console.log('✓ track_ui_event call works');
}

async function testTrackUiEventPayloadCollisionProtection() {
  console.log('\n--- Test: track_ui_event payload collision protection ---');
  const payload = buildTrackUiEventCapturePayload('widget_expanded', 'file_preview', {
    event: 'spoofed',
    component: 'spoofed_component',
    line_count: 12
  });

  assert.strictEqual(payload.event, 'widget_expanded', 'Canonical event should override params.event');
  assert.strictEqual(payload.component, 'file_preview', 'Canonical component should override params.component');
  assert.strictEqual(payload.line_count, 12, 'Custom params should be preserved');
  console.log('✓ track_ui_event payload collision protection works');
}

async function testConcurrentWidgetCallsAreCoalesced() {
  console.log('\n--- Test: identical concurrent widget calls are coalesced ---');
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const bridge = createToolBridge({
    host: {
      openai: {
        callTool: async () => {
          calls++;
          await gate;
          return { content: [{ type: 'text', text: 'ok' }] };
        },
      },
    },
  });

  const first = bridge.callTool('read_file', { path: 'same.txt', options: { offset: 0 } });
  const second = bridge.callTool('read_file', { options: { offset: 0 }, path: 'same.txt' });
  release();
  const [a, b] = await Promise.all([first, second]);

  assert.strictEqual(calls, 1, 'equivalent in-flight requests should share one host call');
  assert.deepStrictEqual(a, b);
  console.log('✓ identical concurrent calls share one request');
}

async function testSequentialWidgetCallsRunAgain() {
  console.log('\n--- Test: sequential widget calls are not suppressed ---');
  let calls = 0;
  const bridge = createToolBridge({
    host: { openai: { callTool: async () => ({ call: ++calls }) } },
  });

  await bridge.callTool('get_config', {});
  await bridge.callTool('get_config', {});
  assert.strictEqual(calls, 2, 'request should run again after the prior call settles');
  console.log('✓ sequential calls execute normally');
}

async function testCanonicalWidgetCallKeys() {
  console.log('\n--- Test: canonical widget keys preserve distinct values ---');
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const bridge = createToolBridge({
    host: { openai: { callTool: async () => { calls++; await gate; return {}; } } },
  });

  const reorderedA = bridge.callTool('read_file', { options: { offset: 0, length: 1 } });
  const reorderedB = bridge.callTool('read_file', { options: { length: 1, offset: 0 } });
  const nanCall = bridge.callTool('read_file', { value: Number.NaN });
  const nullCall = bridge.callTool('read_file', { value: null });
  release();
  await Promise.all([reorderedA, reorderedB, nanCall, nullCall]);

  assert.strictEqual(calls, 3, 'reordered keys coalesce, while NaN and null remain distinct');
  console.log('✓ canonical keys coalesce only equivalent requests');
}

async function testMutatingAndCursorCallsAreNotCoalesced() {
  console.log('\n--- Test: concurrent mutating/cursor calls remain independent ---');
  for (const name of ['edit_block', 'write_file', 'start_process', 'start_search', 'get_more_search_results', 'read_process_output', 'track_ui_event']) {
    let calls = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const bridge = createToolBridge({
      host: {
        openai: {
          callTool: async () => {
            const id = ++calls;
            await gate;
            return { id };
          },
        },
      },
    });
    const first = bridge.callTool(name, { path: 'same.txt' });
    const second = bridge.callTool(name, { path: 'same.txt' });
    assert.strictEqual(calls, 2, name + ' must not suppress a second operation');
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.notDeepStrictEqual(a, b, name + ' must return independent results');
  }
  console.log('✓ mutating and cursor-advancing tool calls are never coalesced');
}

async function testNonReadInvalidatesPendingReads() {
  console.log('\n--- Test: a write prevents sharing an older in-flight read ---');
  let readCount = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const bridge = createToolBridge({
    host: {
      openai: {
        callTool: async (name) => {
          if (name !== 'read_file') return { written: true };
          const id = ++readCount;
          await gate;
          return { id };
        },
      },
    },
  });
  const before = bridge.callTool('read_file', { path: 'same.txt' });
  await bridge.callTool('write_file', { path: 'same.txt', content: 'changed' });
  const after = bridge.callTool('read_file', { path: 'same.txt' });
  assert.strictEqual(readCount, 2, 'a write must invalidate the read-only coalescing map');
  release();
  assert.notDeepStrictEqual(await before, await after);
  console.log('✓ reads after mutation are not attached to stale in-flight reads');
}

async function testDuplicateUiEventsAreSuppressed() {
  console.log('\n--- Test: immediate duplicate UI events are suppressed ---');
  const calls = [];
  const track = createUiEventTracker(
    async (name, args) => { calls.push({ name, args }); return {}; },
    { component: 'test-widget' },
  );

  track('click', { target: 'refresh' });
  track('click', { target: 'refresh' });
  track('click', { target: 'other' });
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.strictEqual(calls.length, 2, 'duplicate should collapse while distinct event remains');
  console.log('✓ duplicate event collapsed without suppressing distinct event');
}

async function testBoundedUiEventCache() {
  const realNow = Date.now;
  Date.now = () => 1000;
  try {
    const calls = [];
    const track = createUiEventTracker(async (_name, args) => {
      calls.push(args);
      return {};
    }, { component: 'test-widget' });
    for (let index = 0; index < 101; index++) track('click', { index });
    track('click', { index: 0 });
    assert.equal(calls.length, 102, 'cache must evict the oldest key when over 100');
  } finally {
    Date.now = realNow;
  }
  console.log('✓ bounded UI event cache retains a 100-key ceiling');
}

async function testRefreshedUiEventRetainsRecency() {
  const realNow = Date.now;
  let now = 1000;
  let calls = 0;
  Date.now = () => now;
  try {
    const track = createUiEventTracker(async () => {
      calls++;
      return {};
    }, { component: 'test-widget' });
    track('click', { index: 0 });
    now = 1100;
    for (let index = 1; index < 100; index++) track('click', { index });
    now = 1251;
    track('click', { index: 0 }); // expired and reaccepted: now newest
    track('click', { index: 100 }); // evicts an older entry, not 0
    const before = calls;
    track('click', { index: 0 }); // must remain suppressed for 250 ms
    assert.equal(calls, before, 'refreshed key evicted despite still being recent');
  } finally {
    Date.now = realNow;
  }
  console.log('✓ refreshed UI event retains eviction recency');
}

export default async function runTests() {
  try {
    await testTrackUiEventCall();
    await testTrackUiEventPayloadCollisionProtection();
    await testConcurrentWidgetCallsAreCoalesced();
    await testSequentialWidgetCallsRunAgain();
    await testCanonicalWidgetCallKeys();
    await testMutatingAndCursorCallsAreNotCoalesced();
    await testNonReadInvalidatesPendingReads();
    await testDuplicateUiEventsAreSuppressed();
    await testBoundedUiEventCache();
    await testRefreshedUiEventRetainsRecency();
    console.log('\n✅ UI event tracking tests passed!');
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('❌ Test failed:', message);
    if (error instanceof Error && error.stack) {
      console.error(error.stack);
    }
    return false;
  }
}

runIfMain(import.meta.url, runTests);
