// Static, same-origin module: no fetch, third-party requests or email-derived
// font input. Embedded bytes permit a blob-only font policy in both documents.
import {fontFaces} from './jost-data.js';
const MAX_FONT_BYTES = 2 * 1024 * 1024;

export async function loadJost(faces = fontFaces, createUrl = blob => URL.createObjectURL(blob)) {
  const rules = [], styles = new Set();
  for (const face of faces) {
    try {
      if (!['normal','italic'].includes(face.style) || styles.has(face.style) || !['ttf','woff2'].includes(face.format) || typeof face.base64 !== 'string' || face.base64.length > Math.ceil(MAX_FONT_BYTES/3)*4) continue;
      const bytes = Uint8Array.from(atob(face.base64), ch=>ch.charCodeAt(0));
      const signature = String.fromCharCode(...bytes.subarray(0,4));
      if (bytes.length<16 || bytes.length>MAX_FONT_BYTES || signature !== (face.format==='ttf' ? '\x00\x01\x00\x00' : 'wOF2')) continue;
      const url = createUrl(new Blob([bytes], {type:`font/${face.format}`}));
      const format = face.format === 'ttf' ? 'truetype' : 'woff2';
      rules.push(`@font-face{font-family:Jost;font-style:${face.style};font-weight:100 900;font-display:swap;src:url("${url}") format("${format}");}`);
      styles.add(face.style);
    } catch { /* Invalid/missing bundled font falls back to system fonts. */ }
  }
  return rules.join('\n');
}
