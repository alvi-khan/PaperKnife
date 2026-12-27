import PostalMime from '../vendor/postal-mime/dist/esm/postal-mime.js';
import addressParser from '../vendor/postal-mime/dist/esm/address-parser.js';
import {decodeWords} from '../vendor/postal-mime/dist/esm/decode-strings.js';
import {LIMITS, htmlWithinSourceLimits} from './limits.js';
import {attachmentName} from './attachment-safety.js';
import {htmlToText} from '../vendor/postal-mime/dist/esm/text-format.js';
import {locationKey} from './images.js';

// PostalMime's attachment projection does not expose Content-Location.
// Retain this one bounded header from related/inline MIME parts.
class LocalResourceParser extends PostalMime {
  collectAttachment(node, content, related, rfc822DepthExceeded) {
    super.collectAttachment(node, content, related, rfc822DepthExceeded);
    if (rfc822DepthExceeded || (!related && node.contentDisposition.parsed.value !== 'inline')) return;
    const values = node.headers.filter(header => header.key === 'content-location');
    if (values.length === 1) {
      const location = locationKey(values[0].value);
      if (location) this.attachments.at(-1).contentLocation = location;
    }
  }
}

export async function parseEmail(file, limits = LIMITS) {
  if (!file.size || file.size > limits.fileBytes) throw new Error('The email exceeds the permitted file size.');
  const parser = new LocalResourceParser({
    attachmentEncoding: 'arraybuffer', rfc822Attachments: true,
    maxNestingDepth: limits.mimeDepth, maxHeadersSize: limits.headerBytes,
    maxPartCount: limits.mimeParts, maxForwardedAddresses: 512,
  });
  const email = await parser.parse(file);
  if (!email.headers.length) throw new Error('No email headers found.');
  const notices = [];
  let html = email.html || '', text = email.text || '';
  // Generate a display-only alternative in the cancellable MIME worker for
  // HTML-only messages, never by inserting unsanitized HTML into the page.
  let textDerived = false, textLimited = false;
  if (!text.trim() && html) {text = htmlToText(html); textDerived = true;}
  if (html && !htmlWithinSourceLimits(html, limits)) {
    html = ''; notices.push('HTML formatting was omitted because the message exceeded the rendering limit.');
  }
  if (text.length > limits.textChars) {
    text = text.slice(0, limits.textChars);
    textLimited = true;
  }
  const attachments = [];
  let totalBytes = 0;
  for (const attachment of email.attachments) {
    if (attachments.length >= limits.attachments) break;
    const bytes = attachment.content.byteLength;
    if (!Number.isSafeInteger(bytes) || bytes > limits.attachmentBytes || totalBytes + bytes > limits.totalAttachmentBytes) continue;
    // Keep only the fields needed by the renderer/downloader. Cap display names
    // and IDs so a malformed header cannot create unexpectedly large UI strings.
    const fallback = `attachment-${attachments.length + 1}${attachment.mimeType === 'message/rfc822' ? '.eml' : ''}`;
    const nameInfo = attachmentName(attachment.filename, fallback, attachment.mimeType, attachment.content);
    const {content, mimeType, disposition, contentId, contentLocation} = attachment;
    attachments.push({content, mimeType, disposition, contentLocation, nameInfo, contentId: contentId?.slice(0, 2048)});
    totalBytes += bytes;
  }
  const omittedAttachments = email.attachments.length - attachments.length;
  let addressCount = 0, headerSourceLimited = false;
  const limitedHeaderFields = new Set();
  function address(value, field) {
    if (!value) return undefined;
    if (addressCount++ >= 512) { limitedHeaderFields.add(field); return undefined; }
    const name = clip(value.name, 2048, field), mailbox = clip(value.address, 2048, field);
    return value.group ? {name, group: list(value.group, field)} : {name, address: mailbox};
  }
  function list(values = [], field) { if (values.length > 512) limitedHeaderFields.add(field); return values.slice(0, 512).map(value => address(value, field)).filter(Boolean); }
  function clip(value, max, field) {
    if (!value || value.length <= max) return value;
    limitedHeaderFields.add(field); return value.slice(0, max);
  }
  const singleton = new Set(['from','sender','subject','date','reply-to','to','cc','bcc','message-id','in-reply-to','references','return-path','mime-version','content-type','content-transfer-encoding']);
  const grouped = new Map(), headerNotices = [], headerSource = [];
  let sourceChars = 0;
  for (const header of email.headers) {
    if (singleton.has(header.key)) {
      if (!grouped.has(header.key)) grouped.set(header.key, []);
      grouped.get(header.key).push(header.value);
    }
    const key = header.originalKey || header.key;
    if (headerSource.length < 128 && sourceChars + key.length + header.value.length <= 65536) {
      headerSource.push({key, value:header.value}); sourceChars += key.length + header.value.length;
    } else headerSourceLimited = true;
  }
  for (const [key, values] of grouped) {
    if (values.length > 1) headerNotices.push(`Multiple ${key} headers (${values.length})${values.some(v => v !== values[0]) ? ' contain differing values' : ' are duplicated'}. Treat this header as ambiguous.`);
  }
  function allAddresses(key) {
    const result = [];
    for (const value of grouped.get(key) || []) {
      if (addressCount >= 512) {limitedHeaderFields.add(key); break;}
      result.push(...list(addressParser(value, {flatten:true}), key));
    }
    return result;
  }
  const fromAll = allAddresses('from'), senderAll = allAddresses('sender');
  const multipleAuthors = fromAll.length > 1 && grouped.get('from')?.length === 1 && grouped.get('sender')?.length === 1 && senderAll.length === 1 && Boolean(senderAll[0].address) && fromAll.every(a=>a.address);
  if (fromAll.length > 1 && !multipleAuthors) headerNotices.push('Multiple From addresses are present; no single sender identity is established.');
  if (senderAll.length > 1) headerNotices.push('Multiple Sender addresses are present.');
  const subjectAll = (grouped.get('subject') || []).slice(0,32).map(v => clip(decodeWords(v),8192,'subject'));
  const dateAll = (grouped.get('date') || []).slice(0,32).map(v => clip(v,1024,'date'));
  for (const field of ['subject','date']) if ((grouped.get(field)?.length || 0) > 32) limitedHeaderFields.add(field);
  const result = {html, text, textDerived, textLimited, attachments, omittedAttachments, notices, headerNotices, headerSource, headerSourceLimited, fromAll, senderAll, subjectAll, dateAll,
    multipleAuthors, ambiguousFrom: (fromAll.length > 1 && !multipleAuthors) || (grouped.get('from')?.length || 0) > 1,
    ambiguousSubject: (grouped.get('subject')?.length || 0) > 1, ambiguousDate: (grouped.get('date')?.length || 0) > 1,
    subject: clip(email.subject, 8192,'subject'), date: clip(email.date, 1024,'date'),
    to: list(email.to,'to'), cc: list(email.cc,'cc'), bcc: list(email.bcc,'bcc'), replyTo: list(email.replyTo,'reply-to')};
  result.limitedHeaderFields = [...limitedHeaderFields];
  return result;
}

export function attachmentTransfers(email) {
  return [...new Set(email.attachments.map(a => ArrayBuffer.isView(a.content) ? a.content.buffer : a.content).filter(buffer => buffer instanceof ArrayBuffer))];
}
