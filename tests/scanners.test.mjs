import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {htmlOpeningAttributes, rewriteCssUrls, createCssBudget, createCssComplexityBudget, CSS_COMPLEXITY, MAX_EMAIL_CSS, MAX_CSS_BLOCK} from '../js/scanners.js';

test('HTML prologue scanner handles comments, doctype, mixed case, and quoted greater-than signs', () => {
  assert.equal(htmlOpeningAttributes('\ufeff\r\n<!-- ignored <html fake> --!>\n<!DOCTYPE html PUBLIC "x>y">\n<HTML lang="en" style=\'content: ">"\'>'), ' lang="en" style=\'content: ">"\'');
  assert.equal(htmlOpeningAttributes('<!--><html>'), '');
  assert.equal(htmlOpeningAttributes('<html/>'), '/');
  assert.equal(htmlOpeningAttributes('<htmlish>'), null);
  assert.equal(htmlOpeningAttributes('<p><html>'), null);
  assert.equal(htmlOpeningAttributes('<!-- unclosed <html lang="en">'), null);
  assert.equal(htmlOpeningAttributes('<html title="unterminated>'), null);
});

const replace = url => url === 'cid:ok' ? 'url("blob:local")' : undefined;

test('CSS tokenizer rewrites ordinary CID URL tokens and preserves other content', () => {
  const css = `a{background:URL( cid:ok );mask:url('cid:ok');border-image:url("cid:ok");content:"url(cid:ok)";/*url(cid:ok)*/ src:url(https://example.invalid/a);filter:myurl(cid:ok);background:url(cid:other);src:url(ci\\64 :ok)}`;
  const expected = css.replace('URL( cid:ok )', 'url("blob:local")').replace("url('cid:ok')", 'url("blob:local")').replace('url("cid:ok")', 'url("blob:local")');
  assert.equal(rewriteCssUrls(css, replace), expected);
  assert.equal(rewriteCssUrls('broken:url("unterminated', replace), 'broken:url("unterminated');
  assert.equal(rewriteCssUrls('broken:url(   ', replace), 'broken:url(   ');
  assert.equal(rewriteCssUrls('broken:url( bad token );good:url(cid:ok)', replace), 'broken:url( bad token );good:url("blob:local")');
  assert.equal(rewriteCssUrls('broken:url("bad\n good:url(cid:ok)', replace), 'broken:url("bad\n good:url("blob:local")');
});

test('CSS budget caps one style block and all accepted author CSS per message', () => {
  const budget = createCssBudget();
  assert.equal(budget.accept('x'.repeat(MAX_CSS_BLOCK + 1)), false);
  assert.equal(budget.limited, true);
  assert.equal(budget.accept('x'.repeat(MAX_CSS_BLOCK)), true);
  assert.equal(budget.accept('x'.repeat(MAX_EMAIL_CSS - MAX_CSS_BLOCK)), true);
  assert.equal(budget.accept('x'), false);
  assert.equal(createCssBudget().limited, false);
});

test('CSS complexity checks constrain selectors, rules, declarations and expensive value expansion', () => {
  for (const css of [
    '.item:has(.child){color:red}', '.item:h\\61 s(.child){color:red}',
    '.x '.repeat(100)+'{color:red}',
    '.x{color:red}'.repeat(CSS_COMPLEXITY.rules+1),
    '.x{width:999999px}', '.x{width:1e300px}', '.x{width:calc(1e100 * 1px)}',
    '.x{grid-template-columns:repeat(100000,1px)}',
    '.x{--expand:1px}', '.x{width:var(--expand)}', '.x{& .nested{color:red}}',
    '.x{background:linear-gradient('+ 'red,'.repeat(100)+'blue)}',
    '.x{width:calc(16384px * 16384)}', '.x{font-size:calc(16em * 16 * 16)}',
    '.x{columns:16384}', '.x{column-count:5}', '.x{-webkit-columns:30}',
    '.x{font-size:500%}', '.x{font-size:10em}',
    '.x{font-size:2cqw}', '.x{font-size:larger}', '.x{font:16px/1000 sans-serif}',
    '.x{font-size:c\\61 lc(16px * 100)}', '.x{width:200%}',
  ]) assert.equal(createCssComplexityBudget().accept(css),false,css.slice(0,100));
  const normal = createCssComplexityBudget();
  assert.equal(normal.accept('@media(max-width:600px){.item a:hover{color:#123456;background:url("data:image/png;base64,ABC");width:100%;}}'), true);
  assert.equal(normal.accept('padding:11px;color:navy;',true),true);
  assert.equal(normal.accept('width:calc(100% - 20px);column-count:2',true),true);
  assert.equal(normal.accept('columns:4',true),true);
  assert.equal(normal.accept('font-size:1.25rem;line-height:150%;width:80vw;column-gap:20px',true),true);
  assert.equal(normal.accept('width:min(100%,600px);max-width:clamp(1px,100%,1000px)',true),true);
  assert.equal(normal.accept('width:calc(100% - 2rem);font-size:clamp(14px,2vw,24px);grid-template-columns:repeat(2,1fr);break-inside:avoid;-webkit-text-size-adjust:100%',true),true);
  assert.equal(normal.accept('display:grid;grid-template-columns:1fr 1fr;gap:12px',true),true);
  assert.equal(normal.accept('--brand:#123456;color:var(--brand)',true),true);
  assert.equal(normal.accept('--brand:rgb(16,32,64);color:var(--brand, rgba(10,20,30,.5)); transform:translateX(5px);filter:grayscale(.2) contrast(1.1)',true),true);
  assert.equal(normal.accept('transform:rotate(5deg);box-shadow:0 0 8px #000;content:"Hello"',true),true);
  assert.equal(normal.accept('filter:grayscale(1);font:16px/150% Arial',true),true);
  assert.equal(normal.accept('width:calc(200% - 20px)',true),false);
  assert.equal(normal.accept('width:999999px',true),false);
  const aggregate = createCssComplexityBudget();
  for (let i=0;i<CSS_COMPLEXITY.rules;i++) assert.equal(aggregate.accept('.x{color:red}'),true);
  assert.equal(aggregate.accept('.x{color:red}'),false);
  assert.equal(aggregate.limited,true);
});

test('CSS filter keeps neighbouring safe declarations and rejects structural limits', () => {
  const budget=createCssComplexityBudget();
  const filtered=budget.filter('p{color:red;width:calc(100px * 100px);padding:12px} .footer{color:navy}');
  assert.match(filtered,/color:red/);assert.match(filtered,/padding:12px/);assert.match(filtered,/color:navy/);
  assert.doesNotMatch(filtered,/calc/);assert.ok(budget.limited);
  assert.equal(createCssComplexityBudget().filter('color:green;grid-template-columns:repeat(100000,1px);padding:5px',true),'color:green;;padding:5px');
  assert.equal(createCssComplexityBudget().filter('font-size:150%; color:green',true),'font-size:min(150%, 128px); color:green');
  assert.equal(createCssComplexityBudget().filter('.item:has(.child){color:red}'),'');
  assert.equal(createCssComplexityBudget().filter('p{color:red}@media(max-width:600px){.item:has(.child){color:red}a{color:blue}}.footer{color:navy}'),'p{color:red}@media(max-width:600px){a{color:blue}}.footer{color:navy}');
  assert.equal(createCssComplexityBudget().filter('@container x{p{color:red}}.ok{color:green}'),'.ok{color:green}');
});

test('adversarial prologues and malformed CSS finish within a bounded runtime', () => {
  // Use a separate process with a watchdog so a future ReDoS regression fails
  // rather than hanging the entire test suite.
  const scannerUrl = new URL('../js/scanners.js', import.meta.url).href;
  const program = String.raw`
    import assert from 'node:assert/strict';
    import {htmlOpeningAttributes,rewriteCssUrls,createCssComplexityBudget,MAX_CSS_BLOCK} from ${JSON.stringify(scannerUrl)};
    const start = performance.now();
    const comments = '<!--ignored-->'.repeat(50000);
    assert.equal(htmlOpeningAttributes(comments + '<p>no opening tag'), null);
    assert.equal(htmlOpeningAttributes(comments + '<html lang="en">'), ' lang="en"');
    assert.equal(htmlOpeningAttributes('<!--' + 'x'.repeat(500000)), null);
    const cases = [
      'url(' + ' '.repeat(MAX_CSS_BLOCK - 4),
      'url("' + ' '.repeat(MAX_CSS_BLOCK - 5),
      'url( '.repeat(Math.floor(MAX_CSS_BLOCK / 5)),
      'url(" \\'.repeat(Math.floor(MAX_CSS_BLOCK / 7)),
      '/*' + 'url(cid:ok)'.repeat(20000),
    ];
    for (const css of cases) assert.equal(rewriteCssUrls(css, () => undefined), css);
    const complex = ['.x{width:'+'9'.repeat(MAX_CSS_BLOCK)+'px}', '.x{color:red}'.repeat(20000), '.x:has('.repeat(1000)+'p'+')'.repeat(1000)+'{color:red}'];
    for (const css of complex) assert.equal(createCssComplexityBudget().accept(css),false);
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 1500, 'Scanner stress suite took ' + elapsed.toFixed(1) + ' ms');
    console.log(elapsed.toFixed(1) + ' ms');
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', program], {encoding: 'utf8', timeout: 5000, windowsHide: true});
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr || child.stdout);
  console.log('Adversarial scanner runtime:', child.stdout.trim());
});
