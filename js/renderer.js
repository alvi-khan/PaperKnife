// Parse in the inert template document: email-supplied resources never enter the live page.
// The iframe's independent CSP is a second layer of protection against remote loads.
import {htmlOpeningAttributes, rewriteCssUrls, createCssBudget, createCssComplexityBudget} from './scanners.js';
import {LIMITS, ResourceLimitError, htmlWithinSourceLimits, assertDomBudget} from './limits.js';
import {createImagePolicy} from './images.js';
const safeTags = new Set(('html head body a abbr address article aside b bdi bdo blockquote br button caption center cite code col colgroup dd del details div dl dt em fieldset font footer h1 h2 h3 h4 h5 h6 header hr i img input ins kbd label legend li main mark ol option optgroup p pre q s samp section select small span strike strong style sub summary sup table tbody td textarea tfoot th thead time tr tt u ul var wbr').split(' '));
const removeTags = new Set(('script iframe frame frameset object embed applet link meta base video audio source track canvas svg math template').split(' '));
const disabledControls = new Set(['input','button','select','textarea']);
const safeAttrs = new Set(('style class id title lang dir align valign bgcolor color face size width height border cellpadding cellspacing colspan rowspan scope start type reversed value nowrap alt role aria-label aria-labelledby aria-describedby text link vlink alink leftmargin topmargin marginwidth marginheight hspace vspace frame rules span compact hidden open checked selected multiple disabled for label placeholder datetime cite headers').split(' '));

export function safeLink(value) {
  try {
    if (value.length > LIMITS.linkChars || /[\p{Cc}\p{Cf}]/u.test(value)) return null;
    if (value.trim().startsWith('#')) return value.trim();
    const url = new URL(value.trim());
    if (url.username || url.password) return null;
    return ['https:', 'http:', 'mailto:', 'tel:'].includes(url.protocol) ? url.href : null;
  } catch { return null; }
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, ch => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[ch]));
}

export function cleanCss(css, images = createImagePolicy()) {
  // Convert only validated embedded/data images to blob URLs. The iframe CSP also
  // blocks unrecognized or escaped data URLs, external URLs and @import.
  return rewriteCssUrls(css, rawValue => {
    const url = images.resolve(rawValue);
    if (url) return `url("${url}")`;
    return 'url("")';
  });
}

// Never expose a navigable external URL inside sender-controlled markup.
function registerLink(links, href) {
  if (!href || links.size >= LIMITS.textLinks) return null;
  const id = String(links.size + 1);
  links.set(id, href);
  return id;
}

function costlyProperty(name) {
  name = name.replace(/^-(webkit|moz|ms|o)-/, '');
  return /^(animation|transition|backdrop-filter|will-change|view-transition-name|scroll-behavior|clip|clip-path|mask|box-reflect|translate|rotate|scale|perspective|zoom)(?:-|$)/.test(name);
}

// Inline !important declarations beat normal author-layer rules, so remove the
// expensive properties from the parsed inline declaration list as well.
function stripInlineEffects(el) {
  let removed = false;
  for (const name of Array.from(el.style || [])) if (costlyProperty(name)) { el.style.removeProperty(name); removed = true; }
  if (el.style?.getPropertyValue('background-repeat') && el.style.getPropertyValue('background-repeat') !== 'no-repeat') {
    el.style.setProperty('background-repeat','no-repeat','important'); removed = true;
  }
  return removed;
}

function parseInertDocument(html) {
  if (!htmlWithinSourceLimits(html)) throw new ResourceLimitError('The HTML source exceeded the rendering limit.');
  const template = document.createElement('template');
  const inert = template.content.ownerDocument;
  const root = inert.createElement('html');
  // Parsing a fragment in an HTML-element context retains HEAD and BODY, unlike
  // template.innerHTML, which drops the document wrappers and their attributes.
  root.innerHTML = html;
  const head = root.querySelector(':scope > head') || inert.createElement('head');
  const body = root.querySelector(':scope > body') || inert.createElement('body');
  if (!root.contains(head)) root.prepend(head);
  if (!root.contains(body)) root.append(body);
  // Root attributes are not returned by the fragment parser. Read only an HTML
  // opening tag in the document prologue, using the inert HTML parser to decode it.
  const opening = htmlOpeningAttributes(html);
  if (opening !== null) {
    template.innerHTML = `<div${opening}></div>`;
    const wrapper = template.content.firstElementChild;
    if (wrapper) {
      assertDomBudget(wrapper);
      for (const attr of wrapper.attributes) if (safeAttrs.has(attr.name)) root.setAttribute(attr.name, attr.value);
    }
  }
  assertDomBudget(root);
  return {root, head, body};
}

function* sanitizeHtmlSteps(html, images, links = new Map()) {
  const {root, head, body} = parseInertDocument(html);
  yield;
  const cssBudget = createCssBudget();
  const complexity = createCssComplexityBudget();
  let blocked = false, effectsLimited = false;
  let processed = 0;
  for (let el of [root, ...root.querySelectorAll('*')]) {
    if (++processed % 32 === 0) yield;
    if (el !== root && !root.contains(el)) continue;
    let tag = el.localName.toLowerCase();
    if (removeTags.has(tag) || el.namespaceURI !== 'http://www.w3.org/1999/xhtml') { el.remove(); continue; }
    if (tag === 'form' || tag === 'noscript') {
      // Retain safely parsed content, but never serialize an actual form or
      // raw-text noscript element back into the live document.
      const replacement = root.ownerDocument.createElement('div');
      for (const attr of el.attributes) if (safeAttrs.has(attr.name)) replacement.setAttribute(attr.name,attr.value);
      while (el.firstChild) replacement.append(el.firstChild);
      el.replaceWith(replacement); el = replacement; tag = 'div';
    }
    if (!safeTags.has(tag)) { el.replaceWith(...el.childNodes); continue; }
    const candidates = tag === 'img' ? el.getAttribute('srcset') : null;
    for (const a of [...el.attributes]) {
      const name = a.name.toLowerCase();
      if (['width','height','cellpadding','cellspacing','border','hspace','vspace','leftmargin','topmargin','marginwidth','marginheight','colspan','rowspan','span'].includes(name)) {
        const value = a.value.trim();
        const n = Number.parseFloat(value);
        const max = ['colspan','rowspan','span'].includes(name) ? 100 : /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)%/.test(value) ? 100 : 16384;
        if (Math.abs(n) > max || (name === 'rowspan' && n === 0)) { el.removeAttribute(a.name); effectsLimited = true; continue; }
      }
      if (tag === 'font' && name === 'size' && !/^[1-7]$/.test(a.value.trim())) { el.removeAttribute(a.name); effectsLimited = true; continue; }
      if (safeAttrs.has(name)) continue;
      if (tag === 'a' && name === 'name') { if (!el.id) el.id = a.value; }
      if (tag === 'a' && name === 'href') continue;
      if (tag === 'img' && name === 'src') continue;
      if (name === 'background' && ['body','table','tr','td','th'].includes(tag)) {
        const url = images.resolve(a.value);
        if (url) { el.setAttribute('background', url); continue; }
        blocked = true;
      }
      if (name === 'srcset' && (!candidates || candidates.length > 16384 || candidates.split(',').some(v=>!images.hasEmbeddedReference(v.trim().split(/\s+/,1)[0])))) blocked = true;
      el.removeAttribute(a.name);
    }
    if (el.hasAttribute('style')) {
      const css = el.getAttribute('style');
      const filtered = cssBudget.accept(css) ? complexity.filter(css,true) : null;
      if (filtered !== null) {
        el.setAttribute('style', cleanCss(filtered, images));
        if (stripInlineEffects(el)) effectsLimited = true;
      }
      else el.removeAttribute('style');
    }
    if (tag === 'style') {
      const css = el.textContent;
      const filtered = cssBudget.accept(css) ? complexity.filter(css) : null;
      if (filtered !== null) {
        // The security layer disables effects even if an escaped property name
        // evades this optional notice heuristic.
        if (/(?:animation|transition|backdrop-filter|will-change|view-transition|scroll-behavior|clip|mask|translate|rotate|scale|perspective|zoom)\s*[:-]/i.test(filtered)) effectsLimited = true;
        el.textContent = cleanCss(filtered, images);
      }
      else el.remove();
    }
    if (tag === 'a') {
      const id = registerLink(links, safeLink(el.getAttribute('href') || ''));
      if (id) { el.setAttribute('href', '#'); el.setAttribute('data-eml-link-id', id); }
      else el.removeAttribute('href');
    }
    if (tag === 'img') {
      const src = el.getAttribute('src') || '';
      let url = images.resolve(src);
      if (!url && src) blocked = true;
      // Never pass sender srcset to the browser. Select a validated simple
      // MIME-contained candidate locally only when the original src was unavailable.
      if (!url && candidates && candidates.length <= 16384) {
        for (const candidate of candidates.split(',').slice(0,16)) {
          const match = candidate.trim().match(/^([^\s,]+)(?:\s+\d+(?:\.\d+)?[wx])?$/i);
          if (match && images.hasEmbeddedReference(match[1]) && (url = images.resolve(match[1]))) break;
        }
      }
      if (url) el.setAttribute('src', url);
      else {
        if (src) blocked = true;
        // No broken image request; keep descriptive alternate text available.
        const alt = el.getAttribute('alt');
        if (alt) { const replacement = root.ownerDocument.createElement('span'); replacement.textContent = alt; el.replaceWith(replacement); }
        else el.remove();
      }
    }
    if (disabledControls.has(tag)) el.setAttribute('disabled','');
  }
  // Keep the email's head styles and its body/root attributes. Only style nodes
  // belong in the sanitized head; any other surviving head content is discarded.
  for (const child of [...head.children]) if (child.localName !== 'style') child.remove();
  return { root, head, body, html: body.innerHTML, used: images.used, blocked, cssLimited: cssBudget.limited || complexity.limited, effectsLimited, imageLimited: images.limited };
}

function finishSteps(steps) {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

function linkify(text, links) {
  let html = '', start = 0, count = 0;
  for (const match of text.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
    if (++count > LIMITS.textLinks) break;
    const raw = match[0];
    html += escapeHtml(text.slice(start, match.index));
    start = match.index + raw.length;
    // Reject oversized candidates before trimming. Preserve their full visible
    // text without running URL parsing or punctuation scanning on them.
    if (raw.length > LIMITS.linkChars) {
      html += escapeHtml(raw);
      continue;
    }
    // A backward scan is linear, even when a punctuation run is followed by
    // a non-punctuation character (quadratic with the previous anchored regex).
    let end = raw.length;
    while (end > 0 && '.,;!?'.includes(raw[end - 1])) end--;
    const url = raw.slice(0, end);
    const id = registerLink(links, safeLink(url));
    html += id ? `<a href="#" data-eml-link-id="${id}">${escapeHtml(url)}</a>${escapeHtml(raw.slice(end))}` : escapeHtml(raw);
  }
  return html + escapeHtml(text.slice(start));
}

// Collapse only recognizable trailing reply history, never an entire message.
// A normal blockquote (e.g. a quotation in an article) is not a reply marker.
const quoteAttribute = 'data-paper-knife-quote';
const quoteLabel = 'Previous messages';
const quoteStyle = `details[${quoteAttribute}]{margin:12px 0;} details[${quoteAttribute}]>summary{cursor:pointer;width:fit-content;padding:2px 10px;border:1px solid currentColor;border-radius:12px;font:12px/1.6 Jost,system-ui,sans-serif;}`;
const replyContainerSelector = 'div.gmail_quote,div.yahoo_quoted,blockquote[type="cite" i],blockquote.gmail_quote';

function meaningful(node) {
  return node.nodeType === 3 ? Boolean(node.textContent.trim()) : node.nodeType === 1 &&
    !['br','wbr','hr','style'].includes(node.localName) &&
    (Boolean(node.textContent.trim()) || node.matches('img,table,input') || Boolean(node.querySelector('img,table,input')));
}

function collapseHtmlQuote(body) {
  // Only descend through trailing flow containers: quoted material followed by
  // an interleaved reply should remain visible. Avoid moving table internals.
  let parent = body, hasReply = false;
  while (parent) {
    const children = Array.from(parent.childNodes);
    const last = children.findLastIndex(meaningful);
    let before = hasReply, previous = -1;
    for (let i = 0; i <= last; i++) {
      const node = children[i];
      if (node.nodeType === 1 && before) {
        const replyContainer = node.matches(replyContainerSelector);
        const outlookBoundary = node.matches('div#divRplyFwdMsg') && i < last;
        if ((replyContainer && i === last && meaningful(node)) || outlookBoundary) {
          // Apple Mail may put the attribution in a separate element before
          // its cite block. Include it, but not if it is the entire message.
          const prior = children[previous];
          const attribution = replyContainer && prior?.nodeType === 1 &&
            (prior.matches('.gmail_attr') || (prior.textContent.length <= 1000 && /^On .+ wrote:$/is.test(prior.textContent.trim())));
          const start = attribution ? previous : i;
          if (attribution && !hasReply && !children.slice(0,start).some(meaningful)) return false;
          const details = body.ownerDocument.createElement('details');
          details.setAttribute(quoteAttribute,'');
          const summary = body.ownerDocument.createElement('summary');
          summary.textContent = quoteLabel;
          details.append(summary);
          parent.insertBefore(details,children[start]);
          for (const sibling of children.slice(start)) details.append(sibling);
          return true;
        }
      }
      if (i < last && meaningful(node)) { before = true; previous = i; }
    }
    hasReply = before;
    const tail = children[last];
    parent = tail?.nodeType === 1 && tail.matches('div,section,article,main') && !tail.matches(replyContainerSelector) ? tail : null;
  }
  return false;
}

function plainQuoteBoundary(text) {
  if (!text.includes('>') && !/original message/i.test(text)) return -1;
  const lines = Array.from(text.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/g), match => ({start:match.index, text:match[0].trim()}));
  const quoted = line => /^>/.test(line);
  let i = lines.length - 1, count = 0;
  while (i >= 0 && (!lines[i].text || quoted(lines[i].text))) {
    if (quoted(lines[i].text)) count++;
    i--;
  }
  if (count) {
    const attribution = i >= 0 && lines[i].text.length <= 1000 && /^On .+ wrote:$/i.test(lines[i].text);
    const start = attribution ? i : i + 1;
    if ((count >= 2 || attribution) && lines.slice(0,start).some(line => line.text && !quoted(line.text))) return lines[start].start;
  }
  // Outlook's plain-text original-message divider is explicit, unlike a
  // generic line of dashes. Keep forwarded-message-only bodies expanded.
  let before = false;
  const last = lines.findLastIndex(line => line.text);
  for (let j = 0; j < last; j++) {
    const line = lines[j];
    if (before && /^-{3,}\s*Original Message\s*-{3,}$/i.test(line.text)) return line.start;
    if (line.text) before = true;
  }
  return -1;
}

// Shared defaults for text and HTML. Keep normal author styles outside this
// cascade layer, so sender-defined formatting always takes priority.
const emailFallbackStyle = `@layer paper-knife-defaults {
  :where(html){color-scheme:light dark;overflow-wrap:anywhere;background:#fff;color:#474459;font:14px/1.7 Jost,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;}
  :where(body:not([leftmargin]):not([topmargin]):not([marginwidth]):not([marginheight])){margin:0;}
  :where(body){padding:8px 0;}
  :where(h1){font-size:2rem;}
  :where(h2){font-size:1.5rem;}
  :where(h3){font-size:1.17rem;}
  :where(h4){font-size:1rem;}
  :where(h5){font-size:.83rem;}
  :where(h6){font-size:.67rem;}
  :where(body:not([link]):not([vlink]):not([alink]) a){color:#6650a4;}
  @media(prefers-color-scheme:dark){
    :where(html){background:#1d1e2a;color:#c2c6d7;}
    :where(body:not([link]):not([vlink]):not([alink]) a){color:#b3a4de;}
  }
}`;

// Anonymous first layer: important declarations outrank subsequent author
// sheets even if they use !important. Inline exceptions are stripped above.
const guardProperties = 'animation:none!important;transition:none!important;backdrop-filter:none!important;-webkit-backdrop-filter:none!important;will-change:auto!important;view-transition-name:none!important;scroll-behavior:auto!important;clip:auto!important;clip-path:none!important;-webkit-clip-path:none!important;mask:none!important;-webkit-mask:none!important;-webkit-box-reflect:none!important;translate:none!important;rotate:none!important;scale:none!important;perspective:none!important;zoom:1!important;';
const resourceGuard = `@layer { *{${guardProperties}background-repeat:no-repeat!important;} *::before,*::after{${guardProperties}background-repeat:no-repeat!important;} *::marker{${guardProperties}} *::backdrop{${guardProperties}} *::first-letter,*::first-line{${guardProperties}} }`;

function* messageDocumentSteps({html, text, textLimited = false}, images = createImagePolicy(), fontCss = '') {
  let rich = Boolean(html?.trim()), clean;
  const notices = [];
  const links = new Map();
  if (rich) {
    try { clean = yield* sanitizeHtmlSteps(html, images, links); }
    catch (error) {
      if (!(error instanceof ResourceLimitError)) throw error;
      rich = false;
      links.clear();
      notices.push(`${error.message} Showing the available plain-text body instead.`);
    }
  }
  if (!rich) {
    if ((text || '').length > LIMITS.textChars) { text = text.slice(0,LIMITS.textChars); textLimited = true; }
    const bodyText = text || '(No plain-text message body available)';
    const boundary = plainQuoteBoundary(bodyText);
    const quoted = boundary >= 0;
    const content = quoted ? `${linkify(bodyText.slice(0,boundary),links)}<details ${quoteAttribute}><summary>${quoteLabel}</summary>${linkify(bodyText.slice(boundary),links)}</details>` : linkify(bodyText,links);
    const endNotice = textLimited ? '<p class="plain-limit-notice">End of displayed text. Remaining content was omitted due to the display limit.</p>' : '';
    clean = {html: `<div class="plain">${content}</div>${endNotice}`, quoted, textLimited, used: new Set(), blocked: false, cssLimited: false, effectsLimited: false, imageLimited: false};
  }
  // No scripts, forms, network connections, external styles, remote fonts, media or frames.
  // All links require an explicit click and open outside the viewer.
  const csp = "default-src 'none'; img-src blob:; style-src 'unsafe-inline'; font-src blob:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; media-src 'none'";
  const metadata = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="referrer" content="no-referrer"><meta http-equiv="x-dns-prefetch-control" content="off">`;
  if (rich) {
    const quoted = collapseHtmlQuote(clean.body);
    if (quoted) clean.html = clean.body.innerHTML;
    // Insert the security policy and low-priority fallbacks before author CSS.
    const prefix = clean.root.ownerDocument.createElement('template');
    prefix.innerHTML = `${metadata}<style>${resourceGuard}\n${fontCss}\n${emailFallbackStyle}${quoted ? quoteStyle : ''}</style>`;
    clean.head.prepend(prefix.content);
    return {html: clean.html, used: clean.used, blocked: clean.blocked, cssLimited: clean.cssLimited, effectsLimited: clean.effectsLimited, imageLimited: clean.imageLimited, rich, notices, links, document: `<!doctype html>${clean.root.outerHTML}`};
  }
  // Plain text uses the same fallback typography and colors, with whitespace
  // preservation so consecutive spaces and original line breaks are retained.
  const style = `${fontCss}\n${emailFallbackStyle} .plain{white-space:pre-wrap;}${textLimited ? ' .plain-limit-notice{border-top:1px solid currentColor;font-size:12px;margin:18px 0 0;padding-top:8px;}' : ''}${clean.quoted ? quoteStyle : ''}`;
  return {...clean, rich, notices, links, document: `<!doctype html><html><head>${metadata}<style>${style}</style></head><body>${clean.html}</body></html>`};
}

export function messageDocument(email, images = createImagePolicy(), fontCss = '') {
  return finishSteps(messageDocumentSteps(email, images, fontCss));
}

// Yield to the viewer between bounded sanitizer batches. Never attach a
// partially sanitized document to the live iframe.
export async function messageDocumentAsync(email, images = createImagePolicy(), fontCss = '', {signal, sliceMs = 8} = {}) {
  const steps = messageDocumentSteps(email, images, fontCss);
  const pause = () => new Promise(resolve => setTimeout(resolve, 0));
  try {
    await pause();
    let started = performance.now();
    for (;;) {
      signal?.throwIfAborted();
      const step = steps.next();
      if (step.done) return step.value;
      if (performance.now() - started >= sliceMs) {
        await pause();
        started = performance.now();
      }
    }
  } finally { steps.return(); }
}
