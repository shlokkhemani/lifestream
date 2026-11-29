// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchLink } from '../lib/link.mjs';
import { machineFor, openRunner } from './harness.mjs';

/**
 * @param {string} words
 * @returns {Buffer}
 */
function pdfOf(words) {
  const stream = `BT /F1 18 Tf 20 100 Td (${words}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let text = '%PDF-1.4\n';
  const offsets = objects.map((object, at) => {
    const offset = text.length;
    text += `${at + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = text.length;
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  text += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text, 'latin1');
}

/**
 * @param {Record<string, { status?: number, type?: string, body?: Buffer | string, location?: string }>} pages
 * @returns {{ get: import('../lib/link.mjs').Get, asked: string[] }}
 */
function served(pages) {
  /** @type {string[]} */
  const asked = [];
  return {
    asked,
    get: async url => {
      asked.push(url.href);
      const page = pages[url.href];
      if (page === undefined) return { status: 404, headers: {}, body: Buffer.alloc(0) };
      return { status: page.status ?? 200, headers: { 'content-type': page.type ?? 'text/html', ...(page.location === undefined ? {} : { location: page.location }) },
        body: Buffer.isBuffer(page.body) ? page.body : Buffer.from(page.body ?? '', 'utf8') };
    },
  };
}

test('a link is read into text: a page\'s main words and title, a PDF\'s text, a Google Doc as its export; a sign-in page, an unread file type and an error status are refused', async () => {
  const { get, asked } = served({
    'https://example.com/trip': { body: '<html><head><title>A trip &amp; a plan</title></head><body><nav>Menu</nav><main><h1>Day one</h1><p>Walk to the lighthouse.</p></main><footer>Foot</footer></body></html>' },
    'https://example.com/tickets.pdf': { type: 'application/pdf', body: pdfOf('Lighthouse tickets') },
    'https://docs.google.com/document/d/doc-0001/export?format=txt': { type: 'text/plain', body: 'The doc, as text.' },
    'https://example.com/private': { status: 302, location: 'https://accounts.google.com/ServiceLogin' },
    'https://example.com/song.mp3': { type: 'audio/mpeg', body: 'ID3' },
    'https://example.com/gone': { status: 410 },
  });
  assert.deepEqual(await fetchLink('https://example.com/trip', { get }), { url: 'https://example.com/trip', type: 'a page', title: 'A trip & a plan', text: 'Day one\nWalk to the lighthouse.' });
  const pdf = await fetchLink('https://example.com/tickets.pdf', { get });
  assert.deepEqual([pdf.type, pdf.title], ['a PDF of 1 pages', null]);
  assert.match(pdf.text, /Lighthouse tickets/u);
  assert.deepEqual(await fetchLink('https://docs.google.com/document/d/doc-0001/edit', { get }),
    { url: 'https://docs.google.com/document/d/doc-0001/export?format=txt', type: 'text/plain', title: null, text: 'The doc, as text.' });
  await assert.rejects(fetchLink('https://example.com/private', { get }), /needs a sign-in/u);
  await assert.rejects(fetchLink('https://example.com/song.mp3', { get }), /audio\/mpeg file of 3 bytes/u);
  await assert.rejects(fetchLink('https://example.com/gone', { get }), /example\.com answered 410/u);
  assert.ok(!asked.includes('https://accounts.google.com/ServiceLogin'), 'the sign-in page is never opened');
});

test('fetch_link over the protocol: a loopback, a private and a tailnet address are refused before any connection, and so is a name that resolves to one', async () => {
  const machine = await machineFor();
  const runner = await openRunner({ machine });
  const links = { l1: 'http://127.0.0.1:1/', l2: 'http://[::1]:1/', l3: 'http://192.168.1.10/', l4: 'http://100.100.100.100/', l5: 'http://localhost:1/', l6: 'file:///etc/hosts' };
  for (const [req_id, url] of Object.entries(links)) runner.send({ type: 'fetch_link', req_id, url });
  for (const [req_id, url] of Object.entries(links)) {
    const answer = await runner.next(`${url} is answered`, message => message.type === 'link_result' && message.req_id === req_id);
    assert.equal(answer.opened, undefined, url);
    assert.match(answer.error, req_id === 'l6' ? /Only http and https links are opened/u : /this Mac's own or its network's address/u, url);
  }
  assert.equal(await runner.close(), 0);
});
