import {messageDocument,messageDocumentAsync} from '../js/renderer.js';
import {MAX_CSS_BLOCK, MAX_EMAIL_CSS} from '../js/scanners.js';
import {createImagePolicy,attachmentLocations} from '../js/images.js';
import {LIMITS, assertDomBudget, ResourceLimitError} from '../js/limits.js';
import {CSS_COMPLEXITY} from '../js/scanners.js';

const fixture = `<!doctype html><html lang="en" dir="rtl" class="email-root"><head>
<style>body {font-family: Georgia; margin: 30px;} a {color: orange;} img {width: 50px;}</style>
</head><body class="email-body" bgcolor="#f0e9dc" style="padding: 11px; color: navy;">
<table width="640" cellpadding="9"><tr><td><a href="https://example.com" ping="https://example.invalid/track">Link</a>
<img src="cid:logo" width="50" height="20"><img src="https://example.invalid/pixel" alt="Remote image">
<script>alert('unsafe')</script><iframe src="https://example.invalid/iframe"></iframe></td></tr></table></body></html>`;
const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='), ch => ch.charCodeAt(0));
const output = messageDocument({html: fixture}, createImagePolicy(new Map([['logo',{mimeType:'image/png',content:png}]]),()=> 'blob:example-image'));
const tpl = document.createElement('template');
const doc = tpl.content.ownerDocument.createElement('html');
doc.innerHTML = output.document;
const body = doc.querySelector('body');
const head = doc.querySelector('head');
const assert = (condition, message) => { if (!condition) throw new Error(message); };

try {
  assert(output.document.includes('class="email-root"'), 'Root attributes lost');
  assert(body.className === 'email-body', 'Body class lost');
  assert(body.getAttribute('bgcolor') === '#f0e9dc', 'Legacy body color lost');
  assert(body.getAttribute('style') === 'padding: 11px; color: navy;', 'Body inline CSS changed');
  const styles = head.querySelectorAll('style');
  assert(styles.length === 2, 'Expected shared defaults and author CSS');
  assert(styles[0].textContent.includes('@layer paper-knife-defaults'), 'Fallbacks are not low priority');
  assert(styles[0].textContent.includes('Jost,-apple-system'), 'HTML fallback font differs from viewer');
  assert(styles[1].textContent.includes('font-family: Georgia; margin: 30px'), 'Author CSS lost');
  assert(head.querySelector('meta[http-equiv="Content-Security-Policy"]'), 'Missing isolation policy');
  assert(body.querySelector('table').getAttribute('width') === '640', 'Table size lost');
  assert(body.querySelector('img').getAttribute('height') === '20', 'Image dimensions lost');
  assert(body.querySelector('img').getAttribute('src') === 'blob:example-image', 'CID not resolved');
  assert(!body.querySelector('script, iframe, [ping], img[src^="https:"]'), 'Unsafe content survived');
  assert(body.querySelector('a').getAttribute('href') === '#' && !body.querySelector('a').target && output.links.get(body.querySelector('a').dataset.emlLinkId) === 'https://example.com/', 'Link isolation lost');
  const misleading = messageDocument({html:'<a href="https://evil.example/" data-eml-link-id="99" target="_top">Trusted Bank</a><a href="javascript:alert(1)" data-eml-link-id="1">Invalid</a>'});
  assert(misleading.links.size === 1 && misleading.links.get('1') === 'https://evil.example/' && !misleading.html.includes('data-eml-link-id="99"') && !misleading.html.includes('target=') && !misleading.html.includes('href="https:'), 'Sender-controlled navigation or link identifier survived');
  const cssSvg = messageDocument({html:`<style>p{background:url('data:image/svg+xml,%3Csvg/%3E')} span{background-image:image-set("data:image/svg+xml,%3Csvg/%3E" 1x)}</style><p style="background:url(data:image/svg+xml,evil)">Test</p>`});
  assert(!cssSvg.document.includes("url('data:image/svg") && !cssSvg.document.includes('url(data:image/svg') && cssSvg.document.includes('img-src blob:;'), 'CSS URLs bypass raster validation or CSP');
  assert(output.blocked, 'Blocked image not reported');
  const localAttachment={mimeType:'image/png',content:png,contentLocation:'https://example.invalid/local.png'};
  const localPolicy=createImagePolicy(new Map(),()=> 'blob:local-checked',LIMITS,attachmentLocations([localAttachment]));
  const local=messageDocument({html:'<style>.unsupported:has(span){color:red}.card{display:grid;grid-template-columns:repeat(2,1fr);width:calc(100% - 2rem);font-size:clamp(14px,2vw,24px);color:var(--brand,navy);background-image:url(https://example.invalid/local.png)}</style><img src="https://example.invalid/local.png"><img src="https://example.invalid/remote.png" alt="Remote"><div class="card">Local</div>'},localPolicy);
  assert(local.document.includes('grid-template-columns:repeat(2,1fr)') && !local.document.includes('.unsupported:has') && local.document.includes('font-size:clamp(14px,2vw,24px)'), 'Safe rules or ordinary declarations lost');
  assert(local.html.includes('src="blob:local-checked"') && local.document.includes('url("blob:local-checked")') && !local.html.includes('src="https:'), 'Local MIME image resolution or remote blocking failed');
  assert(local.used.has(localAttachment) && local.blocked, 'Local image/remote status not recorded');
  const fragment = messageDocument({html:'<p style="color: red">Fragment</p>'});
  assert(fragment.document.includes('<p style="color: red">Fragment</p>'), 'HTML fragment lost');
  for (const html of [
    '<div>New reply</div><div class="gmail_quote"><div>On Monday someone wrote:</div><blockquote>Old reply <a href="https://example.com/">Link</a></blockquote></div>',
    '<div>New reply<br><blockquote type="cite">Old reply</blockquote></div>',
    '<p>New reply</p><div><div id="divRplyFwdMsg">From: example</div><p>Old reply</p></div>',
    '<div>New reply</div><div class="yahoo_quoted">Old reply</div>'
  ]) {
    const result = messageDocument({html});
    const parsed = document.createElement('template'); parsed.innerHTML = result.html;
    const quote = parsed.content.querySelector('details[data-paper-knife-quote]');
    assert(quote && !quote.open && quote.querySelector('summary').textContent === 'Previous messages', 'Reply history not collapsed by default');
    assert(quote.textContent.includes('Old reply') && !quote.textContent.includes('New reply'), 'Reply history lost or current reply hidden');
    if (html.includes('href=')) assert(result.links.get('1') === 'https://example.com/', 'Quoted link lost');
  }
  for (const html of [
    '<blockquote>Ordinary quotation</blockquote><p>Current message</p>',
    '<p>Current message</p><blockquote>Ordinary quotation</blockquote>',
    '<div class="gmail_quote">Entire message</div>',
    '<p>Current message</p><blockquote type="cite">Old reply</blockquote><p>Inline response</p>'
  ]) assert(!messageDocument({html}).html.includes('data-paper-knife-quote'), 'Ambiguous quotation was collapsed');
  // Exercise the real browser DOM path, not just the pure scanner functions.
  const start = performance.now();
  const hostile = messageDocument({html:'<!--ignored-->'.repeat(5000) + '<p style="background:url(' + ' '.repeat(20000) + '">Message</p>'});
  assert(hostile.document.includes('Message'), 'Malformed CSS broke message rendering');
  assert(performance.now() - start < 2000, 'Adversarial HTML/CSS took too long to render');
  const oversized = messageDocument({html:'<style>/*' + 'x'.repeat(MAX_CSS_BLOCK) + '*/</style><p style="color:red">Visible</p>'});
  assert(oversized.cssLimited && !oversized.document.includes('x'.repeat(100)) && oversized.document.includes('color:red'), 'Oversized style limit failed');
  const block = '/*' + 'x'.repeat(MAX_CSS_BLOCK - 4) + '*/';
  const aggregate = messageDocument({html:`<style>${block}</style><style>${block}</style><p style="color:red">Visible</p>`});
  assert(MAX_EMAIL_CSS === 2 * MAX_CSS_BLOCK && aggregate.cssLimited && !aggregate.document.includes('style="color:red"'), 'Combined style limit failed');
  const deep = messageDocument({html:'<div>'.repeat(LIMITS.htmlDepth+1)+'deep'+'</div>'.repeat(LIMITS.htmlDepth+1),text:'Plain text fallback'});
  assert(!deep.rich && deep.document.includes('Plain text fallback') && deep.notices.length, 'DOM depth limit failed');
  const malformedAttributes = '<div x=unquoted" '+Array.from({length:1000},(_,i)=>`a${i}=x`).join(' ')+'>Too many attributes</div>';
  const attributeFallback=messageDocument({html:malformedAttributes,text:'Attribute fallback'});
  assert(!attributeFallback.rich && attributeFallback.document.includes('Attribute fallback'),'Malformed attribute preflight bypass');
  const testTemplate=document.createElement('template'); testTemplate.innerHTML=malformedAttributes;
  assert(testTemplate.content.firstElementChild.attributes.length>LIMITS.htmlTagAttributes,'Browser did not parse malformed fixture as expected');
  let rejected=false; try {assertDomBudget(testTemplate.content.firstElementChild);} catch(error) {rejected=error instanceof ResourceLimitError;}
  assert(rejected,'Parsed element attribute limit was not independently enforced');
  const effects = messageDocument({html:'<p style="filter:blur(10px)!important;animation:spin 1s infinite!important;color:red">Effect</p>'});
  assert(effects.effectsLimited && !effects.html.includes('blur(10px)') && !effects.html.includes('spin 1s') && effects.html.includes('color'), 'Inline effect guard failed');
  assert(effects.document.includes('animation:none!important'), 'Missing stylesheet effect guard');
  const sheetEffects = messageDocument({html:'<style>@layer sender {#effect{animation:spin 1s infinite!important;filter:blur(10px)!important;transition:all 5s!important;}}</style><p id="effect">Check computed CSS</p>'});
  const frame=document.createElement('iframe'); frame.sandbox='allow-same-origin';
  try {
    const loaded=new Promise((resolve,reject)=>{const timeout=setTimeout(()=>reject(new Error('Test iframe timed out')),2000);frame.addEventListener('load',()=>{clearTimeout(timeout);resolve();},{once:true});});
    frame.srcdoc=sheetEffects.document; document.body.append(frame); await loaded;
    const actual=frame.contentWindow.getComputedStyle(frame.contentDocument.getElementById('effect'));
    assert(actual.animationName==='none' && actual.filter==='none' && actual.transitionDuration==='0s','Author !important effects bypassed resource guard');
  } finally {frame.remove();}
  // Exercise actual parsing and layout, not just source inspection. Large
  // rule counts and expensive relational selectors are dropped before load.
  const cssStart=performance.now();
  const hostileStyles = messageDocument({html:`<style>${'.item{color:red}'.repeat(CSS_COMPLEXITY.rules+1)}</style><style>.item:has(span){color:red}</style><style>.item{box-shadow:0 0 8px red!important;clip-path:circle(5%)!important;transform:scale(10)!important}.item::before{content:"generated"!important}</style><style>#math{width:calc(16384px * 16384)}</style><style>#columns{columns:16384}</style><style>.nested{font-size:2em}</style><div id="huge" style="width:999999px">Safe text</div><div id="math">Math</div><div id="columns">Columns</div><div id="tiled" style="background-repeat:repeat!important">Tiles</div>${'<div class="nested">'.repeat(35)}<span id="nested">Nested</span>${'</div>'.repeat(35)}${'<div class="item"><span>Item</span></div>'.repeat(1500)}`});
  assert(hostileStyles.cssLimited && !hostileStyles.document.includes(':has(span)') && !hostileStyles.document.includes('999999px'),'Complex CSS survived sanitization');
  const stressFrame=document.createElement('iframe'); stressFrame.sandbox='allow-same-origin';
  try {
    const loaded=new Promise((resolve,reject)=>{const timeout=setTimeout(()=>reject(new Error('Hostile stylesheet iframe timed out')),3000);stressFrame.addEventListener('load',()=>{clearTimeout(timeout);resolve();},{once:true});});
    stressFrame.srcdoc=hostileStyles.document; document.body.append(stressFrame); await loaded;
    const item=stressFrame.contentDocument.querySelector('.item');
    const computed=stressFrame.contentWindow.getComputedStyle(item);
    const pseudo=stressFrame.contentWindow.getComputedStyle(item,'::before');
    assert(computed.boxShadow!=='none' && computed.clipPath==='none' && computed.transform==='none','Bounded static shadow or expensive effect policy failed');
    assert(pseudo.content==='"generated"','Safe literal generated content lost');
    assert(stressFrame.contentDocument.body.getBoundingClientRect().width<16384,'Huge layout width survived');
    const byId=id=>stressFrame.contentDocument.getElementById(id);
    const style=id=>stressFrame.contentWindow.getComputedStyle(byId(id));
    assert(byId('math').getBoundingClientRect().width<16384 && style('columns').columnCount==='auto','Arithmetic or multicolumn limit bypassed');
    assert(parseFloat(style('nested').fontSize)<=128,'Nested relative font sizing compounded');
    assert(style('tiled').backgroundRepeat==='no-repeat','Repeating background bypassed guard');
    assert(performance.now()-cssStart<3000,'Hostile stylesheet rendering took too long');
  } finally {stressFrame.remove();}
  const compatible=messageDocument({html:`<style>.card{color:green;font-size:1.25rem;line-height:150%;width:calc(100px * 100px);box-shadow:0 0 4px #333;transform:rotate(5deg);filter:grayscale(.5)}.grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}.card::before{content:"Label"}</style><div class="card" id="target">Card</div><a href="#target">Jump</a><a name="legacy">Legacy target</a><div class="grid"><p>Left</p><p>Right</p></div><form action="https://example.invalid"><label for="field">Question</label><input id="field" value="Answer" formaction="https://example.invalid"><button>Submit label</button></form><details open><summary>Details</summary><p>Visible</p></details><noscript>Static fallback</noscript><img srcset="cid:logo 1x, https://example.invalid/pixel 2x" alt="Logo">`},createImagePolicy(new Map([['logo',{mimeType:'application/octet-stream',content:png}]]),()=> 'blob:example-image'));
  assert(compatible.cssLimited && compatible.document.includes('font-size:1.25rem') && compatible.document.includes('color:green') && !compatible.document.includes('calc(100px * 100px)'),'Safe declarations lost alongside a rejected one');
  const rendered=document.createElement('iframe');rendered.sandbox='allow-same-origin';
  try {
    const loaded=new Promise((resolve,reject)=>{const timeout=setTimeout(()=>reject(new Error('Compatibility iframe timed out')),2000);rendered.addEventListener('load',()=>{clearTimeout(timeout);resolve();},{once:true});});
    rendered.srcdoc=compatible.document;document.body.append(rendered);await loaded;
    const d=rendered.contentDocument, view=rendered.contentWindow, card=view.getComputedStyle(d.querySelector('.card'));
    assert(card.color==='rgb(0, 128, 0)' && card.boxShadow!=='none' && card.transform!=='none' && card.filter!=='none','Ordinary static CSS was lost');
    assert(view.getComputedStyle(d.querySelector('.grid')).display==='grid','Fixed-track grid was lost');
    assert(d.querySelector('details').open && d.body.textContent.includes('Static fallback'),'Static HTML content was lost');
    assert(!d.querySelector('form,[formaction],[action]') && d.querySelector('input').disabled && d.querySelector('button').disabled && d.body.textContent.includes('Submit label'),'Form capabilities were not removed safely');
    assert(compatible.links.get(d.querySelector('a').dataset.emlLinkId)==='#target' && d.getElementById('legacy'),'Internal navigation was lost');
    assert(d.querySelector('img').getAttribute('src')==='blob:example-image' && !d.querySelector('img').hasAttribute('srcset'),'CID image candidate not safely selected');
  } finally {rendered.remove();}
  const cooperative = await messageDocumentAsync({html:'<p style="color:green">Safe text</p><script>ignored</script>'});
  assert(cooperative.rich && cooperative.document.includes('Safe text') && !cooperative.document.includes('<script>'), 'Cooperative path bypassed sanitization');
  const controller = new AbortController();
  const pending = messageDocumentAsync({html:'<p>Text</p>'.repeat(2000)},undefined,'',{signal:controller.signal,sliceMs:0});
  setTimeout(()=>controller.abort(),0);
  let cancelled = false;
  try {await pending;} catch (error) {cancelled = error.name === 'AbortError';}
  assert(cancelled,'Cooperative renderer ignored cancellation');
  // Exercise collapsed reply history in the real viewer.
  const viewer = document.createElement('iframe');
  try {
    const loaded = new Promise((resolve,reject)=>{const timeout=setTimeout(()=>reject(new Error('Viewer iframe timed out')),5000);viewer.addEventListener('load',()=>{clearTimeout(timeout);resolve();},{once:true});});
    viewer.src = '../'; document.body.append(viewer); await loaded;
    const d = viewer.contentDocument, win = viewer.contentWindow;
    const input = d.getElementById('file-input');
    const data = new win.DataTransfer();
    data.items.add(new win.File(['From: test@example.invalid\r\nSubject: Quoted reply test\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Example</p><div class="gmail_quote">'+ '<p>Old message</p>'.repeat(20) + '</div>'], 'quoted-reply-test.eml', {type:'message/rfc822'}));
    input.files = data.files; input.dispatchEvent(new win.Event('change',{bubbles:true}));
    const message = d.getElementById('email-body');
    const until = performance.now() + 5000;
    while ((message.contentDocument?.readyState !== 'complete' || d.getElementById('reader').hidden || !message.contentDocument?.querySelector('details[data-paper-knife-quote]')) && performance.now() < until) await new Promise(resolve=>setTimeout(resolve,20));
    const quote = message.contentDocument.querySelector('details[data-paper-knife-quote]');
    assert(quote && !quote.open,'Viewer did not initially collapse quoted content');
    const collapsedHeight = parseInt(message.style.height,10);
    quote.querySelector('summary').click();
    const expandUntil = performance.now() + 2000;
    while (parseInt(message.style.height,10) <= collapsedHeight && performance.now() < expandUntil) await new Promise(resolve=>setTimeout(resolve,20));
    assert(quote.open && parseInt(message.style.height,10) > collapsedHeight,'Expanding history did not resize viewer');
    quote.querySelector('summary').click();
    const collapseUntil = performance.now() + 2000;
    while (parseInt(message.style.height,10) > collapsedHeight && performance.now() < collapseUntil) await new Promise(resolve=>setTimeout(resolve,20));
    assert(!quote.open && parseInt(message.style.height,10) <= collapsedHeight,'Collapsing history did not resize viewer');
  } finally {viewer.remove();}
  document.getElementById('result').textContent = 'PASS: document styling, fragments, image dimensions, CID images, link isolation, active-content filtering, adversarial scanning, CSS budgets and quoted replies.';
} catch (error) {
  document.getElementById('result').textContent = `FAIL: ${error.message}`;
  throw error;
}
