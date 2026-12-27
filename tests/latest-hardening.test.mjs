import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {connect} from 'node:net';
import {fileURLToPath} from 'node:url';
import {parseEmail} from '../js/parse-email.js';
import {attachmentName} from '../js/attachment-safety.js';
import {messageDocument,messageDocumentAsync} from '../js/renderer.js';
import {LIMITS} from '../js/limits.js';

test('HTML-only email has a safe plain-text alternative and cancelled rendering never returns a document', async () => {
  const email=await parseEmail(new Blob(['From: test@example.invalid\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Hello &amp; goodbye</p><script>ignored()</script>']));
  assert.match(email.text,/Hello & goodbye/);
  assert.doesNotMatch(email.text,/ignored\(\)/);
  assert.match(messageDocument({text:email.text}).document,/Hello &amp; goodbye/);
  const oversized=await parseEmail(new Blob(['Subject: HTML only\r\nContent-Type: text/html\r\n\r\n<p>Readable oversized HTML</p>']),{...LIMITS,htmlChars:10});
  assert.equal(oversized.html,'');assert.match(oversized.text,/Readable oversized HTML/);
  const controller=new AbortController();
  const render=messageDocumentAsync({text:'safe'},undefined,'',{signal:controller.signal});
  controller.abort();
  await assert.rejects(render,{name:'AbortError'});
});

test('ambiguous singleton headers and every parsed sender are disclosed', async () => {
  const email = await parseEmail(new Blob(['From: Bank <billing@bank.example>, Other <other@example.invalid>\r\nFrom: Third <third@example.invalid>\r\nSender: Agent <agent@example.invalid>\r\nSubject: First subject\r\nSubject: =?UTF-8?Q?Second_subject?=\r\nDate: Sun, 27 Dec 2026 10:00:00 +0600\r\nDate: Sun, 27 Dec 2026 11:00:00 +0600\r\nReceived: one\r\nReceived: two\r\n\r\nBody']));
  assert.deepEqual(email.fromAll.map(a=>a.address),['billing@bank.example','other@example.invalid','third@example.invalid']);
  assert.deepEqual(email.senderAll.map(a=>a.address),['agent@example.invalid']);
  assert.deepEqual(email.subjectAll,['First subject','Second subject']);
  assert.equal(email.dateAll.length,2);
  assert.ok(email.ambiguousFrom && email.ambiguousSubject && email.ambiguousDate);
  for (const field of ['from','subject','date']) assert.ok(email.headerNotices.some(n=>n.includes(`Multiple ${field} headers`)));
  assert.ok(!email.headerNotices.some(n=>/received/i.test(n)));
  assert.equal(email.headerSource.filter(h=>h.key.toLowerCase()==='from').length,2);
  const multi = await parseEmail(new Blob(['From: a@example.invalid, b@example.invalid\r\nSubject: One\r\n\r\nTest']));
  assert.equal(multi.fromAll.length,2); assert.ok(multi.ambiguousFrom);
  const authored = await parseEmail(new Blob(['From: a@example.invalid, b@example.invalid\r\nSender: agent@example.invalid\r\nSubject: Joint message\r\n\r\nTest']));
  assert.equal(authored.multipleAuthors,true); assert.equal(authored.ambiguousFrom,false);
  assert.equal(authored.headerNotices.length,0);
});

test('filename shortening preserves the final extension and handles no extension', () => {
  const result = attachmentName('a'.repeat(32000)+'.pdf.exe');
  assert.equal(result.extension,'.exe');
  assert.ok(result.name.endsWith('.exe') && result.name.length<=180);
  assert.match(result.warnings.join(' '),/double extension/);
  assert.equal(attachmentName('x'.repeat(32000)).extension,'');
  assert.equal(attachmentName('  note.txt...   ').name,'note.txt');
});

test('header display limits distinguish technical source omissions from simple field shortening', async () => {
  const technical = await parseEmail(new Blob(['From: Sender <sender@example.invalid>\r\nSubject: Test\r\n'+Array.from({length:128},(_,i)=>`X-Example-${i}: value\r\n`).join('')+'\r\nBody']));
  assert.equal(technical.headerSourceLimited,true);
  assert.deepEqual(technical.limitedHeaderFields,[]);
  assert.deepEqual(technical.notices,[]);
  const simple = await parseEmail(new Blob(['From: Sender <sender@example.invalid>\r\nSubject: '+'a'.repeat(8500)+'\r\n\r\nBody']));
  assert.equal(simple.headerSourceLimited,false);
  assert.deepEqual(simple.limitedHeaderFields,['subject']);
  assert.equal(simple.subject.length,8192);
  assert.deepEqual(simple.notices,[]);
});

test('adversarial filename processing and actual MIME pipeline finish within a watchdog', () => {
  const nameUrl = new URL('../js/attachment-safety.js',import.meta.url).href;
  const parserUrl = new URL('../js/parse-email.js',import.meta.url).href;
  const program = `
    import assert from 'node:assert/strict';
    import {attachmentName} from ${JSON.stringify(nameUrl)};
    import {parseEmail} from ${JSON.stringify(parserUrl)};
    const start=performance.now();
    for (const n of [4000,8000,16000,32000,128000,500000]) {
      for (const char of ['.',' ']) {
        const t=performance.now();
        const r=attachmentName('a'+char.repeat(n)+'z.pdf.exe');
        assert.equal(r.extension,'.exe');
        console.log(n, char==='.'?'dots':'spaces', (performance.now()-t).toFixed(2)+' ms');
      }
    }
    const filename='a'+'.'.repeat(32000)+'z.pdf.exe';
    const eml='From: a@example.invalid\\r\\nMIME-Version: 1.0\\r\\nContent-Type: multipart/mixed; boundary=b\\r\\n\\r\\n--b\\r\\nContent-Type: text/plain\\r\\n\\r\\nTest\\r\\n--b\\r\\nContent-Type: application/octet-stream\\r\\nContent-Disposition: attachment; filename="'+filename+'"\\r\\n\\r\\nInert test\\r\\n--b--\\r\\n';
    const t=performance.now();
    const result=await parseEmail(new Blob([eml]));
    assert.equal(result.attachments[0].nameInfo.extension,'.exe');
    console.log('Full MIME pipeline:',(performance.now()-t).toFixed(2)+' ms');
    assert.ok(performance.now()-start<1000);
  `;
  const child=spawnSync(process.execPath,['--input-type=module','-e',program],{encoding:'utf8',timeout:5000,windowsHide:true});
  assert.ifError(child.error); assert.equal(child.status,0,child.stderr||child.stdout);
  console.log(child.stdout.trim());
});

test('Windows launcher bounds request lines, aggregate headers, header count and deadline', t => {
  if (process.platform !== 'win32') {t.skip('Windows PowerShell required'); return;}
  const launcher=readFileSync(new URL('../start.bat',import.meta.url),'utf8');
  const source=launcher.slice(launcher.indexOf('function Read-BoundedRequest'),launcher.indexOf('\ntry {\n    $listener.Start()')>=0?launcher.indexOf('\ntry {\n    $listener.Start()'):launcher.indexOf('\r\ntry {\r\n    $listener.Start()'));
  assert.ok(source.endsWith('\n') && source.includes('function Read-BoundedRequest'));
  const program=source+String.raw`
    $ErrorActionPreference='Stop'
    function Check($text,$expected,$deadline=3000) {
      $s=[IO.MemoryStream]::new([Text.Encoding]::ASCII.GetBytes($text))
      try { $result=Read-BoundedRequest $s $deadline; if ($result.Status -ne $expected) {throw "Expected '$expected', got '$($result.Status)'"} }
      finally {$s.Dispose()}
    }
    $nl=[string][char]13+[char]10
    $request='GET / HTTP/1.1'+$nl
    Check ($request+'Host: 127.0.0.1:1234'+$nl+$nl) ''
    Check ('GET /'+('x'*4097)+$nl+$nl) '431 Request Header Fields Too Large'
    Check ($request+'X: '+('a'*4097)+$nl+$nl) '431 Request Header Fields Too Large'
    Check ($request+(('X: '+('a'*1000)+$nl)*20)+$nl) '431 Request Header Fields Too Large'
    Check ($request+(('X: a'+$nl)*101)+$nl) '431 Request Header Fields Too Large'
    Check ($request+'Host: incomplete') '400 Bad Request'
    Check ($request+$nl) '408 Request Timeout' 0
    'PASS'
  `;
  const child=spawnSync('powershell.exe',['-NoLogo','-NoProfile','-Command',program],{encoding:'utf8',timeout:15000,windowsHide:true});
  assert.ifError(child.error); assert.equal(child.status,0,child.stderr||child.stdout); assert.match(child.stdout,/PASS/);
});

test('live Windows preview rejects oversized and slow trickle requests, then recovers', {timeout:15000}, async t => {
  if (process.platform !== 'win32') {t.skip('Windows PowerShell required'); return;}
  const command=String.raw`$source=[IO.File]::ReadAllText($env:PAPER_KNIFE_LAUNCHER); $script=($source -split '(?m)^# POWERSHELL\r?$',2)[1]; & ([scriptblock]::Create($script))`;
  const child=spawn('powershell.exe',['-NoLogo','-NoProfile','-Command',command],{
    windowsHide:true,env:{...process.env,PAPER_KNIFE_LAUNCHER:fileURLToPath(new URL('../start.bat',import.meta.url)),PAPER_KNIFE_NO_BROWSER:'1'}
  });
  try {
    const port=await new Promise((resolve,reject)=>{
      let out='',err='';
      const timer=setTimeout(()=>reject(new Error('Launcher did not start: '+err)),6000);
      child.stdout.on('data',b=>{out+=b;const m=out.match(/127\.0\.0\.1:(\d+)/);if(m){clearTimeout(timer);resolve(Number(m[1]));}});
      child.stderr.on('data',b=>err+=b);
      child.once('error',e=>{clearTimeout(timer);reject(e);});
      child.once('exit',()=>{clearTimeout(timer);reject(new Error('Launcher exited: '+err));});
    });
    function request(payload,slow=false) {
      return new Promise((resolve,reject)=>{
        const socket=connect(port,'127.0.0.1');let response='',interval;
        const start=performance.now();
        socket.setTimeout(6000,()=>socket.destroy(new Error('Response timeout')));
        socket.on('connect',()=>{socket.write(payload);if(slow)interval=setInterval(()=>socket.write('a'),250);});
        socket.on('data',b=>response+=b);
        socket.on('error',reject);
        socket.on('close',()=>{clearInterval(interval);resolve({line:response.split('\r\n')[0],ms:performance.now()-start});});
      });
    }
    const prefix=`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`;
    assert.match((await request(prefix+'\r\n')).line,/200 OK/);
    assert.match((await request(prefix+'X: '+'x'.repeat(5000)+'\r\n\r\n')).line,/431/);
    const trickle=await request(prefix+'X: ',true);
    assert.match(trickle.line,/408/);assert.ok(trickle.ms<5000);
    assert.match((await request(prefix+'\r\n')).line,/200 OK/);
  } finally {child.kill();}
});
