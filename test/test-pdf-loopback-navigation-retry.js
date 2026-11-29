#!/usr/bin/env node
import assert from 'node:assert/strict';
import { renderWithTransientLoopbackRetry } from '../dist/tools/pdf/markdown.js';
import { runIfMain } from './helpers/run-if-main.js';

const PORT = 43210;
const transient = () => new Error(`net::ERR_EMPTY_RESPONSE at http://localhost:${PORT}/index.html`);
function fakeBrowser() {
  const kept = { id: 'original' };
  const pages = [kept];
  return {
    browser: { pages: async () => [...pages] },
    add(id, failClose = false) {
      const page = {
        id, close: async () => {
          if (failClose) throw Error('close failed');
          pages.splice(pages.indexOf(page), 1);
        },
      };
      pages.push(page);
      return page;
    },
    list: () => [...pages],
  };
}

async function main() {
  {
    const fake = fakeBrowser();
    let attempts = 0;
    const result = await renderWithTransientLoopbackRetry(fake.browser, PORT, async () => {
      attempts++;
      if (attempts === 1) { fake.add('orphan'); throw transient(); }
      assert.deepEqual(fake.list().map(p => p.id), ['original']);
      return 'rendered';
    });
    assert.equal(result, 'rendered');
    assert.equal(attempts, 2);
    assert.deepEqual(fake.list().map(p => p.id), ['original']);
  }
  {
    const fake = fakeBrowser();
    let attempts = 0;
    await assert.rejects(renderWithTransientLoopbackRetry(fake.browser, PORT, async () => {
      attempts++;
      fake.add('out-of-port');
      throw new Error('net::ERR_EMPTY_RESPONSE at http://localhost:43211/index.html');
    }), /43211/);
    assert.equal(attempts, 1);
  }
  {
    const fake = fakeBrowser();
    let attempts = 0;
    const original = transient();
    await assert.rejects(renderWithTransientLoopbackRetry(fake.browser, PORT, async () => {
      attempts++;
      throw original;
    }), err => err === original);
    assert.equal(attempts, 1, 'missing orphan must not retry');
  }
  {
    const fake = fakeBrowser();
    let attempts = 0;
    const original = transient();
    await assert.rejects(renderWithTransientLoopbackRetry(fake.browser, PORT, async () => {
      attempts++;
      fake.add('uncloseable', true);
      throw original;
    }), err => err === original);
    assert.equal(attempts, 1, 'failed cleanup must not retry');
  }
  {
    const fake = fakeBrowser();
    let attempts = 0;
    const second = new Error('second navigation failed');
    await assert.rejects(renderWithTransientLoopbackRetry(fake.browser, PORT, async () => {
      attempts++;
      if (attempts === 1) { fake.add('orphan'); throw transient(); }
      throw second;
    }), err => err === second);
    assert.equal(attempts, 2, 'never retry more than once');
  }
  {
    const fake = fakeBrowser();
    let attempts = 0;
    const original = Error('PDF page script failed');
    await assert.rejects(renderWithTransientLoopbackRetry(fake.browser, PORT, async () => {
      attempts++;
      throw original;
    }), err => err === original);
    assert.equal(attempts, 1, 'do not replay content or script failures');
  }
  console.log('PASS PDF first-navigation transient recovery and negative cases');
}
runIfMain(import.meta.url, main);
