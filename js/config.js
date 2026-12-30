// Config files with inheritance. A config may extend another one and list only its differences:
//
//   {
//     "extends": "config-zephcore",
//     "bootloaderSource": { "github-gdfu": { "repo": "github-gdfu-hu", "label": "GDFU Hungary bootloader" } },
//     "device": { "Heltec T114": { "bootloader": { "github-gdfu": ["heltec_t114"] } } }
//   }
//
// - objects are merged key by key, null removes the key, any other value (arrays too) replaces the original
// - to change items of a list (device, firmware), use an object instead of an array: its keys select items
//   by "name", or by "role" for items without a name; null removes the item
import { fetchJson } from './util.js';

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

export function mergeConfig(base, patch) {
  if(!isObject(patch)) return patch;
  if(Array.isArray(base)) return mergeList(base, patch);

  const merged = isObject(base) ? { ...base } : {};
  for(const [key, value] of Object.entries(patch)) {
    if(value === null) delete merged[key];
    else merged[key] = mergeConfig(merged[key], value);
  }
  return merged;
}

function mergeList(list, patch) {
  const itemKey = (item) => item.name ?? item.role;
  for(const key of Object.keys(patch)) {
    if(!list.some(item => itemKey(item) === key)) console.warn(`config override: there is no "${key}" to change`);
  }

  return list
    .filter(item => patch[itemKey(item)] !== null)
    .map(item => Object.hasOwn(patch, itemKey(item)) ? mergeConfig(item, patch[itemKey(item)]) : item);
}

// defaults: values the config at the end of the "extends" chain is merged over, so every config can change or remove them
export async function loadConfig(name, defaults = {}) {
  const { extends: baseName, ...config } = await fetchJson(`/${name}.json`);

  return mergeConfig(baseName ? await loadConfig(baseName, defaults) : defaults, config);
}
