// Shared by the worker and hosted relay. Match domain labels, never URL paths, IPs, or suffix lookalikes.
export const CHATGPT_SUFFIXES = [
  'chatgpt.com',
  'openai.com',
  'oaistatic.com',
  'oaiusercontent.com',
  'oaistatsig.com',
];
export const CHATGPT_DOMAINS = ['challenges.cloudflare.com', 'cdn.workos.com', 'images.workoscdn.com', 'setup.workos.com', 'forwarder.workos.com', 'frontend-apps-multi-region.workos.com', 'workos.imgix.net'];
export const X_SUFFIXES = ['x.com', 'twitter.com', 'twimg.com', 't.co'];
const suffixes = [...CHATGPT_SUFFIXES, ...X_SUFFIXES];

export function relayHost(hostname, port) {
  if (port !== 443) return null;
  const name = hostname.toLowerCase().replace(/\.$/, '');
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(name) || name.includes('..')) return null;
  if (CHATGPT_DOMAINS.includes(name) ||
      suffixes.some(suffix => name === suffix || name.endsWith('.' + suffix))) return name;
  return null;
}
