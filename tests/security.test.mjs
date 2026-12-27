import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {mkdtemp, mkdir, writeFile, symlink, unlink, rmdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {attachmentName} from '../js/attachment-safety.js';
import {createPreviewServer} from './serve.mjs';
import {cleanCss, messageDocument} from '../js/renderer.js';

test('header modes are mutually exclusive and closing a message clears metadata and UI state', async () => {
  const fields = ['subject', 'sender-name', 'sender-address', 'avatar', 'filename', 'file-size', 'date', 'recipient-summary', 'resource-notice', 'header-details', 'attachment-list', 'attachment-omission', 'attachment-status', 'link-host', 'link-address', 'link-warning', 'link-copy-status', 'header-warning','raw-header-source','attachment-confirm-name','attachment-confirm-extension','attachment-confirm-mime','attachment-confirm-size','attachment-confirm-risks','render-status'];
  const notices = ['attachment-section', 'attachment-omission', 'attachment-status', 'resource-notice', 'header-warning','render-progress','stop-render'];
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      const classes = new Set(['rich']);
      const node = {textContent:'private message data', hidden:false, open:true, value:'sample.eml', srcdoc:'private message body', style:{height:'500px'}, attributes:new Map([['datetime','2026-01-01']]), listeners:new Map(),
        addEventListener(type, handler) {this.listeners.set(type, handler);},
        replaceChildren() {this.textContent = '';}, removeAttribute(name) {this.attributes.delete(name);},
        close() {this.open = false;}, focus() {},
        classList:{remove(name) {classes.delete(name);}, contains(name) {return classes.has(name);}, toggle() {}}};
      elements.set(id,node);
    }
    return elements.get(id);
  }
  const originalFetch = globalThis.fetch;
  const originalDocument = globalThis.document;
  try {
    globalThis.fetch = async () => ({ok:false});
    let locked = false;
    for (const id of ['file-input','choose-file','open-file']) element(id).disabled = true;
    globalThis.document = {readyState:'complete', getElementById:element, addEventListener() {}, createElement() {return {textContent:''};}, head:{append(node) {
      if (node.httpEquiv === 'Content-Security-Policy') {
        assert.ok(node.content.includes("script-src 'none'"));
        for (const id of ['file-input','choose-file','open-file']) assert.equal(element(id).disabled,true);
        locked = true;
      }
    }}};
    await import('../js/app.js');
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(locked,true);
    for (const id of ['file-input','choose-file','open-file']) assert.equal(element(id).disabled,false);
    [...fields,...notices].forEach(element);
    const toggle = element('header-mode');
    const simple = element('header-details'), technical = element('raw-header-source');
    const technicalNotice = element('technical-header-notice');
    technicalNotice.textContent = 'Some header values were shortened or omitted for display.';
    for (const checked of [true, false, true]) {
      toggle.checked = checked;
      toggle.listeners.get('change')();
      assert.equal(simple.hidden, checked);
      assert.equal(technical.hidden, !checked);
      assert.equal(technicalNotice.hidden, !checked);
      assert.equal(element('header-warning').hidden,false);
      assert.equal(simple.textContent, 'private message data');
      assert.equal(technical.textContent, 'private message data');
    }
    technicalNotice.textContent = '';
    toggle.listeners.get('change')();
    assert.equal(technicalNotice.hidden,true);
    technicalNotice.textContent = 'shortened';
    toggle.listeners.get('change')();
    element('close-file').listeners.get('click')();
    for (const id of fields) assert.equal(element(id).textContent,'',id);
    for (const id of notices) assert.equal(element(id).hidden,true,id);
    assert.equal(technicalNotice.textContent,'');
    assert.equal(technicalNotice.hidden,true);
    assert.equal(element('date').attributes.has('datetime'),false);
    assert.equal(element('attachment-heading').textContent,'Attachments');
    assert.equal(element('details').open,false);
    assert.equal(element('link-dialog').open,false);
    assert.equal(element('attachment-dialog').open,false);
    assert.equal(toggle.checked,false);
    assert.equal(simple.hidden,false);
    assert.equal(technical.hidden,true);
    assert.equal(element('email-body').srcdoc,'');
    assert.equal(element('email-body').classList.contains('rich'),false);
    assert.equal(element('file-input').value,'');
    assert.equal(element('reader').hidden,true);
    assert.equal(element('welcome').hidden,false);
    assert.equal(element('topbar').hidden,true);
    assert.equal(element('status').textContent,'');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  }
});

test('CSS URL references permit only validated raster images, with blob-only CSP', () => {
  const svg = 'data:image/svg+xml,%3Csvg/%3E';
  assert.equal(cleanCss(`a{background:url("${svg}");mask:url(${svg})}`),'a{background:url("");mask:url("")}');
  assert.equal(cleanCss('a{background:url(https://example.invalid/image.png)}'),'a{background:url("")}');
  assert.equal(cleanCss('a{background:url(cid:known)}',{resolve:()=> 'blob:validated'}),'a{background:url("blob:validated")}');
  assert.equal(messageDocument({text:'test'}).document.match(/img-src[^;]+/)[0],'img-src blob:');
});

test('attachment names retain visible final types and flag suspicious names', () => {
  assert.deepEqual(attachmentName('report.pdf'), {name:'report.pdf',basename:'report',extension:'.pdf',warnings:[],notices:[]});
  const trimmed = attachmentName(' note.txt ');
  assert.equal(trimmed.name,'note.txt'); assert.deepEqual(trimmed.warnings,[]); assert.equal(trimmed.notices.length,1);
  const reserved = attachmentName('CON.txt');
  assert.equal(reserved.name,'_CON.txt'); assert.deepEqual(reserved.warnings,[]); assert.equal(reserved.notices.length,1);
  const spoof = attachmentName('invoice.pdf.exe');
  assert.equal(spoof.extension,'.exe'); assert.equal(spoof.warnings.length,2);
  const unicode = attachmentName('report\u202e\u200b\u034f.exe');
  assert.equal(unicode.name,'report___.exe'); assert.ok(unicode.warnings.length >= 2);
  const long = attachmentName('a'.repeat(1500) + '.ps1');
  assert.equal(long.extension,'.ps1'); assert.ok(long.name.endsWith('.ps1')); assert.ok(long.name.length <= 180);
  assert.equal(attachmentName('file.'+'x'.repeat(100)).extension,'.download');
  assert.ok(attachmentName('document.txt','attachment','application/x-msdownload').warnings.length);
  assert.equal(attachmentName('CON.exe').name,'_CON.exe');
  assert.equal(attachmentName('archive.tar.gz').extension,'.gz');
});

test('Windows attachment extensions, unknown types and suspicious content receive warnings', () => {
  for (const ext of ['msc','search-ms','application','website','scf','msu','appref-ms','library-ms','settingcontent-ms']) assert.match(attachmentName('document.'+ext,'attachment','application/octet-stream').warnings.join(' '),/Potentially dangerous/);
  for (const filename of ['mystery.unrecognized','no-extension']) assert.match(attachmentName(filename).warnings.join(' '),/Unrecognized or missing/);
  const disguised = attachmentName('invoice.pdf','attachment','application/pdf',Uint8Array.of(0x4d,0x5a,0,0));
  assert.match(disguised.warnings.join(' '),/resembles an executable/);
  assert.match(disguised.warnings.join(' '),/does not match/);
  const zip = Uint8Array.of(0x50,0x4b,3,4);
  assert.match(attachmentName('invoice.txt','attachment','text/plain',zip).warnings.join(' '),/ZIP container/);
  assert.deepEqual(attachmentName('report.docx','attachment','application/octet-stream',zip).warnings,[]);
  assert.deepEqual(attachmentName('note.txt','attachment','text/plain',new TextEncoder().encode('hello')).warnings,[]);
  assert.deepEqual(attachmentName('report.pdf.zip','attachment','application/zip',zip).warnings,[]);
  assert.deepEqual(attachmentName('book.epub','attachment','application/epub+zip',zip).warnings,[]);
  assert.equal(attachmentName('family-👨‍👩‍👧.jpg').name,'family-👨‍👩‍👧.jpg');
  assert.equal(attachmentName('report.ex\u200de').name,'report.ex_e');
});

async function preview(root, run) {
  const server = createPreviewServer(root);
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const port = server.address().port;
  const request = (url, host = `127.0.0.1:${port}`, method = 'GET') => new Promise((resolve,reject) => {
    const req = http.request({host:'127.0.0.1',port,path:url,method,headers:{Host:host}},res=>{
      res.resume(); res.on('end',()=>resolve(res.statusCode));
    }); req.on('error',reject); req.end();
  });
  try { await run(request, port); } finally { await new Promise(resolve=>server.close(resolve)); }
}

test('preview server requires a local Host and serves only exact public assets', async () => {
  await preview(undefined, async (get, port) => {
    for (const url of ['/','/favicon.svg','/logo.svg','/js/app.js','/js/attachment-safety.js','/js/jost-data.js','/vendor/postal-mime/dist/esm/postal-mime.js','/tests/renderer.html','/tests/slow-render.html']) assert.equal(await get(url),200,url);
    assert.equal(await get('/',`localhost:${port}`),200);
    assert.equal(await get('/','rebind.example'),400);
    assert.equal(await get('/',`127.0.0.1:${port+1}`),400);
    for (const url of ['/README.md','/tests/sample.eml','/vendor/postal-mime/dist/esm/types.js','/vendor/postal-mime/dist/esm/postal-mime.js.map','/js/private.js','/js/../README.md','/js/%2e%2e/index.html','/js%5capp.js','/js/app.js:secret','/%ZZ','//index.html']) assert.equal(await get(url),404,url);
    assert.equal(await get('/',undefined,'POST'),405);
    assert.equal(await get('/',undefined,'HEAD'),200);
  });
});

test('preview server rejects an allowed file reached through a directory junction or symlink', async t => {
  const temp = await mkdtemp(path.join(tmpdir(),'eml-preview-'));
  const root = path.join(temp,'site'), outside = path.join(temp,'outside');
  await mkdir(root); await mkdir(outside); await writeFile(path.join(outside,'app.js'),'private');
  try {
    try { await symlink(outside,path.join(root,'js'),process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (error) { if (['EPERM','EACCES','ENOTSUP'].includes(error.code)) { t.skip('Environment does not permit creating test links'); return; } throw error; }
    try { await preview(root, async get => assert.equal(await get('/js/app.js'),404)); }
    finally { await unlink(path.join(root,'js')); }
  } finally { await unlink(path.join(outside,'app.js')); await rmdir(outside); await rmdir(root); await rmdir(temp); }
});
