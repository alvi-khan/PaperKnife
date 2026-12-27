// Downloads have no standard completion callback for an <a download> click.
// Keep a short handoff grace period, deduplicate within a message, and bound
// retained bytes across messages. A reset drops references to attachment keys.
export const DOWNLOAD_GRACE_MS = 10000;
export const DOWNLOAD_MAX_BYTES = 64 * 1024 * 1024;
export const DOWNLOAD_MAX_URLS = 200;

export function createDownloadUrls({create = blob => URL.createObjectURL(blob), revoke = url => URL.revokeObjectURL(url), schedule = setTimeout, cancel = clearTimeout, now = Date.now, grace = DOWNLOAD_GRACE_MS, maxBytes = DOWNLOAD_MAX_BYTES, maxUrls = DOWNLOAD_MAX_URLS} = {}) {
  let active = new WeakMap(), bytes = 0;
  const pending = new Set();
  function release(entry) {
    if (!pending.delete(entry)) return;
    cancel(entry.timer); bytes -= entry.bytes; revoke(entry.url);
  }
  function expire() { for (const entry of pending) if (entry.expires <= now()) release(entry); }
  function acquire(attachment) {
    expire();
    let entry = active.get(attachment);
    if (!entry || !pending.has(entry)) {
      const size = attachment.content.byteLength;
      if (!Number.isSafeInteger(size) || size < 0 || pending.size >= maxUrls || bytes + size > maxBytes) return null;
      entry = {bytes:size,url:create(new Blob([attachment.content],{type:'application/octet-stream'}))};
      pending.add(entry); bytes += size; active.set(attachment,entry);
    } else cancel(entry.timer);
    entry.expires = now()+grace;
    entry.timer = schedule(()=>release(entry),grace);
    return entry.url;
  }
  return {
    acquire,
    reset() { active = new WeakMap(); expire(); },
    clear() { active = new WeakMap(); for (const entry of pending) release(entry); }
  };
}
