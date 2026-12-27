// Display-only transformations. Keep legitimate international letters, RTL
// shaping, joiners and variation selectors; make suspicious controls visible.
const invisible = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const shaping = /[\u200c\u200d\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u;
const latin = /\p{Script=Latin}/u, cyrillic = /\p{Script=Cyrillic}/u, greek = /\p{Script=Greek}/u;

export function inspectHeader(value, {max = 2048, address = false} = {}) {
  const raw = String(value || '');
  let text = '', count = 0, controls = false, truncated = false, mixedScript = false, idnDomain = '';
  for (const ch of raw) {
    if (count++ >= max) { text += '…'; truncated = true; break; }
    if (invisible.test(ch) && !shaping.test(ch)) {
      text += `[U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4,'0')}]`;
      controls = true;
    } else text += ch;
  }
  for (const token of raw.matchAll(/[\p{L}\p{M}\p{N}_]+/gu)) {
    const word = token[0];
    if ((latin.test(word) && (cyrillic.test(word) || greek.test(word))) || (cyrillic.test(word) && greek.test(word))) { mixedScript = true; break; }
  }
  if (address) {
    const at = raw.lastIndexOf('@');
    const domain = at >= 0 ? raw.slice(at+1) : '';
    if (domain && /[^\x00-\x7f]/.test(domain) && !/[\s/\\?#:@%]/u.test(domain) && !controls && !truncated) {
      try { idnDomain = new URL('https://'+domain).hostname; } catch { /* retain original display */ }
    }
  }
  return {text, controls, truncated, mixedScript, idnDomain};
}
