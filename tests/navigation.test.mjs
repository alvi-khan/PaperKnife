import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

test('only the home screen links to the project repository in an isolated new tab', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const repo = /<a\b[^>]*href="https:\/\/github\.com\/alvi-khan\/PaperKnife"[^>]*>/g;
  assert.equal([...html.matchAll(repo)].length, 1);
  const welcome = html.match(/<section\b[^>]*id="welcome"[\s\S]*?<\/section>/)?.[0];
  const link = welcome?.match(repo)?.[0];
  assert.ok(link);
  assert.match(link, /target="_blank"/);
  assert.match(link, /rel="noopener noreferrer"/);
  assert.match(link, /aria-label="View on GitHub \(opens in a new tab\)"/);
});
