import {LIMITS, ResourceLimitError} from './limits.js';
import {workerSource} from './worker-source.js';

// A fresh isolated worker for each parse, without fetching code. Blob workers
// inherit their creator's CSP, including the post-startup network restrictions.
let workerUrl;
function createLocalWorker() {
  // One trusted blob for the page lifetime, reused by replacement workers.
  workerUrl ??= URL.createObjectURL(new Blob([workerSource], {type:'text/javascript'}));
  return new Worker(workerUrl);
}

export function createParseClient(makeWorker = createLocalWorker, timeoutMs = LIMITS.parseMs) {
  let active;
  const cancel = () => active?.finish(new DOMException('Parsing cancelled', 'AbortError'));
  function parse(file) {
    cancel();
    return new Promise((resolve, reject) => {
      const worker = makeWorker();
      let finished = false, timer;
      function finish(error, email) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        worker.terminate();
        if (active?.finish === finish) active = undefined;
        if (error) reject(error); else resolve(email);
      }
      active = {finish};
      timer = setTimeout(() => finish(new ResourceLimitError('Reading this email exceeded the 15-second processing limit.')), timeoutMs);
      worker.onmessage = ({data}) => {
        if (data.email) finish(null, data.email);
        else if (['EMAXNESTINGDEPTH','EMAXHEADERSIZE','EMAXPARTCOUNT','EMAXFORWARDEDADDRESSES'].includes(data.error)) finish(new ResourceLimitError('This email exceeds MIME complexity limits.'));
        else finish(new Error('Could not parse the email.'));
      };
      worker.onerror = () => finish(new Error('The email parser failed.'));
      worker.onmessageerror = () => finish(new Error('Could not read the parsed email.'));
      try { worker.postMessage(file); } catch (error) { finish(error); }
    });
  }
  return {parse, cancel};
}
