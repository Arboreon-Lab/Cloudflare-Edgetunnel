// The authenticated relay is deliberately limited to these two HTTPS origins.
export function relayHost(hostname, port) {
  if (port !== 443) return null;
  const name = hostname.toLowerCase().replace(/\.$/, '');
  return name === 'api.openai.com' || name === 'x.com' ? name : null;
}
