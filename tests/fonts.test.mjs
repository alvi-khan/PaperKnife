import {test} from 'node:test';
import assert from 'node:assert/strict';
import {loadJost} from '../js/fonts.js';
import {messageDocument} from '../js/renderer.js';
import {readFile} from 'node:fs/promises';
import {fontFaces} from '../js/jost-data.js';

const bytes = new Uint8Array(32); bytes.set([0,1,0,0]);
const base64 = Buffer.from(bytes).toString('base64');
const faces = [{style:'normal',format:'ttf',base64},{style:'italic',format:'ttf',base64}];

test('accept only valid bundled variable font face descriptors and signatures', async () => {
  const css = await loadJost([...faces,faces[0],{style:'bold',format:'ttf',base64},{style:'italic',format:'woff2',base64}],()=> 'blob:font');
  assert.equal((css.match(/@font-face/g)||[]).length,2);
  assert.equal(await loadJost([{style:'normal',format:'ttf',base64:'not-a-font'}]),'');
});

test('reuse bundled font bytes in the iframe without network access', async () => {
  const css = await loadJost(faces, blob => { assert.equal(blob.type, 'font/ttf'); return 'blob:validated-font'; });
  assert.match(css, /font-family:Jost/);
  assert.match(css, /blob:validated-font/);
  assert.doesNotMatch(css, /https?:\/\//);
  assert.match(css, /font-style:italic/);
  const rendered = messageDocument({text:'Example email'}, new Map(), css);
  assert.match(rendered.document, /font-src blob:; connect-src 'none'/);
  assert.match(rendered.document, /blob:validated-font/);
  assert.doesNotMatch(rendered.document, /fonts\.googleapis\.com|fonts\.gstatic\.com/);
  const index=await readFile(new URL('../index.html',import.meta.url),'utf8');
  assert.match(index,/font-src blob:; connect-src 'none'/);
  assert.doesNotMatch(index,/fonts\.googleapis\.com|fonts\.gstatic\.com/);
});

test('missing bundled fonts fall back without interrupting viewing', async () => {
  assert.equal(await loadJost([]), '');
  const message = messageDocument({text:'Example'});
  assert.match(message.document, /Jost,-apple-system,BlinkMacSystemFont/);
});

test('the shipped Jost bundle contains both variable faces and the original license', async () => {
  assert.deepEqual(fontFaces.map(face=>face.style).sort(), ['italic','normal']);
  for (const face of fontFaces) {
    assert.equal(face.format,'ttf');
    const bytes=Buffer.from(face.base64,'base64');
    assert.ok(bytes.length>10000);
    assert.equal(bytes.readUInt32BE(0),0x00010000);
    const tableCount=bytes.readUInt16BE(4);
    assert.ok(Array.from({length:tableCount},(_,i)=>bytes.toString('ascii',12+i*16,16+i*16)).includes('fvar'));
  }
  const license=await readFile(new URL('../vendor/jost/OFL.txt',import.meta.url),'utf8');
  assert.match(license,/Jost Project Authors/);
  assert.match(license,/SIL OPEN FONT LICENSE Version 1\.1/i);
  const css=await loadJost(fontFaces,()=> 'blob:local-jost');
  assert.equal((css.match(/@font-face/g)||[]).length,2);
});
