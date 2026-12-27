// Optional real-browser regression. Install Playwright locally or set
// PLAYWRIGHT_MODULE to an existing installation, and optionally BROWSER_EXECUTABLE.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {createPreviewServer} from './serve.mjs';
const require = createRequire(import.meta.url);
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const server = createPreviewServer();
const requests = [];
server.on('request', req=>requests.push(req.url));
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
let browser;
try {
  browser = await chromium.launch(process.env.BROWSER_EXECUTABLE ? {executablePath:process.env.BROWSER_EXECUTABLE} : {});
  const context = await browser.newContext();
  const browserRequests = [];
  context.on('request', req=>{if (/^https?:/.test(req.url())) browserRequests.push(req.url());});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(()=>!document.getElementById('choose-file').disabled);
  const initialCount = requests.length, initialBrowserCount = browserRequests.length;
  const body = page.frameLocator('#email-body').locator('body');
  async function open(name, expected) {
    const buffer = await readFile(new URL(name,import.meta.url));
    await page.locator('#file-input').setInputFiles({name,mimeType:'message/rfc822',buffer});
    await page.locator('#reader').waitFor({state:'visible'});
    await page.waitForFunction(expected=>document.querySelector('#email-body').contentDocument?.body?.textContent.includes(expected),expected);
    assert.ok((await body.textContent()).includes(expected));
  }
  // Normal connected browser, then completely offline, without reloading.
  await open('sample.eml','Please review the attached report.');
  await page.locator('#email-body').evaluate(frame=>{if (!frame.contentDocument?.querySelector('meta[name="paper-knife-frame"]')) throw Error('No email rendered');});
  await page.frameLocator('#email-body').getByText('Example link',{exact:true}).click();
  await page.locator('#link-dialog').waitFor({state:'visible'});
  await page.locator('#link-cancel').click();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button',{name:'Download report.txt'}).click();
  const download = await downloadPromise;
  assert.equal(download.suggestedFilename(),'report.txt');
  await page.locator('#home-link').click();
  await context.setOffline(true);
  await open('plain.eml','Visit https://example.com for details.');
  await page.locator('#close-file').click();
  await open('sample.eml','Please review the attached report.');
  await page.locator('#close-file').click();
  assert.equal(await page.locator('#welcome').isVisible(),true);
  assert.deepEqual(requests.slice(initialCount),[]);
  assert.deepEqual(browserRequests.slice(initialBrowserCount),[]);
  assert.deepEqual(errors,[]);
  console.log('Passed: connected and offline email opening, closing and repeated worker creation with no HTTP requests.');
} finally {
  await browser?.close();
  await new Promise(resolve=>server.close(resolve));
}
