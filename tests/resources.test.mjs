import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {Worker as NodeWorker} from 'node:worker_threads';
import {LIMITS, htmlWithinSourceLimits, assertDomBudget, ResourceLimitError} from '../js/limits.js';
import {parseEmail, attachmentTransfers} from '../js/parse-email.js';
import {createParseClient} from '../js/parse-client.js';
import {imageDimensions, createImagePolicy, attachmentLocations} from '../js/images.js';
import {messageDocument} from '../js/renderer.js';

const png = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==','base64'));

test('embedded Content-Location references resolve only matching validated MIME bytes', async () => {
  const source = [
    'From: example@example.invalid','Subject: Local resource','MIME-Version: 1.0',
    'Content-Type: multipart/related; boundary="parts"','','--parts',
    'Content-Type: text/html','','<img src="https://example.invalid/logo.png">','--parts',
    'Content-Type: image/png','Content-Location: https://example.invalid/logo.png','Content-ID: <logo>',
    'Content-Transfer-Encoding: base64','',Buffer.from(png).toString('base64'),'--parts--',''
  ].join('\r\n');
  const email = await parseEmail(new Blob([source]));
  const [attachment] = email.attachments;
  assert.equal(attachment.contentLocation,'https://example.invalid/logo.png');
  let count = 0;
  const locations = attachmentLocations(email.attachments);
  const policy = createImagePolicy(new Map([['logo',attachment]]),()=>`blob:local-${++count}`,LIMITS,locations);
  assert.equal(policy.resolve('https://example.invalid/logo.png'),'blob:local-1');
  assert.equal(policy.resolve('cid:logo'),'blob:local-1');
  assert.equal(policy.resolve('https://example.invalid/logo.png?different'),undefined);
  assert.deepEqual([...policy.used],[attachment]);
  assert.equal(attachmentLocations([attachment,{...attachment}]).size,0);
  const duplicate = await parseEmail(new Blob([source.replace('Content-ID: <logo>','Content-Location: other.png\r\nContent-ID: <logo>')]));
  assert.equal(duplicate.attachments[0].contentLocation,undefined);
});

test('HTML source and actual DOM have separate independent limits', () => {
  assert.equal(htmlWithinSourceLimits('<p>Hello</p>'), true);
  assert.equal(htmlWithinSourceLimits('x'.repeat(LIMITS.htmlChars+1)), false);
  assert.equal(htmlWithinSourceLimits('<'.repeat(LIMITS.htmlMarkup+1)), false);
  assert.equal(htmlWithinSourceLimits('<p '+ 'x '.repeat(LIMITS.htmlTagAttributes+1)+'>'), false);
  const root = {attributes:[]}; let parent = root;
  for (let i = 0; i < LIMITS.htmlDepth; i++) { const child={parentNode:parent,attributes:[]}; parent.firstChild=child; parent=child; }
  assert.throws(() => assertDomBudget(root), ResourceLimitError);
  const shallow = {attributes:[],firstChild:{attributes:[]}}; shallow.firstChild.parentNode = shallow;
  assert.doesNotThrow(() => assertDomBudget(shallow));
  assert.throws(() => assertDomBudget(shallow,{...LIMITS,htmlNodes:1}),ResourceLimitError);
});

test('HTML attribute limits handle malformed quoting and are independently enforced on parsed elements', () => {
  const many = Array.from({length:1000},(_,i)=>`a${i}=x`).join(' ');
  for (const opening of ['x=unquoted"','x=unquoted\'','x"=y','x\'=y','x="valid"','x=\'valid\'','x="y"z=q']) {
    assert.equal(htmlWithinSourceLimits(`<div ${opening} ${many}>body</div>`), false, opening);
  }
  assert.equal(htmlWithinSourceLimits('<div '+Array.from({length:512},(_,i)=>`a${i}`).join(' ')+'>'),true);
  assert.equal(htmlWithinSourceLimits('<div title="quoted > and = many '+ ' a="'.replaceAll('"','').repeat(1000)+'" data-x=ok>'),true);
  assert.equal(htmlWithinSourceLimits(`<style>/* <fake x=" */</style><div ${many}>`),false);
  assert.equal(htmlWithinSourceLimits(`<!-- <fake x=" --><div ${many}>`),false);
  assert.equal(htmlWithinSourceLimits('<div a=one b=two><div c=three d=four>',{...LIMITS,htmlAttributes:3}),false);
  assert.throws(()=>assertDomBudget({attributes:Array(513).fill({})}), /element has too many attributes/);
  assert.doesNotThrow(()=>assertDomBudget({attributes:Array(512).fill({})}));
  const table={localName:'table',attributes:[]};
  table.firstChild={localName:'table',attributes:[],parentNode:table};
  assert.throws(()=>assertDomBudget(table,{...LIMITS,htmlTableDepth:1}), /tables are too deeply nested/);
});

test('parsed body and attachment caps omit oversized content and disclose omissions', async () => {
  const file = new Blob([await readFile(new URL('./sample.eml',import.meta.url))]);
  const email = await parseEmail(file,{...LIMITS,htmlChars:100,textChars:12,attachments:1});
  assert.equal(email.html,'');
  assert.equal(email.text.length,12);
  assert.equal(email.attachments.length,1);
  assert.equal(email.notices.length,1);
  assert.equal(email.textLimited,true);
  assert.equal(email.omittedAttachments,1);
  const noAttachments = await parseEmail(file,{...LIMITS,attachments:0});
  assert.equal(noAttachments.attachments.length,0);
  assert.equal(noAttachments.omittedAttachments,2);
  assert.equal(attachmentTransfers(email).length,1);
  const normal = await parseEmail(file);
  assert.equal(normal.attachments.length,2);
  assert.deepEqual(Object.keys(normal.attachments[0]).sort(),['content','contentId','contentLocation','disposition','mimeType','nameInfo']);
  assert.equal(normal.fromAll[0].address,'sender@example.com');
  assert.equal(normal.notices.length,0);
  assert.equal(normal.textLimited,false);
  assert.equal(normal.omittedAttachments,0);
  assert.equal(new TextDecoder().decode(normal.attachments[1].content),'Hello from the attachment!\n');
  await assert.rejects(() => parseEmail(file,{...LIMITS,mimeParts:1}), error => error.code === 'EMAXPARTCOUNT');
});

test('real worker handler parses a Blob and transfers decoded attachments', async () => {
  const url = new URL('../js/parse-worker.js',import.meta.url).href;
  // Node adapter for the WorkerGlobalScope message interface. It executes the
  // actual production worker entry point, including its PostalMime options.
  const worker = new NodeWorker(`const {parentPort}=require('node:worker_threads');globalThis.self={addEventListener:(_,cb)=>parentPort.on('message',data=>cb({data})),postMessage:(data,transfer)=>parentPort.postMessage(data,transfer)};import(${JSON.stringify(url)});`,{eval:true});
  try {
    const file = new Blob([await readFile(new URL('./sample.eml',import.meta.url))]);
    const data = await new Promise((resolve,reject) => {
      const timer = setTimeout(()=>reject(new Error('Worker timed out')),5000);
      worker.once('message',value=>{clearTimeout(timer);resolve(value);});
      worker.once('error',error=>{clearTimeout(timer);reject(error);});
      worker.postMessage(file);
    });
    assert.equal(data.email.attachments.length,2);
    assert.match(data.email.subject,/Project update/);
  } finally { await worker.terminate(); }
});

test('parse client terminates cancelled, replaced, completed and timed-out workers', async () => {
  const workers=[];
  const client=createParseClient(()=>{const worker={postMessage(){},terminate(){this.terminated=true;}};workers.push(worker);return worker;},50);
  const first=client.parse('first');
  const firstRejected=assert.rejects(first,{name:'AbortError'});
  const second=client.parse('second'); await firstRejected;
  assert.equal(workers[0].terminated,true);
  workers[1].onmessage({data:{email:{subject:'ok'}}});
  assert.equal((await second).subject,'ok'); assert.equal(workers[1].terminated,true);
  const third=client.parse('third'); const thirdRejected=assert.rejects(third,{name:'AbortError'});
  client.cancel(); await thirdRejected; assert.equal(workers[2].terminated,true);
  await assert.rejects(client.parse('fourth'),ResourceLimitError); assert.equal(workers[3].terminated,true);
});

test('oversized and animated image headers are rejected before creating a blob URL', () => {
  assert.deepEqual(imageDimensions(png,'image/png'),{width:1,height:1});
  const huge=png.slice(); new DataView(huge.buffer).setUint32(16,100000);
  const animated=new Uint8Array(png.length+20); animated.set(png.subarray(0,33));
  new DataView(animated.buffer).setUint32(33,8); animated.set([97,99,84,76],37); animated.set(png.subarray(33),53);
  assert.equal(imageDimensions(animated,'image/png'),null);
  let created=0;
  const oversizedAttachment={mimeType:'image/png',content:huge};
  const safeAttachment={mimeType:'image/png',content:png};
  const policy=createImagePolicy(new Map([['huge',oversizedAttachment],['animated',{mimeType:'image/png',content:animated}],['safe',safeAttachment]]),()=>`blob:checked-${++created}`);
  assert.equal(policy.resolve('cid:huge'),undefined);
  assert.equal(policy.resolve('cid:animated'),undefined);
  assert.equal(created,0);
  assert.equal(policy.resolve('cid:safe'),'blob:checked-1');
  assert.equal(policy.resolve('cid:safe'),'blob:checked-1');
  assert.equal(policy.used.has(safeAttachment),true);
  assert.equal(policy.used.has(oversizedAttachment),false);
  assert.equal(policy.limited,true);
});

test('data image, reference, byte and aggregate pixel budgets use the same policy', () => {
  const data='data:image/png;base64,'+Buffer.from(png).toString('base64');
  const policy=createImagePolicy(new Map([['second',{mimeType:'image/png',content:png}]]),()=> 'blob:checked',{...LIMITS,totalImagePixels:1});
  assert.equal(policy.resolve(data),'blob:checked'); assert.equal(policy.resolve('cid:second'),undefined);
  const refs=createImagePolicy(new Map([['second',{mimeType:'image/png',content:png}]]),()=> 'blob:checked',{...LIMITS,imageReferences:1,imageOccurrences:3});
  assert.equal(refs.resolve(data),'blob:checked'); assert.equal(refs.resolve(data),'blob:checked');
  assert.equal(refs.resolve('cid:second'),undefined); assert.equal(refs.resolve(data),undefined);
  const generic=createImagePolicy(new Map([['generic',{mimeType:'application/octet-stream',content:png}],['legacy',{mimeType:'image/x-png',content:png}]]),()=> 'blob:checked');
  assert.equal(generic.resolve('cid:generic'),'blob:checked');assert.equal(generic.resolve('cid:legacy'),'blob:checked');
  const bytes=createImagePolicy(new Map(),()=> 'blob:checked',{...LIMITS,inlineImageBytes:8});
  assert.equal(bytes.resolve(data),undefined);
  assert.equal(createImagePolicy().resolve('https://example.com/image.png'),undefined);
  assert.match(messageDocument({text:'hello'}).document,/img-src blob:;[^;]*; font-src blob:; connect-src 'none'/);
});

test('supported static image containers expose dimensions without pixel decoding', () => {
  const gif=Uint8Array.from(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64'));
  assert.deepEqual(imageDimensions(gif,'image/gif'),{width:1,height:1});
  const frameStart=gif.indexOf(0x2c);
  const animated=new Uint8Array(gif.length+gif.length-1-frameStart);
  animated.set(gif.subarray(0,gif.length-1)); animated.set(gif.subarray(frameStart),gif.length-1);
  assert.equal(imageDimensions(animated,'image/gif'),null);
  const jpeg=Uint8Array.from([0xff,0xd8,0xff,0xc0,0,8,8,0,2,0,3,1,0xff,0xda]);
  assert.deepEqual(imageDimensions(jpeg,'image/jpeg'),{width:3,height:2});
  const bmp=new Uint8Array(54); bmp.set([66,77]); const bv=new DataView(bmp.buffer);
  bv.setUint32(14,40,true); bv.setInt32(18,3,true); bv.setInt32(22,-2,true);
  assert.deepEqual(imageDimensions(bmp,'image/bmp'),{width:3,height:2});
  const webp=new Uint8Array(26); webp.set(Buffer.from('RIFF')); webp.set(Buffer.from('WEBPVP8L'),8); const wv=new DataView(webp.buffer);
  wv.setUint32(4,18,true); wv.setUint32(16,5,true); webp[20]=0x2f; wv.setUint32(21,2|(1<<14),true);
  assert.deepEqual(imageDimensions(webp,'image/webp'),{width:3,height:2});
  assert.equal(imageDimensions(png,'image/avif'),null);
});
