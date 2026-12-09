import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { pageHarness } from './stand-ins/page-harness.mjs';

const seen = { shots: /** @type {string[]} */ ([]), waiting: '', read: /** @type {unknown} */ (null) };
const page = pageHarness({ file: 'connectors-page', seen, size: { width: 1280, height: 900 }, args: ['storage'],
  front: async home => ({ url: home.url, close: async () => undefined }) });
/** @type {Awaited<ReturnType<typeof page.open>>} */
let opened;

before(async () => {
  opened = await page.open();
});
after(() => page.close());

/** @param {string} seg */
const chosen = seg => `document.querySelector('[data-cn-seg="${seg}"]')?.getAttribute('aria-selected') === 'true'`;
const ADDING = `Boolean(document.querySelector('[data-cn-area="adding"]'))`;

describe('connectors-page', () => {
  before(async () => {
    opened = await page.journey('connectors-page');
  });

  test('C1: a click on Not connected or Connected shows that list at once, and the address says which', async () => {
    const { chrome } = opened;
    await chrome.load('#view=connectors', '');
    await chrome.until(`${chosen('connected')} && document.querySelector('[data-cn-area]')`, 'Connected drawn first, the home having streams');
    assert.equal(await chrome.evaluate(ADDING), false, 'no adding row on Connected');

    await page.click('[data-cn-seg="not"]');
    await chrome.until(`${chosen('not')} && ${ADDING}`, 'Not connected drawn on its click');
    assert.match(decodeURIComponent(await chrome.evaluate('location.hash')), /seg=not/u);

    await page.click('[data-cn-seg="connected"]');
    await chrome.until(`${chosen('connected')} && !${ADDING}`, 'Connected drawn again on its click');
  });
});
