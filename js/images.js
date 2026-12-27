import {LIMITS} from './limits.js';

export function cidKey(value = '') {
  let key = value.trim().replace(/^cid:/i, '').replace(/^<|>$/g, '');
  try { key = decodeURIComponent(key); } catch { /* malformed escape */ }
  return key.replace(/^<|>$/g, '');
}

// Match MIME-contained resources by literal location only. Never resolve
// against a remote base, follow redirects, or request the URL.
export function locationKey(value = '') {
  if (value.length > 2048) return '';
  const key = value.trim();
  if (!key || /[\s\p{Cc}\p{Cf}]/u.test(key) || key.startsWith('#')) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(key) && !/^https?:\/\//i.test(key)) return '';
  return key;
}

export function attachmentLocations(attachments) {
  const locations = new Map(), ambiguous = new Set();
  for (const attachment of attachments) {
    const key = locationKey(attachment.contentLocation);
    if (!key || ambiguous.has(key)) continue;
    if (locations.has(key)) {locations.delete(key); ambiguous.add(key);}
    else locations.set(key,attachment);
  }
  return locations;
}

const supportedTypes = new Set(['image/png','image/jpeg','image/jpg','image/gif','image/webp','image/bmp']);
const rasterType = type => ({'image/x-png':'image/png','image/pjpeg':'image/jpeg','image/x-ms-bmp':'image/bmp'})[String(type || '').toLowerCase()] || String(type || '').toLowerCase();
export const isRaster = type => supportedTypes.has(rasterType(type));
function signature(bytes, offset, text) {
  if (offset + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i++) if (bytes[offset+i] !== text.charCodeAt(i)) return false;
  return true;
}

// Inspect dimensions and container structure before the browser gets any image
// bytes. The supported formats below can be bounded without decoding pixels.
export function imageDimensions(content, type) {
  type = rasterType(type);
  const b = content instanceof Uint8Array ? content : new Uint8Array(content);
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const n = b.length;
  const result = (width, height) => ({width, height});
  if (type === 'image/png') {
    if (n < 33 || ![137,80,78,71,13,10,26,10].every((x,i) => b[i] === x) || v.getUint32(8) !== 13 || !signature(b,12,'IHDR')) return null;
    const width = v.getUint32(16), height = v.getUint32(20);
    let p = 8, headerCount = 0, chunks = 0;
    while (p + 12 <= n) {
      if (++chunks > 10000) return null;
      const length = v.getUint32(p), end = p + 12 + length;
      if (end > n) return null;
      if (signature(b,p+4,'IHDR') && ++headerCount > 1) return null;
      if (signature(b,p+4,'acTL') || signature(b,p+4,'fcTL') || signature(b,p+4,'fdAT')) return null; // APNG
      if (signature(b,p+4,'IEND')) return length === 0 ? result(width,height) : null;
      p = end;
    }
    return null;
  }
  if (type === 'image/jpeg' || type === 'image/jpg') {
    if (n < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
    let p = 2, dimensions, segments = 0;
    while (p < n) {
      if (++segments > 10000) return null;
      if (b[p++] !== 0xff) return null;
      while (p < n && b[p] === 0xff) p++;
      const marker = b[p++];
      if (marker === 0xda) return dimensions || null;
      if (marker === 0xd9 || p + 2 > n) return null;
      const length = v.getUint16(p);
      if (length < 2 || p + length > n) return null;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4,0xc8,0xcc].includes(marker)) {
        if (length < 8 || dimensions) return null;
        dimensions = result(v.getUint16(p+5),v.getUint16(p+3));
      }
      p += length;
    }
    return null;
  }
  if (type === 'image/gif') {
    if (n < 14 || !(signature(b,0,'GIF87a') || signature(b,0,'GIF89a'))) return null;
    const width = v.getUint16(6,true), height = v.getUint16(8,true);
    let p = 13 + (b[10] & 128 ? 3 * (2 << (b[10] & 7)) : 0), frames = 0, blocks = 0;
    function skipBlocks() {
      while (p < n) { if (++blocks > 65536) return false; const size = b[p++]; if (!size) return true; p += size; if (p > n) return false; }
      return false;
    }
    while (p < n) {
      const marker = b[p++];
      if (marker === 0x3b) return frames === 1 ? result(width,height) : null;
      if (marker === 0x21) { p++; if (!skipBlocks()) return null; continue; }
      if (marker !== 0x2c || ++frames > 1 || p + 9 > n) return null;
      const x = v.getUint16(p,true), y = v.getUint16(p+2,true), w = v.getUint16(p+4,true), h = v.getUint16(p+6,true);
      if (!w || !h || x+w > width || y+h > height) return null;
      const flags = b[p+8]; p += 9 + (flags & 128 ? 3 * (2 << (flags & 7)) : 0);
      p++; if (!skipBlocks()) return null;
    }
    return null;
  }
  if (type === 'image/webp') {
    if (n < 20 || !signature(b,0,'RIFF') || !signature(b,8,'WEBP') || v.getUint32(4,true) + 8 !== n) return null;
    let p = 12, canvas, frame, chunks = 0;
    const u24 = i => b[i] + b[i+1]*256 + b[i+2]*65536;
    while (p + 8 <= n) {
      if (++chunks > 10000) return null;
      const size = v.getUint32(p+4,true), data = p+8, end = data+size+(size&1);
      if (end > n) return null;
      if (signature(b,p,'ANIM') || signature(b,p,'ANMF')) return null;
      if (signature(b,p,'VP8X')) {
        if (canvas || size !== 10 || (b[data]&2)) return null;
        canvas = result(u24(data+4)+1,u24(data+7)+1);
      } else if (signature(b,p,'VP8 ')) {
        if (frame || size < 10 || b[data+3] !== 0x9d || b[data+4] !== 1 || b[data+5] !== 0x2a) return null;
        frame = result(v.getUint16(data+6,true)&0x3fff,v.getUint16(data+8,true)&0x3fff);
      } else if (signature(b,p,'VP8L')) {
        if (frame || size < 5 || b[data] !== 0x2f) return null;
        const bits = v.getUint32(data+1,true);
        frame = result((bits&0x3fff)+1,((bits>>>14)&0x3fff)+1);
      }
      p = end;
    }
    return frame && p === n && (!canvas || (canvas.width === frame.width && canvas.height === frame.height)) ? frame : null;
  }
  if (type === 'image/bmp') {
    if (n < 26 || !signature(b,0,'BM')) return null;
    const size = v.getUint32(14,true);
    if (size === 12) return result(v.getUint16(18,true),v.getUint16(20,true));
    if (size < 40 || size+14 > n || ![0,3,6].includes(v.getUint32(30,true))) return null;
    return result(v.getInt32(18,true),Math.abs(v.getInt32(22,true)));
  }
  return null;
}

export function createImagePolicy(attachments = new Map(), makeUrl = blob => URL.createObjectURL(blob), limits = LIMITS, locations = new Map()) {
  const cached = new Map(), used = new Set();
  let inspectedBytes = 0, pixels = 0, references = 0, occurrences = 0, limited = false;
  function reject() { limited = true; return undefined; }
  function resolve(value) {
    value = value.trim();
    const isCid = /^cid:/i.test(value), isData = /^data:image\//i.test(value);
    const key = isCid ? cidKey(value) : value;
    const attachment = isCid ? attachments.get(key) : !isData ? locations.get(locationKey(value)) : undefined;
    if (!isCid && !isData && !attachment) return undefined;
    if (++occurrences > limits.imageOccurrences) return reject();
    const cacheKey = attachment || (isCid ? `cid:${key}` : key);
    if (cached.has(cacheKey)) return cached.get(cacheKey);
    if (++references > limits.imageReferences) return reject();
    let type, bytes;
    if (!isData) {
      if (!attachment) return reject();
      type = rasterType(attachment.mimeType);
      bytes = attachment.content instanceof Uint8Array ? attachment.content : new Uint8Array(attachment.content);
      // Some mailers label CID images as generic binary data. Select only a
      // recognized raster signature; the normal dimension checks still apply.
      if (type === 'application/octet-stream' || !type) {
        if ([137,80,78,71,13,10,26,10].every((x,i)=>bytes[i]===x)) type='image/png';
        else if (bytes[0]===0xff && bytes[1]===0xd8) type='image/jpeg';
        else if (signature(bytes,0,'GIF87a') || signature(bytes,0,'GIF89a')) type='image/gif';
        else if (signature(bytes,0,'RIFF') && signature(bytes,8,'WEBP')) type='image/webp';
        else if (signature(bytes,0,'BM')) type='image/bmp';
      }
    } else {
      const comma = value.indexOf(',');
      if (comma < 0 || comma > 80 || !value.slice(0,comma).toLowerCase().endsWith(';base64')) return reject();
      type = rasterType(value.slice(5,comma-7));
      const encoded = value.slice(comma+1);
      if (!isRaster(type) || encoded.length > Math.ceil(limits.inlineImageBytes * 4/3)+4 || encoded.length > Math.ceil((limits.totalInlineImageBytes-inspectedBytes)*4/3)+4) return reject();
      try { const binary = atob(encoded); bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0)); } catch { return reject(); }
    }
    if (!isRaster(type) || bytes.length > limits.inlineImageBytes || inspectedBytes + bytes.length > limits.totalInlineImageBytes) return reject();
    inspectedBytes += bytes.length;
    const dimensions = imageDimensions(bytes,type);
    const w = dimensions?.width, h = dimensions?.height;
    if (!w || !h || w < 1 || h < 1 || w > limits.imageDimension || h > limits.imageDimension || w*h > limits.imagePixels || pixels+w*h > limits.totalImagePixels) { cached.set(cacheKey,undefined); return reject(); }
    pixels += w*h;
    const url = makeUrl(new Blob([bytes], {type}));
    if (attachment) used.add(attachment);
    cached.set(cacheKey,url);
    return url;
  }
  return {resolve, used, hasEmbeddedReference(value) {return /^cid:/i.test(value) || locations.has(locationKey(value));}, get limited() {return limited;}};
}
