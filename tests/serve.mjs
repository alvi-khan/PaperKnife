// Local preview only. No runtime server is needed on GitHub Pages.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const types = {'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml'};
const assets = new Set([
  'index.html', 'favicon.svg', 'logo.svg', 'css/styles.css', 'tests/renderer.html', 'tests/renderer.test.js', 'tests/slow-render.html',
  ...'app attachment-safety download-urls header-safety fonts jost-data images limits parse-client parse-email parse-worker worker-source network-policy renderer scanners'.split(' ').map(name => `js/${name}.js`),
  ...'address-parser base64-decoder base64-encoder boundary-stack chunk-writer decode-strings errors html-entities mime-node otp-token pass-through-decoder postal-mime qp-decoder text-format'.split(' ').map(name => `vendor/postal-mime/dist/esm/${name}.js`),
]);

function assetPath(base, requestUrl) {
  const raw = requestUrl.split('?', 1)[0];
  if (!raw.startsWith('/') || raw.startsWith('//')) return null;
  const relative = decodeURIComponent(raw).slice(1) || 'index.html';
  if (!assets.has(relative)) return null;
  let filename = base;
  for (const segment of relative.split('/')) {
    filename = path.join(filename, segment);
    if (fs.lstatSync(filename).isSymbolicLink()) return null;
  }
  if (path.relative(base, fs.realpathSync(filename)) !== relative.split('/').join(path.sep) || !fs.statSync(filename).isFile()) return null;
  return filename;
}

export function createPreviewServer(projectRoot = root) {
  const base = fs.realpathSync(projectRoot);
  const server = http.createServer((req, res) => {
    const headers = {'X-Content-Type-Options':'nosniff','Cache-Control':'no-store'};
    const fail = (status, message) => { res.writeHead(status, {...headers,'Content-Type':'text/plain; charset=utf-8'}); res.end(message); };
    const port = server.address()?.port;
    const hosts = req.rawHeaders.filter((_, i) => i % 2 === 0).filter(name => name.toLowerCase() === 'host');
    if (hosts.length !== 1 || ![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) return fail(400, 'Invalid host');
    if (!['GET','HEAD'].includes(req.method)) return fail(405, 'Method not allowed');
    try {
      const filename = assetPath(base, req.url);
      if (!filename) return fail(404, 'Not found');
      const content = fs.readFileSync(filename);
      res.writeHead(200, {...headers,'Content-Type':types[path.extname(filename)],'Content-Length':content.length});
      res.end(req.method === 'HEAD' ? undefined : content);
    } catch { fail(404, 'Not found'); }
  });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] || 8080);
  const server = createPreviewServer();
  server.listen(port, '127.0.0.1', () => console.log(`Preview: http://127.0.0.1:${server.address().port}/`));
}
