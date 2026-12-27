// Treat the sender's filename and MIME declaration as untrusted hints.
const dangerous = new Set('exe com scr pif msi msp msix appx appxbundle msixbundle msu msc search-ms searchconnector-ms application appref-ms website scf bat cmd ps1 ps2 ps1xml ps2xml psm1 psd1 vbs vbe js jse wsf wsh hta lnk url reg cpl dll sys drv ocx inf ins isp sct shb shs gadget diagcab diagcfg settingcontent-ms library-ms thema theme themepack deskthemepack wmz wmd jar jnlp sh bash zsh command app dmg pkg apk iso img vhd vhdx desktop run py pyw rb pl php html htm mhtml mht svg svgz docm dotm xlsm xltm xlam pptm potm ppsm xll slk iqy oqy rqy dqy chm cab zip rar 7z gz tar bz2 xz ace'.split(' '));
const common = new Set('pdf doc docx xls xlsx ppt pptx txt csv rtf jpg jpeg png gif webp bmp tif tiff mp3 mp4 mov eml'.split(' '));
const archives = new Set('zip rar 7z gz tar bz2 xz ace'.split(' '));
// A normal archive is a download, not an executable. Do not unpack it.
for (const extension of archives) dangerous.delete(extension);
const recognized = new Set([...common, ...archives, ...'epub odt ods odp odg ott ots otp md log json xml yaml yml tsv ics vcf heic heif avif ico wav flac m4a aac ogg opus webm mkv avi mpeg mpg m4v'.split(' ')]);
const unsafeChars = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}<>:"/\\|?*]/gu;
const riskyMime = /^(?:application\/(?:x-msdownload|x-dosexec|x-msdos-program|x-executable|x-sh|x-msi|x-ms-application|x-ms-shortcut|x-ms-installer|vnd\.ms-cab-compressed|javascript|java-archive|vnd\.ms-[\w.]*macroenabled)|text\/(?:javascript|html|x-shellscript)|image\/svg\+xml)$/i;

// Inspect only a fixed prefix; never execute, decompress, or open attachments.
// These are indicators, not a file-type validator or malware scanner.
export function attachmentSignatureWarnings(content, extension = '') {
  const bytes = ArrayBuffer.isView(content) ? new Uint8Array(content.buffer, content.byteOffset, Math.min(content.byteLength, 4096)) : content instanceof ArrayBuffer ? new Uint8Array(content,0,Math.min(content.byteLength,4096)) : null;
  if (!bytes?.length) return [];
  const starts = (...signature) => signature.every((byte,i)=>bytes[i]===byte);
  const ext = extension.replace(/^\./,'').toLowerCase();
  const warnings = [];
  if (starts(0x4d,0x5a) || starts(0x7f,0x45,0x4c,0x46) || starts(0xfe,0xed,0xfa,0xce) || starts(0xce,0xfa,0xed,0xfe) || starts(0xfe,0xed,0xfa,0xcf) || starts(0xcf,0xfa,0xed,0xfe)) warnings.push('File content resembles an executable, regardless of its filename.');
  if (starts(0x4c,0,0,0,1,0x14,2,0,0,0,0,0,0xc0,0,0,0,0,0,0,0x46)) warnings.push('File content resembles a Windows shortcut.');
  const zip = starts(0x50,0x4b,3,4) || starts(0x50,0x4b,5,6) || starts(0x50,0x4b,7,8);
  const officeZip = ['zip','epub','docx','xlsx','pptx','odt','ods','odp','odg','ott','ots','otp'].includes(ext);
  if (zip && !officeZip) warnings.push('File content resembles a ZIP container; its contents were not inspected.');
  if (starts(0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1) && !['doc','xls','ppt'].includes(ext)) warnings.push('File content resembles an OLE compound document or installer.');
  if (starts(0x23,0x21) || starts(0xef,0xbb,0xbf,0x23,0x21)) warnings.push('File content begins with a script interpreter directive.');
  // Check a few common, unambiguous formats for obvious mismatches only.
  const known = {pdf:starts(0x25,0x50,0x44,0x46,0x2d),png:starts(0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a),jpg:starts(0xff,0xd8,0xff),jpeg:starts(0xff,0xd8,0xff),gif:starts(0x47,0x49,0x46,0x38),bmp:starts(0x42,0x4d)};
  if (Object.hasOwn(known,ext) && !known[ext]) warnings.push('The file header does not match its stated extension.');
  return warnings;
}

export function attachmentName(filename, fallback = 'attachment', mimeType = '', content) {
  const warnings = [], notices = [];
  const original = String(filename || fallback);
  // Scan boundaries once before normalization. Only bounded pieces are fed
  // through Unicode normalization and character replacement. Preserve the
  // actual last extension and enough of the preceding suffix for spoof checks.
  let start = 0, end = original.length;
  while (start < end && original[start] === ' ') start++;
  while (end > start && (original[end-1] === ' ' || original[end-1] === '.')) end--;
  const raw = original.slice(start,end);
  const dotIndex = raw.lastIndexOf('.');
  const rawBase = dotIndex >= 0 ? raw.slice(0,dotIndex) : raw;
  const rawExt = dotIndex >= 0 ? raw.slice(dotIndex) : '';
  const cap = 2048;
  const shortened = rawBase.length > cap;
  const baseSample = shortened ? rawBase.slice(0,cap/2).replace(/[\uD800-\uDBFF]$/,'') + '-' + rawBase.slice(-cap/2).replace(/^[\uDC00-\uDFFF]/,'') : rawBase;
  const hugeExtension = rawExt.length > cap;
  const extSample = hugeExtension ? '.download' : rawExt;
  const sampled = baseSample + extSample;
  const normalized = sampled.normalize('NFC');
  const lastDot = normalized.lastIndexOf('.');
  const shaping = /[\u200c\u200d\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u;
  // Preserve legitimate script shaping and emoji presentation only in the
  // basename. The final file extension still receives strict sanitization.
  let name = normalized.replace(unsafeChars,(ch,offset) => (lastDot < 0 || offset < lastDot) && shaping.test(ch) ? ch : '_');
  if (start !== 0 || end !== original.length || normalized !== sampled) notices.push('Filename adjusted for compatibility.');
  if (name !== normalized) warnings.push('Filename contained characters that were replaced.');
  if (shortened) warnings.push('Long filename shortened.');
  if (hugeExtension) warnings.push('Unusually long extension replaced with .download.');
  if (!name || name === '.' || name === '..') name = fallback;
  if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) { name = '_' + name; notices.push('Filename adjusted to avoid a reserved system name.'); }
  const dot = name.lastIndexOf('.');
  let extension = dot >= 0 ? name.slice(dot) : '';
  let basename = dot > 0 ? name.slice(0, dot) : dot === 0 ? '' : name;
  const ext = extension.slice(1).toLowerCase();
  const previous = basename.slice(basename.lastIndexOf('.') + 1).toLowerCase().trim();
  if (dangerous.has(ext) || riskyMime.test(mimeType)) warnings.push('Potentially dangerous file type. Open only if you trust the sender.');
  if (!ext || (!dangerous.has(ext) && !recognized.has(ext))) warnings.push('Unrecognized or missing file extension. Verify the file type before opening.');
  warnings.push(...attachmentSignatureWarnings(content, extension));
  const archivePair = archives.has(ext) && !dangerous.has(previous);
  if (!archivePair && basename.includes('.') && ((common.has(previous) && !common.has(ext)) || dangerous.has(previous))) warnings.push('Potentially misleading double extension.');
  // Preserve the last extension when shortening a name, rather than clipping
  // the actual file type out of the visible/downloaded name.
  if (extension.length > 64) { extension = '.download'; warnings.push('Unusually long extension replaced with .download.'); }
  const maxBase = 180 - extension.length;
  if (basename.length > maxBase) { basename = basename.slice(0, maxBase).replace(/[\uD800-\uDBFF]$/, ''); if (!shortened) warnings.push('Long filename shortened.'); }
  return {name: basename + extension || fallback, basename, extension, warnings, notices};
}
