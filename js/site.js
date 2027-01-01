// Per-domain settings: the same flasher is served on several domains, domains.json names the config of each
// ("default" is for domains it doesn't list, e.g. localhost)
import { fetchJson } from './util.js';

const searchParams = new URLSearchParams(location.search);

// ?config=name loads /name.json instead of the domain's config
export async function getConfigName() {
  const name = (searchParams.get('config') ?? '').replaceAll(/[^a-z_-]/g, '');
  if(name) return name;

  const domains = await fetchJson('/domains.json');
  return domains[location.hostname] ?? domains.default;
}

export const isIframe = Boolean(searchParams.get('iframe'));
