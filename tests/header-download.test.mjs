import {test} from 'node:test';
import assert from 'node:assert/strict';
import {inspectHeader} from '../js/header-safety.js';
import {createDownloadUrls} from '../js/download-urls.js';

test('header controls are visible; genuine RTL shaping and non-Latin letters are preserved', () => {
  const malicious=inspectHeader('Bank\u202eabc\u200b\u2066xyz\u2069');
  assert.equal(malicious.text,'Bank[U+202E]abc[U+200B][U+2066]xyz[U+2069]');
  assert.equal(malicious.controls,true);
  for (const name of ['বাংলা নাম','العربية','می\u200cروم','👩\u200d💻','✈\ufe0f']) {
    const result=inspectHeader(name);
    assert.equal(result.text,name); assert.equal(result.controls,false);
  }
  assert.equal(inspectHeader('Pаypal').mixedScript,true); // Cyrillic a
  assert.equal(inspectHeader('Русский English').mixedScript,false);
  assert.deepEqual(inspectHeader('abcdef',{max:3}).text,'abc…');
  assert.equal(inspectHeader('abc',{max:3}).text,'abc');
  assert.equal(inspectHeader('abcdef',{max:3}).truncated,true);
  const idn=inspectHeader('someone@bücher.example',{address:true});
  assert.equal(idn.text,'someone@bücher.example'); assert.equal(idn.idnDomain,'xn--bcher-kva.example');
});

test('download URLs reuse attachment blobs, expire after handoff, detach on close and enforce caps', () => {
  let time=0, next=0, created=0;
  const timers=new Map(), revoked=[];
  const manager=createDownloadUrls({create:()=>`blob:${++created}`,revoke:url=>revoked.push(url),now:()=>time,
    schedule:(fn,ms)=>{const id=++next;timers.set(id,{fn,at:time+ms});return id;},cancel:id=>timers.delete(id),grace:100,maxBytes:6,maxUrls:2});
  const advance=ms=>{time+=ms;for(const [id,timer] of [...timers])if(timer.at<=time){timers.delete(id);timer.fn();}};
  const attachment={content:new Uint8Array(3)};
  assert.equal(manager.acquire(attachment),'blob:1');
  advance(50); assert.equal(manager.acquire(attachment),'blob:1');
  manager.reset(); assert.deepEqual(revoked,[]); // browser handoff still in progress
  const nextAttachment={content:new Uint8Array(3)};
  assert.equal(manager.acquire(nextAttachment),'blob:2');
  assert.equal(manager.acquire({content:new Uint8Array(1)}),null);
  advance(99); assert.deepEqual(revoked,[]);
  advance(1); assert.deepEqual(revoked,['blob:1','blob:2']);
  assert.equal(manager.acquire(nextAttachment),'blob:3');
  manager.clear(); assert.deepEqual(revoked,['blob:1','blob:2','blob:3']); assert.equal(timers.size,0);
});
