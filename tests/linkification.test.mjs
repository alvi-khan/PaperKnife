import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {messageDocument} from '../js/renderer.js';
import {LIMITS} from '../js/limits.js';

test('plain-text linkification preserves punctuation and escaping', () => {
  const output = messageDocument({text: 'Before https://example.com/path?x=1&y=2.,;!? after https://example.com/next. <end>'});
  assert.deepEqual([...output.links.values()], ['https://example.com/path?x=1&y=2', 'https://example.com/next']);
  assert.equal(output.html, '<div class="plain">Before <a href="#" data-eml-link-id="1">https://example.com/path?x=1&amp;y=2</a>.,;!? after <a href="#" data-eml-link-id="2">https://example.com/next</a>. &lt;end&gt;</div>');
});

test('plain-text trailing reply history collapses without removing content or links', () => {
  for (const text of [
    'Current reply\r\n\r\nOn Monday, Jane wrote:\r\n> Hello\r\n> https://example.com/',
    'Current reply\n\n> Hello\n> https://example.com/',
    'Current reply\n\n-----Original Message-----\nFrom: Jane\nHello https://example.com/'
  ]) {
    const output = messageDocument({text});
    assert.match(output.html, /Current reply[\s\S]*<details data-paper-knife-quote><summary>Previous messages<\/summary>/);
    assert.ok(output.html.includes('Hello'));
    assert.equal(output.links.get('1'),'https://example.com/');
  }
  for (const text of ['> Only a quote\n> Another line', 'Current reply\n> One quote', 'Current reply\n> Old text\nInline reply', '-----Original Message-----\nEntire message']) {
    assert.ok(!messageDocument({text}).html.includes('data-paper-knife-quote'));
  }
});

test('URL length limit applies to the entire candidate before trimming punctuation', () => {
  const prefix = 'https://example.com/';
  const atLimit = prefix + 'x'.repeat(LIMITS.linkChars - prefix.length);
  const accepted = messageDocument({text: atLimit});
  assert.equal(accepted.links.get('1'), atLimit);
  const oversized = [atLimit + 'x', prefix + '.'.repeat(LIMITS.linkChars), prefix + '!'.repeat(LIMITS.linkChars) + 'x&y'];
  for (const raw of oversized) {
    const output = messageDocument({text: raw + ' https://example.com/next.'});
    assert.deepEqual([...output.links.values()], ['https://example.com/next']);
    assert.equal(output.html, '<div class="plain">' + raw.replaceAll('&', '&amp;') + ' <a href="#" data-eml-link-id="1">https://example.com/next</a>.</div>');
  }
});

test('adversarial plain-text linkification finishes within a bounded runtime', () => {
  // Isolate the workload in a child process so a future ReDoS regression
  // cannot freeze the test runner. Cover the actual full rendering path.
  const renderer = new URL('../js/renderer.js', import.meta.url).href;
  const limits = new URL('../js/limits.js', import.meta.url).href;
  const program = `
    import assert from 'node:assert/strict';
    import {messageDocument} from ${JSON.stringify(renderer)};
    import {LIMITS} from ${JSON.stringify(limits)};
    const prefix = 'https://example.com/';
    const start = performance.now();
    for (const size of [10000, 20000, 40000, LIMITS.textChars]) {
      const input = prefix + '.'.repeat(size - prefix.length - 1) + 'x';
      const t = performance.now();
      const output = messageDocument({text: input});
      assert.equal(output.links.size, 0);
      assert.equal(output.html, '<div class="plain">' + input + '</div>');
      console.log(size + ' characters: ' + (performance.now() - t).toFixed(2) + ' ms');
    }
    // Exercise the scan itself, not only the early rejection, using as many
    // near-limit valid candidates with long trailing punctuation as will fit.
    const raw = prefix + '!'.repeat(LIMITS.linkChars - prefix.length);
    const count = Math.floor(LIMITS.textChars / (raw.length + 1));
    const output = messageDocument({text: (raw + ' ').repeat(count)});
    assert.equal(output.links.size, count);
    assert.ok([...output.links.values()].every(url => url === prefix));
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 1500, 'Plain-text stress suite took ' + elapsed.toFixed(1) + ' ms');
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', program], {encoding: 'utf8', timeout: 5000, windowsHide: true});
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr || child.stdout);
  console.log('Plain-text linkification timings:\n' + child.stdout.trim());
});
