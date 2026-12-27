// The inputs to these scanners are untrusted email source. Each cursor only
// moves forward; neither scanner uses a backtracking regular expression.
import {scanHtmlAttributes} from './limits.js';

const whitespace = ch => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
const startsWithIgnoreCase = (source, offset, literal) => source.slice(offset, offset + literal.length).toLowerCase() === literal;

function skipWhitespace(source, cursor) {
  while (cursor < source.length && whitespace(source[cursor])) cursor++;
  return cursor;
}

// Find the end of an HTML tag while respecting quoted attributes. Attribute
// syntax and entity decoding are left to the inert browser HTML parser.
function tagEnd(source, cursor) {
  let quote = '';
  for (; cursor < source.length; cursor++) {
    const ch = source[cursor];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '>') return cursor;
  }
  return -1;
}

export function htmlOpeningAttributes(source) {
  let cursor = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (cursor < source.length) {
    cursor = skipWhitespace(source, cursor);
    if (source.startsWith('<!--', cursor)) {
      cursor += 4;
      // HTML also accepts abrupt empty comment endings and --!>.
      if (source[cursor] === '>') { cursor++; continue; }
      if (source.startsWith('->', cursor)) { cursor += 2; continue; }
      let closed = false;
      while (cursor < source.length) {
        if (source.startsWith('-->', cursor)) { cursor += 3; closed = true; break; }
        if (source.startsWith('--!>', cursor)) { cursor += 4; closed = true; break; }
        cursor++;
      }
      if (!closed) return null;
      continue;
    }
    if (startsWithIgnoreCase(source, cursor, '<!doctype') && (whitespace(source[cursor + 9]) || source[cursor + 9] === '>')) {
      const end = tagEnd(source, cursor + 9);
      if (end === -1) return null;
      cursor = end + 1;
      continue;
    }
    if (!startsWithIgnoreCase(source, cursor, '<html')) return null;
    const start = cursor + 5;
    if (!whitespace(source[start]) && source[start] !== '/' && source[start] !== '>') return null;
    const {end} = scanHtmlAttributes(source, start);
    return end === -1 ? null : source.slice(start, end);
  }
  return null;
}

const nameChar = ch => ch !== undefined && ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '-' || ch === '_' || ch.charCodeAt(0) >= 128);
const newline = ch => ch === '\n' || ch === '\r' || ch === '\f';
const hex = ch => ch !== undefined && ((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F'));

function skipEscape(source, cursor) {
  cursor++; // Consume the backslash.
  if (hex(source[cursor])) {
    let count = 0;
    while (count < 6 && hex(source[cursor])) { cursor++; count++; }
    if (whitespace(source[cursor])) cursor += source[cursor] === '\r' && source[cursor + 1] === '\n' ? 2 : 1;
  } else if (cursor < source.length) {
    cursor += source[cursor] === '\r' && source[cursor + 1] === '\n' ? 2 : 1;
  }
  return cursor;
}

function quotedString(source, start) {
  const quote = source[start];
  let cursor = start + 1, escaped = false;
  while (cursor < source.length) {
    const ch = source[cursor];
    if (ch === quote) return {end: cursor + 1, closed: true, escaped};
    if (newline(ch)) break; // CSS bad-string token; resume after the newline.
    if (ch === '\\') { escaped = true; cursor = skipEscape(source, cursor); }
    else cursor++;
  }
  return {end: cursor, closed: false, escaped};
}

// Return an ordinary, unescaped URL's value only for a complete URL token.
// Invalid or escaped tokens are preserved; the iframe CSP is responsible for
// blocking remote resource loads, not CID substitution.
function urlToken(source, start) {
  let cursor = skipWhitespace(source, start);
  const first = source[cursor];
  if (first === '"' || first === "'") {
    const string = quotedString(source, cursor);
    if (!string.closed) return {end: string.end};
    const close = skipWhitespace(source, string.end);
    if (source[close] !== ')') return {end: close};
    return {end: close + 1, valueStart: string.escaped ? undefined : cursor + 1, valueEnd: string.end - 1};
  }

  const valueStart = cursor;
  let escaped = false;
  while (cursor < source.length) {
    const ch = source[cursor];
    if (ch === ')') return {end: cursor + 1, valueStart: escaped ? undefined : valueStart, valueEnd: cursor};
    if (whitespace(ch)) {
      const close = skipWhitespace(source, cursor);
      if (source[close] === ')') return {end: close + 1, valueStart: escaped ? undefined : valueStart, valueEnd: cursor};
      return {end: close};
    }
    if (ch === '(' || ch === '"' || ch === "'" || ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127) return {end: cursor};
    if (ch === '\\') { escaped = true; cursor = skipEscape(source, cursor); }
    else cursor++;
  }
  return {end: cursor};
}

export function rewriteCssUrls(css, replaceUrl) {
  const parts = [];
  let cursor = 0, copied = 0;
  while (cursor < css.length) {
    const ch = css[cursor];
    if (css.startsWith('/*', cursor)) {
      const end = css.indexOf('*/', cursor + 2);
      if (end === -1) break;
      cursor = end + 2;
    } else if (ch === '"' || ch === "'") {
      cursor = quotedString(css, cursor).end;
    } else if (nameChar(ch) || ch === '\\') {
      const start = cursor;
      let escaped = false;
      while (cursor < css.length) {
        if (nameChar(css[cursor])) cursor++;
        else if (css[cursor] === '\\') { escaped = true; cursor = skipEscape(css, cursor); }
        else break;
      }
      if (!escaped && cursor - start === 3 && startsWithIgnoreCase(css, start, 'url') && css[cursor] === '(') {
        const token = urlToken(css, cursor + 1);
        if (token.valueStart !== undefined) {
          const replacement = replaceUrl(css.slice(token.valueStart, token.valueEnd));
          if (replacement !== undefined) {
            parts.push(css.slice(copied, start), replacement);
            copied = token.end;
          }
        }
        cursor = token.end;
      }
    } else cursor++;
  }
  if (!parts.length) return css;
  parts.push(css.slice(copied));
  return parts.join('');
}

// Count original UTF-16 code units, not the size after CID URL expansion.
export const MAX_EMAIL_CSS = 512 * 1024;
export const MAX_CSS_BLOCK = 256 * 1024;

export function createCssBudget(total = MAX_EMAIL_CSS, blockLimit = MAX_CSS_BLOCK) {
  let remaining = total, limited = false;
  return {
    accept(css) {
      if (css.length > blockLimit || css.length > remaining) { limited = true; return false; }
      remaining -= css.length;
      return true;
    },
    get limited() { return limited; }
  };
}

// Limit structural work in addition to source bytes. This deliberately handles
// only a conservative subset of nested CSS; balanced unsupported rules can
// be omitted individually, while malformed or over-budget blocks are rejected.
export const CSS_COMPLEXITY = Object.freeze({rules:256, selectors:384, selectorChars:512, selectorTerms:24, selectorTotalTerms:2048, declarations:4096, depth:4, functionDepth:8, valueChars:4096, valueTerms:96});

function cssEscapeValue(source, start, end) {
  const value = source.slice(start+1,end).trimEnd();
  if (hex(value[0])) {
    const number = Number.parseInt(value,16);
    return number > 0 && number <= 0x10ffff ? String.fromCodePoint(number) : '\ufffd';
  }
  return value;
}

function literalColor(value) {
  if (value.length > 96) return false;
  if (/^(?:#[0-9a-f]{3,8}|[a-z]{1,24})$/.test(value)) return true;
  return /^(?:rgb|rgba|hsl|hsla)\([\d\s.,%/+\-]+\)$/.test(value) &&
    [...value.matchAll(/[+-]?(?:\d+(?:\.\d*)?|\.\d+)/g)].every(match=>Math.abs(Number(match[0])) <= 360);
}

function inspectCss(css, inline, limits, partial = false) {
  const result = {rules:0, selectors:0, selectorTerms:0, declarations:0};
  const rejected = [], replacements = [];
  const stack = [inline ? 'rule' : 'group'];
  let segment = '', parens = 0, brackets = 0, terms = 0, segmentStart = 0, skipStart = -1;
  const reset = next => {segment = ''; terms = 0; segmentStart = next;};
  const checkDeclaration = (end) => {
    const value = segment.trim();
    if (!value) return true;
    const colon = value.indexOf(':');
    if (colon < 0) return true; // malformed declarations are ignored by CSS
    const name = value.slice(0,colon).trim().toLowerCase();
    const property = name.replace(/^-(?:webkit|moz|ms|o)-/,'');
    const body = value.slice(colon+1).toLowerCase();
    const plain = body.replace(/\s*!important\s*$/,'').trim();
    const colorProperty = /^(?:color|background-color|border(?:-[a-z]+)*-color|outline-color|text-decoration-color|caret-color)$/;
    // Color-only variables with literal values cannot recursively expand.
    if (name.startsWith('--')) return literalColor(plain);
    if (/\bvar\s*\(/.test(body)) {
      const variable = plain.match(/^var\(\s*--[\w-]+\s*(?:,\s*(.+))?\)$/);
      return colorProperty.test(name) && Boolean(variable) && (!variable[1] || literalColor(variable[1].trim()));
    }
    if (/\brepeating-(?:linear|radial|conic)-gradient\s*\(/.test(body) || /^(?:-\w+-)?container(?:-|$)/.test(name)) return false;
    // Common fixed-track grids, but not unbounded repeat/implicit placement.
    if (/^(?:-\w+-)?grid(?:-|$)/.test(name)) {
      if (/^grid-template-(?:columns|rows)$/.test(name)) {
        const repeat = plain.match(/^repeat\(\s*([1-8])\s*,\s*([^\s,()]+)\s*\)$/);
        const tracks = repeat ? Array(Number(repeat[1])).fill(repeat[2]) : plain.split(/\s+/);
        if (tracks.length > 8 || !tracks.every(t => /^(?:auto|min-content|max-content|\d+(?:\.\d+)?(?:fr|px|%|rem|em))$/.test(t))) return false;
        if (tracks.filter(t=>t.endsWith('%')).reduce((sum,t)=>sum+parseFloat(t),0)>100 ||
            tracks.filter(t=>t.endsWith('px')).reduce((sum,t)=>sum+parseFloat(t),0)>16384) return false;
      } else if (/^grid-(?:column|row)(?:-start|-end)?$/.test(name)) {
        if (!/^(?:auto|(?:span\s+)?[1-9]|(?:span\s+)?[1-3][0-9])(?:\s*\/\s*(?:auto|(?:span\s+)?[1-9]|(?:span\s+)?[1-3][0-9]))?$/.test(plain)) return false;
      } else return false;
    }
    // Permit a narrow, bounded responsive-size expression, not arbitrary
    // arithmetic. All other mathematical/dynamic functions remain excluded.
    if (/\bcalc\s*\(/.test(body)) {
      const simple = body.match(/^\s*calc\(\s*(\d+(?:\.\d+)?)%\s+-\s+(\d+(?:\.\d+)?)(px|em|rem)\s*\)\s*(?:!important)?\s*$/);
      if (!/^(?:min-|max-)?(?:width|height|inline-size|block-size)$/.test(name) ||
          !simple || Number(simple[1]) > 100 || Number(simple[2]) > (simple[3] === 'px' ? 16384 : 32)) return false;
    }
    const responsiveFont = name === 'font-size' && /^clamp\(\s*\d+(?:\.\d+)?px\s*,\s*\d+(?:\.\d+)?(?:vw|vh|rem)\s*,\s*\d+(?:\.\d+)?px\s*\)$/.test(plain);
    if (!responsiveFont && /\b(?:min|max|clamp)\s*\(/.test(body)) {
      if (!/^(?:min-|max-)?(?:width|height|inline-size|block-size)$/.test(name) ||
          !/^(?:min|max)\(\s*\d+(?:\.\d+)?(?:px|%)\s*,\s*\d+(?:\.\d+)?(?:px|%)\s*\)$|^clamp\(\s*\d+(?:\.\d+)?(?:px|%)\s*,\s*\d+(?:\.\d+)?(?:px|%)\s*,\s*\d+(?:\.\d+)?(?:px|%)\s*\)$/.test(plain)) return false;
    }
    if (/\b(?:calc-size|round|mod|rem|sin|cos|tan|asin|acos|atan|atan2|pow|sqrt|hypot|log|exp|abs|sign|progress|media-progress|container-progress|anchor(?:-size)?|env|attr)\s*\(/.test(body)) return false;
    // A modest explicit column count is safe enough for normal messages;
    // automatic column widths and unbounded fragmentation remain excluded.
    if (/^(?:-\w+-)?(?:columns|column-count)$/.test(name)) {
      if (!/^\s*(?:auto|[1-4])\s*(?:!important)?\s*$/.test(body)) return false;
    } else if (/^(?:page-)?break-inside$/.test(property)) {
      if (!/^(?:auto|avoid)$/.test(plain)) return false;
    } else if (/^(?:page-)?break-(?:before|after)$/.test(property)) {
      if (!/^(?:auto|avoid|page|always)$/.test(plain)) return false;
    } else if (property === 'text-size-adjust') {
      if (!/^(?:auto|none|100%)$/.test(plain)) return false;
    } else if (/^(?:-\w+-)?(?:column-(?:width|fill|span)|break-(?:before|after|inside)|page-break|orphans|widows|font-size-adjust|text-size-adjust)(?:-|$)/.test(name)) return false;
    if (property === 'transform' && !/^(?:none|rotate\(\s*[+-]?\d+(?:\.\d+)?deg\s*\)|translate(?:x|y)?\(\s*[+-]?\d+(?:\.\d+)?px(?:\s*,\s*[+-]?\d+(?:\.\d+)?px)?\s*\))$/.test(plain)) return false;
    if (property === 'filter' && !/^(?:none|(?:(?:grayscale|sepia|invert|opacity|brightness|contrast|saturate)\(\s*(?:\d+(?:\.\d+)?|\.\d+)%?\s*\)\s*|hue-rotate\(\s*[+-]?\d+(?:\.\d+)?deg\s*\)\s*){1,3})$/.test(plain)) return false;
    if (name === 'content' && (!/^(?:normal|none|"")$/.test(plain) || end-segmentStart > 256)) return false;
    if (/^(?:box|text)-shadow$/.test(property) && (plain.match(/,/g)||[]).length > 12) return false;
    if (['font-size','font','line-height'].includes(name) && /\blarger\b/.test(body)) return false;
    if (name === 'font') {
      const shorthandLineHeight = body.match(/\/\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(?=\s|!|$)/i);
      if (shorthandLineHeight && Math.abs(Number(shorthandLineHeight[1])) > 4) return false;
    }
    // Bound exceptional authored numeric values (including scientific notation).
    // Quoted strings and URL payloads were replaced with placeholders below.
    for (const match of body.matchAll(/[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/gi)) {
      if (/[\w#-]/.test(body[match.index-1] || '')) continue; // identifier or hex color
      const unit = body.slice(match.index+match[0].length).match(/^(?:[a-z]+|%)/i)?.[0]?.toLowerCase();
      const n = Math.abs(Number(match[0]));
      if (!unit && name === 'z-index') continue;
      let maximum = !unit || unit === 'px' ? 16384 : unit === '%' ? 100 : /^(?:[sld]?v(?:w|h|i|b|min|max))$/.test(unit) ? 100 : ['pt','pc','in','cm','mm','q'].includes(unit) ? 128 : 32;
      if (name === 'font-size' || name === 'font') {
        if (unit && !['px','pt','em','rem','%'].includes(unit) && !(responsiveFont && ['vw','vh'].includes(unit))) return false;
        const relativeFont = name === 'font-size' && /^(?:\d+(?:\.\d+)?|\.\d+)(?:em|%)$/.test(plain);
        const shorthandLine = name === 'font' && body.indexOf('/') >= 0 && match.index > body.indexOf('/');
        maximum = shorthandLine ? (unit === 'px' ? 256 : unit === 'pt' ? 192 : unit === '%' ? 200 : 4)
          : unit === 'px' ? 128 : unit === 'pt' ? 96 : unit === '%' ? (relativeFont ? 400 : 100) : unit === 'rem' ? 4 : responsiveFont && ['vw','vh'].includes(unit) ? 100 : !unit && name === 'font' ? 1000 : relativeFont ? 4 : 1;
      }
      if (name === 'line-height') {
        if (unit && !['px','pt','em','rem','%'].includes(unit)) return false;
        maximum = unit === 'px' ? 256 : unit === 'pt' ? 192 : unit === '%' ? 200 : 4;
      }
      if (/^(?:box|text)-shadow$/.test(property) && unit) maximum = Math.min(maximum,unit === 'px' ? 64 : 4);
      if (property === 'transform' && unit === 'deg') maximum = 360;
      if (property === 'transform' && unit === 'px') maximum = 256;
      if (property === 'filter') maximum = unit === 'deg' ? 360 : unit === '%' ? 200 : 2;
      if (name === 'letter-spacing' || name === 'word-spacing') maximum = Math.min(maximum, unit === 'px' ? 128 : 8);
      if (n > maximum) return false;
    }
    // Preserve ordinary relative font sizing but cap the computed size,
    // rather than letting relative sizes compound across nested markup.
    if (name === 'font-size' && /^(?:\d+(?:\.\d+)?|\.\d+)(?:em|%)$/.test(plain) &&
        parseFloat(plain) > (plain.endsWith('%') ? 100 : 1)) {
      replacements.push([segmentStart,end,`font-size:min(${plain}, 128px)${/!important\s*$/.test(body)?' !important':''}`]);
    }
    return true;
  };
  const declaration = end => {
    if (!segment.trim()) return true;
    if (++result.declarations > limits.declarations || segment.length > limits.valueChars || terms > limits.valueTerms) return false;
    if (checkDeclaration(end)) return true;
    if (!partial) return false;
    // Remove only the declaration, preserving its surrounding delimiters.
    rejected.push([segmentStart,end]);
    return true;
  };
  const rule = () => {
    const prelude = segment.trim();
    if (!prelude || ++result.rules > limits.rules || stack.length > limits.depth) return false;
    if (stack.at(-1) === 'skip') {stack.push('skip'); return true;}
    if (stack.at(-1) !== 'group') return false;
    const skipRule = () => {
      if (!partial) return false;
      skipStart = segmentStart; stack.push('skip'); return true;
    };
    if (prelude.startsWith('@')) {
      if (prelude.length > limits.selectorChars || terms > limits.selectorTerms) return skipRule();
      if (/^@(media|supports|layer|keyframes|-webkit-keyframes)\b/i.test(prelude)) stack.push('group');
      else if (/^@(font-face|page|counter-style)\b/i.test(prelude)) stack.push('rule');
      else return skipRule();
    } else {
      // No relational selectors, nested rules, or extremely long/branchy selectors.
      if (prelude.length > limits.selectorChars || terms > limits.selectorTerms || /:\s*has\s*\(/i.test(prelude) || /:\s*nth-(?:last-)?child\([^)]*\bof\b/i.test(prelude)) return skipRule();
      const count = 1 + (prelude.match(/,/g) || []).length;
      result.selectors += count;
      result.selectorTerms += terms + count;
      if (result.selectors > limits.selectors || result.selectorTerms > limits.selectorTotalTerms) return false;
      stack.push('rule');
    }
    return true;
  };
  for (let i=0; i<css.length;) {
    const ch = css[i];
    if (css.startsWith('/*',i)) {
      const end=css.indexOf('*/',i+2);
      if (end<0) return null;
      i=end+2; continue;
    }
    if (ch === '"' || ch === "'") {
      const value=quotedString(css,i);
      if (!value.closed) return null;
      segment += '""'; terms++; i=value.end; continue;
    }
    if (ch === '\\') {
      const end=skipEscape(css,i);
      segment += cssEscapeValue(css,i,end); i=end; continue;
    }
    // Ignore URL payloads (they are constrained by the independent image
    // policy/CSP); retain the fact that a URL function was present.
    if (startsWithIgnoreCase(css,i,'url(') && !nameChar(css[i-1])) {
      const token=urlToken(css,i+4);
      if (css[token.end-1] !== ')') return null;
      segment += 'url()'; terms++; i=token.end; continue;
    }
    if (ch==='(' && ++parens>limits.functionDepth) return null;
    if (ch===')' && --parens<0) return null;
    if (ch==='[' && ++brackets>limits.functionDepth) return null;
    if (ch===']' && --brackets<0) return null;
    if (!parens && !brackets && ch==='{') {
      if (!rule()) return null;
      reset(i+1); i++; continue;
    }
    if (!parens && !brackets && (ch===';' || ch==='}')) {
      if (stack.at(-1)==='skip') {
        if (ch==='}') {
          stack.pop();
          if (stack.at(-1)!=='skip') {rejected.push([skipStart,i+1]); skipStart=-1;}
        }
        reset(i+1); i++; continue;
      }
      if (stack.at(-1)==='rule' && !declaration(i)) return null;
      if (stack.at(-1)==='group' && segment.trim()) {
        if (!/^\s*@(import|charset|layer)\b/i.test(segment) || ++result.rules > limits.rules || segment.length > limits.selectorChars || terms > limits.selectorTerms) return null;
      }
      if (ch==='}' && stack.length===1) return null;
      if (ch==='}') stack.pop();
      reset(i+1); i++; continue;
    }
    if ('(),>+~.#:[=|*'.includes(ch) || (whitespace(ch) && !whitespace(css[i-1]))) terms++;
    segment += ch; i++;
    if (segment.length > limits.valueChars || terms > limits.valueTerms) return null;
  }
  if (stack.length!==1 || parens || brackets || (inline && !declaration(css.length)) || (!inline && segment.trim())) return null;
  return {...result,rejected,replacements};
}

export function createCssComplexityBudget(limits = CSS_COMPLEXITY) {
  const used = {rules:0, selectors:0, selectorTerms:0, declarations:0};
  let limited = false;
  function assess(css,inline,partial) {
      const cost = inspectCss(css, inline, limits,partial);
      if (!cost || Object.keys(used).some(key => used[key]+cost[key] > (key === 'selectorTerms' ? limits.selectorTotalTerms : limits[key]))) {limited=true; return false;}
      for (const key of Object.keys(used)) used[key] += cost[key];
      if (cost.rejected.length || cost.replacements.length) limited=true;
      return cost;
  }
  return {
    accept(css, inline = false) { return Boolean(assess(css,inline,false)); },
    filter(css, inline = false) {
      const cost=assess(css,inline,true);
      if (!cost) return null;
      let start=0;
      const parts=[];
      const changes=[...cost.rejected,...cost.replacements].sort((a,b)=>a[0]-b[0]);
      for (const [from,to,replacement=''] of changes) {parts.push(css.slice(start,from),replacement);start=to;}
      parts.push(css.slice(start));
      return parts.join('');
    },
    get limited() {return limited;}
  };
}
