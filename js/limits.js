export const LIMITS = Object.freeze({
  fileBytes: 50 * 1024 * 1024,
  parseMs: 15000,
  mimeParts: 1000,
  mimeDepth: 64,
  headerBytes: 512 * 1024,
  attachments: 200,
  attachmentBytes: 50 * 1024 * 1024,
  totalAttachmentBytes: 50 * 1024 * 1024,
  htmlChars: 2 * 1024 * 1024,
  htmlMarkup: 40000,
  htmlNodes: 20000,
  htmlDepth: 80,
  htmlAttributes: 100000,
  htmlTagAttributes: 512,
  htmlTableCells: 5000,
  htmlTableDepth: 12,
  textChars: 512 * 1024,
  inlineImageBytes: 8 * 1024 * 1024,
  totalInlineImageBytes: 24 * 1024 * 1024,
  imageDimension: 4096,
  imagePixels: 12 * 1024 * 1024,
  totalImagePixels: 32 * 1024 * 1024,
  imageReferences: 100,
  imageOccurrences: 1000,
  textLinks: 1000,
  linkChars: 4096,
});

export class ResourceLimitError extends Error {
  constructor(message) { super(message); this.name = 'ResourceLimitError'; }
}

const htmlSpace = ch => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
const asciiLetter = ch => ch !== undefined && ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z'));

// Tokenize attribute names and values separately. A quote starts a quoted
// value ONLY immediately after '=' and optional HTML whitespace. Quotes in
// attribute names or unquoted values are ordinary (malformed) characters.
export function scanHtmlAttributes(source, start, max = Infinity) {
  let i = start, count = 0;
  while (i < source.length) {
    while (htmlSpace(source[i]) || source[i] === '/') {
      if (source[i] === '/' && source[i+1] === '>') return {end:i+1, count, selfClosing:true};
      i++;
    }
    if (source[i] === '>') return {end:i, count};
    if (i >= source.length) break;
    if (++count > max) return {end:-1, count};
    // A leading '=' is itself part of a malformed attribute name.
    if (source[i] === '=') i++;
    while (i < source.length && !htmlSpace(source[i]) && !['=', '/', '>'].includes(source[i])) i++;
    while (htmlSpace(source[i])) i++;
    if (source[i] !== '=') continue;
    i++;
    while (htmlSpace(source[i])) i++;
    const quote = source[i];
    if (quote === '"' || quote === "'") {
      i++;
      while (i < source.length && source[i] !== quote) i++;
      if (source[i] === quote) i++;
    } else {
      while (i < source.length && !htmlSpace(source[i]) && source[i] !== '>') i++;
    }
  }
  return {end:-1, count};
}

// A conservative, forward-only preflight, not a replacement for the native
// parser. Count every '<' (even in comments/text) and every attribute token,
// including duplicate attributes that the native parser might later discard.
export function htmlWithinSourceLimits(html, limits = LIMITS) {
  if (html.length > limits.htmlChars) return false;
  let markup = 0, attributes = 0;
  for (let i = 0; i < html.length; i++) if (html[i] === '<' && ++markup > limits.htmlMarkup) return false;
  const rawText = new Set(['style','script','title','textarea','xmp','iframe','noembed','noframes']);
  let cursor = 0, foreignDepth = 0;
  while ((cursor = html.indexOf('<', cursor)) !== -1) {
    if (html.startsWith('<!--', cursor)) {
      cursor += 4;
      if (html[cursor] === '>') { cursor++; continue; }
      if (html.startsWith('->',cursor)) { cursor += 2; continue; }
      while (cursor < html.length && !html.startsWith('-->',cursor) && !html.startsWith('--!>',cursor)) cursor++;
      if (cursor === html.length) break;
      cursor += html.startsWith('--!>',cursor) ? 4 : 3;
      continue;
    }
    let i = cursor + 1;
    if (html[i] === '!' || html[i] === '?') {
      if (foreignDepth && html.startsWith('<![CDATA[',cursor)) return false;
      const end = html.indexOf('>', i);
      if (end === -1) break;
      cursor = end + 1; continue;
    }
    const closing = html[i] === '/';
    if (closing) i++;
    if (!asciiLetter(html[i])) { cursor++; continue; }
    const nameStart = i;
    while (i < html.length && !htmlSpace(html[i]) && html[i] !== '/' && html[i] !== '>') i++;
    const name = html.slice(nameStart,i).toLowerCase();
    const foreign = name === 'svg' || name === 'math';
    // Foreign-content integration points change raw-text tokenization. Do not
    // guess whether a later raw-text element is in HTML or foreign content.
    if (!closing && (foreignDepth && rawText.has(name) || name === 'plaintext')) return false;
    const tag = scanHtmlAttributes(html, i, Math.min(limits.htmlTagAttributes, limits.htmlAttributes - attributes));
    attributes += tag.count;
    if (tag.count > limits.htmlTagAttributes || attributes > limits.htmlAttributes) return false;
    if (tag.end < 0) break;
    if (foreign) {
      if (closing) foreignDepth = Math.max(0, foreignDepth-1);
      else if (!tag.selfClosing) foreignDepth++;
    }
    cursor = tag.end + 1;
    if (!closing && rawText.has(name)) {
      // Raw-text markup is not tokenized as attributes by the browser. Search
      // for an appropriate closing tag rather than consuming fake quoted tags.
      const endName = '</' + name;
      for (;;) {
        const next = html.indexOf('<',cursor);
        if (next < 0) return false;
        if (name === 'script' && html.startsWith('<!--',next)) return false; // ambiguous script escape states
        const after = html[next + endName.length];
        if (html.slice(next,next+endName.length).toLowerCase() === endName && (htmlSpace(after) || after === '>' || after === '/')) { cursor = next; break; }
        cursor = next + 1;
      }
    }
  }
  return true;
}

// Iterative, bounded traversal of the actual parsed DOM (no recursive walk or
// huge intermediate NodeList). Also count text/comment nodes and attributes.
export function assertDomBudget(root, limits = LIMITS) {
  let node = root, depth = 1, count = 0, attributes = 0, tableCells = 0, tableDepth = 0;
  while (node) {
    if (++count > limits.htmlNodes || depth > limits.htmlDepth) throw new ResourceLimitError('HTML document is too complex.');
    const elementAttributes = node.attributes?.length || 0;
    if (elementAttributes > limits.htmlTagAttributes) throw new ResourceLimitError('An HTML element has too many attributes.');
    attributes += elementAttributes;
    if (attributes > limits.htmlAttributes) throw new ResourceLimitError('HTML has too many attributes.');
    if (node.localName === 'table' && ++tableDepth > limits.htmlTableDepth) throw new ResourceLimitError('HTML tables are too deeply nested.');
    if ((node.localName === 'td' || node.localName === 'th') && ++tableCells > limits.htmlTableCells) throw new ResourceLimitError('HTML has too many table cells.');
    if (node.firstChild) { node = node.firstChild; depth++; continue; }
    if (node.localName === 'table') tableDepth--;
    while (node !== root && !node.nextSibling) { node = node.parentNode; depth--; if (node.localName === 'table') tableDepth--; }
    if (node === root) break;
    node = node.nextSibling;
  }
}
