import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Worker} from 'node:worker_threads';
import {readFile} from 'node:fs/promises';
import {workerSource} from '../js/worker-source.js';
import {buildWorkerSource} from '../scripts/build-worker.mjs';
import {offlinePolicy, lockNetwork} from '../js/network-policy.js';
import {parseEmail} from '../js/parse-email.js';

test('generated worker is current and runs without importing any external modules', async () => {
  assert.equal(workerSource, buildWorkerSource());
  const worker = new Worker(`const {parentPort}=require('node:worker_threads');globalThis.self={addEventListener:(_,cb)=>parentPort.on('message',data=>cb({data})),postMessage:(data,transfer)=>parentPort.postMessage(data,transfer)};\n${workerSource}`, {eval:true});
  try {
    for (const name of ['sample.eml','plain.eml']) {
      const file = new Blob([await readFile(new URL(name,import.meta.url))]);
      const result = await new Promise((resolve,reject)=>{
        const timeout=setTimeout(()=>reject(new Error('Worker timed out')),5000);
        worker.once('message', data=>{clearTimeout(timeout);resolve(data);});
        worker.once('error',error=>{clearTimeout(timeout);reject(error);});
        worker.postMessage(file);
      });
      assert.deepEqual(result.email, await parseEmail(file));
    }
  } finally { await worker.terminate(); }
});

test('startup and runtime CSP deny network resource loads while preserving local workers', async () => {
  const html = await readFile(new URL('../index.html',import.meta.url),'utf8');
  const startup = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
  for (const policy of [startup,offlinePolicy]) {
    for (const directive of ["default-src 'none'","connect-src 'none'","worker-src blob:","frame-src 'none'","form-action 'none'","object-src 'none'","base-uri 'none'", "img-src data: blob:", "font-src blob:"]) assert.ok(policy.split('; ').includes(directive),directive);
  }
  assert.ok(offlinePolicy.includes("script-src 'none'"));
  assert.ok(!offlinePolicy.includes("'self'"));
  const head = [];
  lockNetwork({createElement:()=>({}),head:{append:node=>head.push(node)}});
  assert.deepEqual(head,[{httpEquiv:'Content-Security-Policy',content:offlinePolicy}]);
  for (const id of ['choose-file','file-input','open-file']) assert.match(html,new RegExp(`id="${id}" disabled`));
  assert.match(html,/id="home-link"/);
  for (const filename of ['logo.svg','favicon.svg']) {
    const encoded = Buffer.from((await readFile(new URL(`../${filename}`,import.meta.url),'utf8')).replace(/\r\n/g,'\n')).toString('base64');
    assert.ok(html.includes(`data:image/svg+xml;base64,${encoded}`));
  }
});
