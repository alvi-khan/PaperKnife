import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import PostalMime from '../vendor/postal-mime/dist/esm/postal-mime.js';
import {safeLink, messageDocument} from '../js/renderer.js';
import {cidKey, isRaster} from '../js/images.js';

test('nested multipart, encoded subject, sender, recipients and attachments', async () => {
  const email = await PostalMime.parse(await readFile(new URL('./sample.eml', import.meta.url)));
  assert.equal(email.subject,'Project update – review');
  assert.equal(email.from.name,'Example Sender');
  assert.equal(email.cc[0].address,'team@example.com');
  assert.match(email.html,/cid:logo@example.com/);
  assert.match(email.text,/sample email/);
  assert.equal(email.attachments.length,2);
  assert.equal(email.attachments[0].contentId,'<logo@example.com>');
  assert.equal(new TextDecoder().decode(email.attachments[1].content),'Hello from the attachment!\n');
});

test('plaintext treated as text and links are explicit and isolated', async () => {
  const email = await PostalMime.parse(await readFile(new URL('./plain.eml', import.meta.url)));
  const rendered = messageDocument(email);
  assert.match(rendered.document,/&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(rendered.document,/href="#" data-eml-link-id="1"/);
  assert.equal(rendered.links.get('1'),'https://example.com/');
  assert.doesNotMatch(rendered.document,/href="https?:/);
  assert.match(rendered.document,/default-src 'none'/);
  assert.equal(rendered.rich,false);
});

test('shortened plain text has an end marker, but complete plain text does not', () => {
  const clipped = messageDocument({text:'Visible message',textLimited:true});
  assert.equal(clipped.textLimited,true);
  assert.match(clipped.html,/Visible message<\/div><p class="plain-limit-notice">End of displayed text\./);
  const complete = messageDocument({text:'Visible message'});
  assert.equal(complete.textLimited,false);
  assert.doesNotMatch(complete.html,/plain-limit-notice/);
});

test('plain-text receipts use a matching foreground and canvas in both themes', async () => {
  const email = await PostalMime.parse('Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\nSubject: Receipt\r\n\r\nItem:          Example\r\nAmount:        10 =E2=82=AC\r\n');
  const rendered = messageDocument(email);
  assert.equal(rendered.rich, false);
  assert.match(rendered.document, /Item: {10}Example/);
  assert.match(rendered.document, /Amount: {8}10 €/);
  assert.match(rendered.document, /:where\(html\)\{color-scheme:light dark;[^}]*background:#fff;color:#474459/);
  assert.match(rendered.document, /prefers-color-scheme:dark\)\{\s*:where\(html\)\{background:#1d1e2a;color:#c2c6d7/);
  assert.match(rendered.document, /font:14px\/1\.7 Jost,-apple-system,BlinkMacSystemFont,'Segoe UI'/);
  assert.match(rendered.document, /white-space:pre-wrap/);
  assert.doesNotMatch(rendered.document, /monospace/);
});

test('URL and inline image restrictions', () => {
  for (const url of ['javascript:alert(1)','data:text/html,test','//example.com','file:///secret','blob:abc']) assert.equal(safeLink(url),null);
  assert.equal(safeLink('https://example.com'),'https://example.com/');
  assert.equal(safeLink('https://trusted.example@evil.example/'),null);
  assert.equal(safeLink('https://exa\nmple.com'),null);
  assert.equal(safeLink('https://bücher.example/'),'https://xn--bcher-kva.example/');
  assert.equal(safeLink('mailto:someone@example.com?subject=Hello'),'mailto:someone@example.com?subject=Hello');
  assert.equal(isRaster('image/svg+xml'),false);
  assert.equal(isRaster('image/png'),true);
  assert.equal(cidKey('cid:logo%40example.com'),'logo@example.com');
});
