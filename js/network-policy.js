// The initial policy allows only trusted startup scripts and stylesheet.
// Appending a second CSP intersects with the first and cannot relax it.
export const offlinePolicy = "default-src 'none'; script-src 'none'; worker-src blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src blob:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'";

export function lockNetwork(doc = document) {
  const policy = doc.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = offlinePolicy;
  doc.head.append(policy);
}
