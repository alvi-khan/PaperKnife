import {parseEmail, attachmentTransfers} from './parse-email.js';

self.addEventListener('message', async ({data: file}) => {
  try {
    const email = await parseEmail(file);
    self.postMessage({email}, attachmentTransfers(email));
  } catch (error) {
    self.postMessage({error: error?.code || 'EPARSE'});
  }
});
