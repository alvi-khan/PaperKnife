import {messageDocument, messageDocumentAsync} from './renderer.js';
import {cidKey, createImagePolicy, attachmentLocations} from './images.js';
import {createParseClient} from './parse-client.js';
import {LIMITS, ResourceLimitError} from './limits.js';
import {loadJost} from './fonts.js';
import {inspectHeader} from './header-safety.js';
import {createDownloadUrls} from './download-urls.js';
import {lockNetwork} from './network-policy.js';

// Create trusted font blobs once, before any file is selected. No network fetch.
const fontReady = loadJost().then(css => {
  if (css) {
    const style = document.createElement('style');
    style.textContent = css;
    document.head.append(style);
  }
  return css;
});

const $ = id => document.getElementById(id);
const input = $('file-input'), reader = $('reader'), welcome = $('welcome'), frame = $('email-body');
let offlineReady = false;
let generation = 0, currentUrls = [], observer;
const SLOW_RENDER_MS = 2000;
let activeRender = null, frameSequence = 0, expectedFrame = null;
let currentLinks = new Map(), pendingDestination = null;
const linkDialog = $('link-dialog');
const attachmentDialog = $('attachment-dialog');
let pendingAttachment = null;
const parser = createParseClient();
const downloads = createDownloadUrls();
globalThis.addEventListener?.('pagehide', () => { downloads.clear(); dismissAttachment(); });
let headerFlags = new Set();

const sizes = bytes => bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
function headerValue(value, options, onShortened) {
  const result = inspectHeader(value, options);
  if (result.mixedScript) headerFlags.add('Some header text mixes scripts that can contain visually similar characters.');
  if (result.truncated) onShortened?.();
  return result.text + (result.idnDomain ? ` (domain: ${result.idnDomain})` : '');
}
function renderHeaderValue(node, value, options, limited = false) {
  const text = headerValue(value, options, () => {limited = false;});
  node.textContent = text + (limited ? '…' : '');
}
function isolated(value, address = false, max = 512) {
  const node = document.createElement('bdi');
  node.dir = address ? 'ltr' : 'auto';
  if (address) node.className = 'header-address';
  node.textContent = headerValue(value, {address,max});
  return node;
}
function addressLabel(a) {
  const fragment = document.createDocumentFragment();
  if (!a) return fragment;
  if (a.name) fragment.append(isolated(a.name));
  if (a.group) fragment.append(': ', addressList(a.group));
  else if (a.address) {
    if (a.name) fragment.append(' <');
    fragment.append(isolated(a.address,true,2048));
    if (a.name) fragment.append('>');
  }
  return fragment;
}
function addressList(list = []) {
  const fragment = document.createDocumentFragment();
  list.forEach((a,index) => {if (index) fragment.append(', '); fragment.append(addressLabel(a));});
  return fragment;
}
function renderRecipientSummary(list = [], limited = false) {
  const summary = $('recipient-summary');
  summary.replaceChildren();
  if (!list.length) summary.textContent = 'Recipient details';
  else {
    summary.append('to ');
    list.slice(0,5).forEach((a,index) => {if (index) summary.append(', '); summary.append(isolated(a.name || a.address || 'Unknown',!a.name && Boolean(a.address),80));});
    if (list.length > 5) summary.append(` and ${list.length-5} more`);
  }
  if (limited) summary.append(' …');
}

function setHeaderMode(technical) {
  $('header-mode').checked = technical;
  $('header-details').hidden = technical;
  $('raw-header-source').hidden = !technical;
  $('technical-header-notice').hidden = !technical || !$('technical-header-notice').textContent;
}

function showStatus(message = '', error = false) {
  const status = $('status'); status.textContent = message; status.hidden = !message; status.classList.toggle('error', error);
}

function clearLinkDetails() {
  pendingDestination = null;
  for (const id of ['link-host', 'link-address', 'link-warning', 'link-copy-status']) $(id).textContent = '';
}
function clearAttachmentDetails() {
  pendingAttachment = null;
  for (const id of ['attachment-confirm-name','attachment-confirm-extension','attachment-confirm-mime','attachment-confirm-size']) $(id).textContent = '';
  $('attachment-confirm-risks').replaceChildren();
}

function clearRenderState() {
  if (activeRender) {
    clearTimeout(activeRender.timer);
    activeRender.controller.abort();
    activeRender = null;
  }
  $('render-progress').hidden = true;
  $('render-status').textContent = '';
  $('stop-render').hidden = true;
}

function showSlowRender(task, completed = false) {
  if (activeRender !== task) return;
  $('render-progress').hidden = false;
  $('render-status').textContent = completed ? 'Formatted rendering took longer than expected.' : 'This email is taking longer than expected to render.';
  $('stop-render').textContent = completed ? 'Switch to plain text' : 'Stop rendering';
  $('stop-render').hidden = false;
}

function clearMessageBody() {
  clearRenderState();
  expectedFrame = null;
  dismissLink();
  currentLinks.clear();
  observer?.disconnect(); observer = undefined;
  frame.srcdoc = ''; frame.style.height = '110px'; frame.classList.remove('rich');
  currentUrls.forEach(url => URL.revokeObjectURL(url)); currentUrls = [];
}

function resetMessage() {
  reader.hidden = true;
  clearMessageBody();
  dismissAttachment();
  downloads.reset(); headerFlags.clear();
  for (const id of ['subject', 'sender-name', 'sender-address', 'avatar', 'filename', 'file-size', 'date', 'recipient-summary', 'resource-notice', 'header-warning', 'technical-header-notice', 'attachment-omission', 'attachment-status']) $(id).textContent = '';
  $('date').removeAttribute('datetime');
  $('header-details').replaceChildren(); $('attachment-list').replaceChildren();
  $('attachment-heading').textContent = 'Attachments';
  for (const id of ['attachment-section', 'attachment-omission', 'attachment-status', 'resource-notice', 'header-warning']) $(id).hidden = true;
  $('details').open = false;
  setHeaderMode(false);
  $('raw-header-source').textContent = '';
}

function closeMessage() {
  generation++; parser.cancel(); $('cancel-parse').hidden = true; resetMessage(); input.value = ''; welcome.hidden = false; $('topbar').hidden = true; $('open-file').hidden = true; showStatus();
  $('choose-file').focus();
}

function addHeader(label, value, limited = false) {
  if (!value || (typeof value !== 'string' && !value.childNodes.length)) {
    if (!limited) return;
    value = '…';
    limited = false;
  }
  const dt = document.createElement('dt'), dd = document.createElement('dd');
  dt.textContent = `${label}:`;
  if (typeof value === 'string') { dd.dir = 'auto'; renderHeaderValue(dd,value,undefined,limited); }
  else { dd.dir = 'ltr'; dd.append(value); if (limited) dd.append(' …'); }
  $('header-details').append(dt, dd);
}

function localDate(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(undefined, {dateStyle:'medium', timeStyle:'short'}).format(date);
}

function createIcon(path) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox','0 0 24 24'); svg.setAttribute('aria-hidden','true');
  const p = document.createElementNS(svg.namespaceURI, 'path'); p.setAttribute('d',path); svg.append(p); return svg;
}

function download(attachment, name) {
  // Force download instead of opening potentially active attachment types.
  const url = downloads.acquire(attachment);
  const waitMessage = 'Please wait a moment for earlier attachment downloads to be released, then try again.';
  const status = $('attachment-status');
  status.textContent = url ? '' : waitMessage;
  status.hidden = Boolean(url);
  if (!url) return;
  const link = document.createElement('a'); link.href = url; link.download = name;
  document.body.append(link); try { link.click(); } finally { link.remove(); }
}

function renderAttachments(attachments, omitted = 0) {
  $('attachment-heading').textContent = `${attachments.length} attachment${attachments.length === 1 ? '' : 's'}`;
  const omission = $('attachment-omission');
  omission.textContent = omitted ? `${omitted} attachment${omitted === 1 ? ' was' : 's were'} omitted due to attachment limits. The original EML is unchanged.` : '';
  omission.hidden = !omitted;
  $('attachment-section').hidden = !attachments.length && !omitted;
  const list = $('attachment-list');
  list.replaceChildren();
  for (const attachment of attachments) {
    const {name, basename, extension, warnings, notices = []} = attachment.nameInfo;
    const sizeLabel = sizes(attachment.content.byteLength);
    const button = document.createElement('button'); button.type = 'button'; button.className = 'attachment-item'; button.title = `Download ${name}`; button.setAttribute('aria-label',`Download ${name}`);
    const info = document.createElement('span'); info.className = 'attachment-info';
    const title = document.createElement('strong'); title.textContent = basename || '(No base name)'; title.dir = 'auto';
    const type = document.createElement('span'); type.className = 'attachment-extension'; type.dir = 'ltr'; type.textContent = extension || 'No extension';
    const size = document.createElement('span'); size.className = 'muted'; size.textContent = sizeLabel;
    info.append(title,type,size);
    for (const message of notices) {
      const note = document.createElement('span'); note.className = 'attachment-notice'; note.textContent = message; info.append(note);
    }
    for (const warning of warnings) {
      const note = document.createElement('span'); note.className = 'attachment-warning'; note.textContent = warning; info.append(note);
    }
    if (warnings.length) button.setAttribute('aria-label', `Download ${name}. ${warnings.join(' ')}`);
    button.append(createIcon('M6 3h8l4 4v14H6zM14 3v5h4'),info,createIcon('M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5'));
    button.addEventListener('click', () => {
      if (!warnings.length) { download(attachment, name); return; }
      pendingAttachment = {attachment, name, generation};
      $('attachment-confirm-name').textContent = name;
      $('attachment-confirm-extension').textContent = extension || 'No extension';
      $('attachment-confirm-mime').textContent = inspectHeader(attachment.mimeType || '(Not declared)',{max:256}).text;
      $('attachment-confirm-size').textContent = sizeLabel;
      $('attachment-confirm-risks').replaceChildren(...warnings.map(warning => {const li = document.createElement('li'); li.textContent = warning; return li;}));
      if (!attachmentDialog.open) attachmentDialog.showModal();
      $('attachment-cancel').focus();
    });
    list.append(button);
  }
}

async function render(email, file, fontCss) {
  resetMessage();
  const limited = new Set(email.limitedHeaderFields || []);
  renderHeaderValue($('filename'),file.name,{max:512}); $('file-size').textContent = sizes(file.size);
  if (email.ambiguousSubject) $('subject').textContent = '(Multiple Subject headers - see details)';
  else renderHeaderValue($('subject'),email.subject || '(No subject)',undefined,limited.has('subject'));
  const sender = email.fromAll[0];
  if (email.ambiguousFrom || email.multipleAuthors) {
    $('sender-name').textContent = email.ambiguousFrom ? 'Ambiguous sender information' : 'Multiple authors';
    $('sender-address').textContent = 'Expand details to see all From addresses';
  } else {
    renderHeaderValue($('sender-name'),sender?.name || (sender?.address ? 'No display name' : 'Unknown sender'),{max:160});
    renderHeaderValue($('sender-address'),sender?.address || '',{address:true},limited.has('from'));
  }
  $('avatar').textContent = String.fromCodePoint(($('sender-name').textContent || '?').codePointAt(0)).toUpperCase();
  renderRecipientSummary(email.to,limited.has('to'));
  if (email.ambiguousDate) $('date').textContent = 'Multiple dates';
  else renderHeaderValue($('date'),localDate(email.date),undefined,limited.has('date'));
  if (!email.ambiguousDate && email.date && !Number.isNaN(new Date(email.date).getTime())) $('date').dateTime = new Date(email.date).toISOString();
  for (const [label, addresses] of [['From',email.fromAll],['Sender',email.senderAll],['To',email.to],['CC',email.cc],['BCC',email.bcc],['Reply-to',email.replyTo]]) {
    addHeader(label,addressList(addresses),limited.has(label.toLowerCase()));
  }
  (email.dateAll?.length ? email.dateAll : [localDate(email.date)]).forEach(value => addHeader('Date',value || '(Empty)',limited.has('date')));
  (email.subjectAll?.length ? email.subjectAll : [email.subject || '(No subject)']).forEach(value => addHeader('Subject',value || '(Empty)',limited.has('subject')));
  let technicalLimited = Boolean(email.headerSourceLimited);
  const markTechnicalShortened = () => {technicalLimited = true;};
  $('raw-header-source').textContent = (email.headerSource || []).map(({key,value}) => `${headerValue(key,{max:128},markTechnicalShortened)}: ${headerValue(value,{max:4096},markTechnicalShortened)}`).join('\n');
  $('technical-header-notice').textContent = technicalLimited ? 'Some header values were shortened or omitted for display.' : '';
  setHeaderMode(false);
  for (const notice of email.headerNotices || []) headerFlags.add(notice);
  $('header-warning').textContent = [...headerFlags].join(' '); $('header-warning').hidden = !headerFlags.size;
  welcome.hidden = true; reader.hidden = false; $('topbar').hidden = false; $('open-file').hidden = false;
  $('subject').focus({preventScroll:true}); window.scrollTo(0,0);
  if (!email.html?.trim()) {
    applyMessage(email, messageDocument({text:email.text,textLimited:email.textLimited},undefined,fontCss));
    return;
  }
  const task = {email,fontCss,controller:new AbortController(),started:performance.now(),phase:'preparing'};
  activeRender = task;
  $('render-progress').hidden = false;
  $('render-status').textContent = 'Rendering formatted email…';
  $('stop-render').hidden = true;
  renderAttachments(email.attachments,email.omittedAttachments);
  task.timer = setTimeout(() => showSlowRender(task), SLOW_RENDER_MS);
  const images = new Map();
  for (const a of email.attachments) {
    if (!a.contentId) continue;
    const key = cidKey(a.contentId);
    if (!key || images.has(key)) continue;
    images.set(key,a);
  }
  const policy = createImagePolicy(images, blob => {
    task.controller.signal.throwIfAborted();
    const url = URL.createObjectURL(blob); currentUrls.push(url); return url;
  }, undefined, attachmentLocations(email.attachments));
  try {
    const message = await messageDocumentAsync(email,policy,fontCss,{signal:task.controller.signal});
    if (activeRender !== task) return;
    task.phase = 'loading';
    if (!message.rich) clearRenderState();
    applyMessage(email,message);
  } catch (error) {
    if (activeRender !== task || task.controller.signal.aborted) return;
    showPlainFallback(task,'Formatted rendering could not be completed.');
  }
}

function applyMessage(email, message, extraNotice = '') {
  currentLinks = message.links;
  const notices = [...(email.notices || []), ...message.notices];
  if (extraNotice) notices.push(extraNotice);
  if (message.blocked) notices.push('External images and other remote resources are blocked.');
  if (message.cssLimited || message.effectsLimited) notices.push('Some formatting and visual effects may differ from the original email.');
  if (message.imageLimited) notices.push('Some inline images were omitted because of image safety or size limits. Attached image files remain downloadable if within attachment limits.');
  if (message.textLimited) notices.push('The plain-text body was shortened because it exceeded the display limit.');
  $('resource-notice').replaceChildren(...notices.map(text => {const p = document.createElement('div'); p.textContent = text; return p;}));
  $('resource-notice').hidden = !notices.length;
  frame.classList.toggle('rich', message.rich);
  // Distinguish this navigation from pending load events of a previous view.
  expectedFrame = String(++frameSequence);
  frame.srcdoc = message.document.replace('<meta charset="utf-8">', `<meta charset="utf-8"><meta name="paper-knife-frame" content="${expectedFrame}">`);
  // Embedded images used in the message are not separate attachment cards unless explicitly attached.
  renderAttachments(email.attachments.filter(a => a.disposition === 'attachment' || !message.used.has(a)),email.omittedAttachments);
}

function showPlainFallback(task, reason = 'Formatted rendering stopped.') {
  if (activeRender !== task) return;
  clearMessageBody();
  applyMessage(task.email,messageDocument({text:task.email.text,textLimited:task.email.textLimited},undefined,task.fontCss),`${reason} Showing the available plain-text version.`);
}
$('stop-render').addEventListener('click', () => {
  if (activeRender && !$('stop-render').hidden) showPlainFallback(activeRender);
});

frame.addEventListener('load', () => {
  if (reader.hidden) return;
  const doc = frame.contentDocument;
  if (!doc?.body || !expectedFrame || doc.querySelector('meta[name="paper-knife-frame"]')?.content !== expectedFrame) return;
  observer?.disconnect();
  const links = currentLinks;
  // Capture normal, keyboard-generated and middle-button activation. The
  // iframe has no destination URL or popup permission even without handlers.
  const activate = event => {
    const anchor = (event.target.closest ? event.target : event.target.parentElement)?.closest('a');
    if (!anchor) return;
    event.preventDefault();
    if (!event.isTrusted || links !== currentLinks || doc !== frame.contentDocument || (event.type === 'auxclick' && event.button !== 1)) return;
    const href = links.get(anchor.getAttribute('data-eml-link-id'));
    if (href?.startsWith('#')) {
      let id = href.slice(1);
      try {id = decodeURIComponent(id);} catch { /* keep literal fragment */ }
      if (!id) doc.defaultView.scrollTo(0,0);
      else doc.getElementById(id)?.scrollIntoView({block:'start',behavior:'instant'});
    } else if (href) confirmLink(href);
  };
  doc.addEventListener('click', activate, true);
  doc.addEventListener('auxclick', activate, true);
  let lastHeight = 0, resizeCount = 0;
  const resize = () => {
    // Bound repeated layout feedback caused by viewport-relative author CSS.
    if (++resizeCount > 30) { observer?.disconnect(); return; }
    const bounds = doc.body.getBoundingClientRect();
    const margins = doc.defaultView.getComputedStyle(doc.body);
    const bottom = Math.max(bounds.bottom, bounds.top + doc.body.scrollHeight) + (parseFloat(margins.marginBottom) || 0);
    // Include authored body margins rather than resetting them for the reader.
    const height = Math.min(8000, Math.max(110, Math.ceil(bottom)));
    if (height !== lastHeight) { lastHeight = height; frame.style.height = `${height}px`; }
  };
  observer = new ResizeObserver(resize); observer.observe(doc.body); resize();
  const quote = doc.querySelector('details[data-paper-knife-quote]');
  quote?.addEventListener('toggle', () => {
    if (doc !== frame.contentDocument || reader.hidden) return;
    resizeCount = 0;
    observer?.observe(doc.body);
    resize();
  });
  // A document-level drop listener cannot receive events inside an iframe.
  // Attach the same handlers here so dropping onto an open message also works.
  bindDrop(doc);
  if (activeRender?.phase === 'loading') {
    const task = activeRender;
    clearTimeout(task.timer);
    if (performance.now() - task.started >= SLOW_RENDER_MS) {
      task.phase = 'complete';
      showSlowRender(task,true);
    } else clearRenderState();
  }
});

function confirmLink(href) {
  const url = new URL(href);
  const web = url.protocol === 'http:' || url.protocol === 'https:';
  pendingDestination = href;
  $('link-copy-status').textContent = '';
  $('link-host').textContent = web ? url.host : url.protocol === 'mailto:' ? 'Email application (mailto:)' : 'Phone application (tel:)';
  $('link-address').textContent = href;
  $('link-warning').textContent = web ? 'This link may lead to an unsafe site or contain tracking information. Check the actual destination before continuing.' : 'This link may open another application with a preconfigured recipient or action. Review the full address before continuing.';
  if (!linkDialog.open) linkDialog.showModal();
  $('link-cancel').focus();
}
function dismissLink() { clearLinkDetails(); if (linkDialog.open) linkDialog.close(); }
$('link-cancel').addEventListener('click', dismissLink);
$('link-copy').addEventListener('click', async event => {
  if (!event.isTrusted || !pendingDestination) return;
  const href = pendingDestination;
  try {
    await navigator.clipboard.writeText(href);
    if (linkDialog.open && pendingDestination === href) $('link-copy-status').textContent = 'Link copied.';
  } catch {
    if (!linkDialog.open || pendingDestination !== href) return;
    const range = document.createRange();
    range.selectNodeContents($('link-address'));
    const selection = window.getSelection();
    selection.removeAllRanges(); selection.addRange(range);
    $('link-copy-status').textContent = 'Address selected. Copy it using your browser.';
  }
});
linkDialog.addEventListener('close', () => {if (!linkDialog.open) clearLinkDetails();});
linkDialog.addEventListener('cancel', clearLinkDetails);
$('link-continue').addEventListener('click', event => {
  if (!event.isTrusted || !pendingDestination) return;
  const href = pendingDestination; dismissLink();
  window.open(href, '_blank', 'noopener,noreferrer');
});
function dismissAttachment() { clearAttachmentDetails(); if (attachmentDialog.open) attachmentDialog.close(); }
$('attachment-cancel').addEventListener('click', dismissAttachment);
attachmentDialog.addEventListener('cancel', clearAttachmentDetails);
attachmentDialog.addEventListener('close', () => { if (!attachmentDialog.open) clearAttachmentDetails(); });
$('attachment-continue').addEventListener('click', event => {
  if (!event.isTrusted || !pendingAttachment) return;
  const request = pendingAttachment; dismissAttachment();
  if (request.generation === generation && !reader.hidden) download(request.attachment, request.name);
});

async function openFile(file) {
  if (!offlineReady || !file) return;
  if (!/\.eml$/i.test(file.name)) { showStatus('Please select a .eml file.',true); return; }
  if (!file.size || file.size > LIMITS.fileBytes) { showStatus(file.size ? 'This file exceeds the 50 MiB limit.' : 'This file is empty.',true); return; }
  const token = ++generation;
  dismissAttachment();
  showStatus('Reading email…');
  $('cancel-parse').hidden = false;
  try {
    const email = await parser.parse(file);
    const fontCss = await fontReady;
    if (token !== generation) return;
    $('cancel-parse').hidden = true;
    showStatus();
    await render(email,file,fontCss);
  } catch (error) {
    if (token !== generation) return;
    if (error.name === 'AbortError') showStatus('Email reading cancelled.');
    else showStatus(error instanceof ResourceLimitError ? error.message : 'Could not read this email. Make sure it is a valid EML file.',true);
  } finally { if (token === generation) $('cancel-parse').hidden = true; }
}

for (const id of ['choose-file','open-file']) $(id).addEventListener('click', () => input.click());
input.addEventListener('change', () => { const file = input.files[0]; input.value = ''; openFile(file); });
$('close-file').addEventListener('click',closeMessage);
$('home-link').addEventListener('click', event => {event.preventDefault(); closeMessage();});
$('header-mode').addEventListener('change', () => setHeaderMode($('header-mode').checked));
$('cancel-parse').addEventListener('click', () => {
  generation++; parser.cancel(); $('cancel-parse').hidden = true; showStatus('Email reading cancelled.');
});
let dragDepth = 0;
const isFileDrag = e => Array.from(e.dataTransfer?.types || []).includes('Files');
function bindDrop(target) {
  target.addEventListener('dragenter',e => { if (!isFileDrag(e)) return; e.preventDefault(); dragDepth++; $('drag-overlay').hidden = false; });
  target.addEventListener('dragover',e => { if (!isFileDrag(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  target.addEventListener('dragleave',e => { if (!isFileDrag(e)) return; if (--dragDepth <= 0) { dragDepth = 0; $('drag-overlay').hidden = true; } });
  target.addEventListener('drop',e => { if (!isFileDrag(e)) return; e.preventDefault(); dragDepth = 0; $('drag-overlay').hidden = true;
    if (e.dataTransfer.files.length !== 1) { showStatus('Please drop one EML file at a time.',true); return; } openFile(e.dataTransfer.files[0]);
  });
}
bindDrop(document);

// Do not accept sensitive data until the startup resources have loaded and
// the additional CSP has been applied. This policy cannot be undone by
// removing its meta element; a page reload starts a new document.
async function initializeOffline() {
  await fontReady;
  lockNetwork();
  offlineReady = true;
  for (const id of ['file-input','choose-file','open-file']) $(id).disabled = false;
}
const startOffline = () => initializeOffline().catch(() => showStatus('Could not initialize offline reading. Reload Paper Knife to try again.', true));
if (document.readyState === 'complete') startOffline();
else window.addEventListener('load',startOffline,{once:true});
