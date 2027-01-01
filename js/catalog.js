// Device/firmware catalog: static config (config*.json) merged with GitHub releases served by /releases
import { commandReference } from './commands.js';
import { loadConfig } from './config.js';
import { t } from './i18n.js';
import { getConfigName } from './site.js';
import { fetchJson } from './util.js';

// Display order and headings of firmware groups on the "choose role" screen
export const firmwareClasses = {
  ripple: {
    title: 'Ripple Firmware',
    tooltip: 'Freemium firmware provided by <a class="inverse-link" target="_blank" href="https://buymeacoffee.com/ripplebiz">Ripple Radios</a>',
  },
  community: {
    title: 'Community Firmware',
    tooltip: 'Open Source <a class="inverse-link" target="_blank" href="https://github.com/meshcore-dev/MeshCore">Community firmware</a>',
  },
};

// A firmware entry names its release source with a "github*" key, e.g. "github-zephcore": { type, files }
const releaseSourceKey = (firmware) => Object.keys(firmware).find(key => key.startsWith('github'));

// Label shown next to a file in the Download and Flash menus, by release source
const firmwareSourceLabel = (sourceKey) => sourceKey === 'github-zephcore' ? 'ZephCore firmware' : 'MeshCore firmware';

// nRF52 bootloaders come from their own releases. A device lists its board names per source:
// "bootloader": { "github-otafix": ["heltec_t114"], "github-gdfu": ["heltec_t114"] }
// Offered files: the zip package with the SoftDevice (Flash menu and Download list, not the _nosd zip)
// and the update-*.uf2 for drag & drop onto the bootloader's USB drive (Download list only).
// The config's "bootloaderSource" is merged over these defaults, e.g. { "github-gdfu": { "uf2": false } }:
//   repo:  release source on the server, when it differs from the key
//   label: heading in the menus
//   uf2:   false hides the .uf2 files
//   warning: { text, firmwareOlderThan }, shown with the source's files. firmwareOlderThan is optional and limits it
//            to older versions of the listed firmware sources, e.g. { "github": "1.20.0" }
const bootloaderFiles = (stem) => ({
  flash: `^${stem}-.+_s\\d+_[\\d.]+\\.zip$`,
  download: `^update-${stem}-.+\\.uf2$`,
});
const defaultBootloaderSources = {
  'github-otafix': {
    label: 'OTAFIX bootloader',
    files: (board) => bootloaderFiles(`${board}_bootloader`),
  },
  // GDFU is built per role: the companion and repeater bootloaders differ
  'github-gdfu': {
    label: 'GDFU bootloader',
    files: (board, role) => {
      const kind = ['companion', 'repeater'].find(kind => role?.startsWith(kind));
      return kind && bootloaderFiles(`${board}_${kind}`);
    },
  },
};

export const isBootloader = (file) => Boolean(file?.bootloader);

// A firmware's "migration" names a zip in staticPath that converts the data of another firmware on the device
// and has to be flashed before this one. The config's own "migration" holds its label and warning
export const isMigration = (file) => Boolean(file?.migration);

export function migrationFiles(config, firmware) {
  const { migration } = firmware;
  if(!migration) return [];
  return [{ type: 'flash', name: migration, title: migration, source: config.migration.label, migration: true }];
}

// Files of each of the device's boards, from the newest release that has any of them
function matchBootloaders(sources, releases, device, role) {
  const files = [];
  for(const [key, boards] of Object.entries(device.bootloader ?? {})) {
    const source = sources[key];
    if(!source) continue;
    const repo = source.repo ?? key;
    for(const board of boards) {
      const patterns = Object.entries(source.files(board, role) ?? {})
        .filter(([type]) => type !== 'download' || source.uf2 !== false)
        .map(([type, re]) => [type, new RegExp(re)]);
      if(patterns.length === 0) continue;
      const matching = releases[repo]
        ?.map(release => release.files.flatMap(file => {
          const [type] = patterns.find(([, re]) => re.test(file.name)) ?? [];
          return type ? [{ type, file }] : [];
        }))
        .find(found => found.length > 0) ?? [];
      // zips (flash) before uf2s (download)
      matching.sort((a, b) => (a.type === 'flash' ? 0 : 1) - (b.type === 'flash' ? 0 : 1));
      for(const { type, file } of matching) {
        files.push({
          type,
          name: `${file.url}?repo=${repo}`,
          title: file.name,
          source: source.label,
          board,
          bootloader: key,
        });
      }
    }
  }
  return files;
}

// "v1.19.0" -> [1, 19, 0]; null if the version has no number in it
const parseVersion = (version) => String(version).match(/(\d+)\.(\d+)(?:\.(\d+))?/)?.slice(1).map(n => Number(n ?? 0)) ?? null;

function isOlder(version, minimum) {
  const [a, b] = [parseVersion(version), parseVersion(minimum)];
  if(!a) return false;
  for(let i = 0; i < 3; i++) {
    if(a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

// The config's warning for a bootloader source, or '' if there is none for the selected firmware version
export function bootloaderWarning(config, firmware, version, bootloaderKey) {
  const { text = '', firmwareOlderThan } = config.bootloaderSource[bootloaderKey]?.warning ?? {};
  if(!firmwareOlderThan) return t(text);
  const minimum = firmwareOlderThan[releaseSourceKey(firmware)];
  return minimum && isOlder(version, minimum) ? t(text) : '';
}

// ${otafixLink} in notices: links to the OTAFIX update-*.uf2, one per board when a device has more.
// Where uf2s are hidden it points to the Flash menu instead
function otafixLink(config, files) {
  const otafix = files.filter(file => file.bootloader === 'github-otafix');
  const uf2s = otafix.filter(file => file.type === 'download');
  const link = (file, text) => `<a target='_blank' href='${escapeHtml(firmwareUrl(config, file))}'>${escapeHtml(text)}</a>`;
  if(uf2s.length === 0) return otafix.length > 0 ? t('OTAFIX bootloader (in the menu of the Flash! button)') : 'OTAFIX bootloader';
  if(uf2s.length === 1) return link(uf2s[0], 'OTAFIX bootloader');
  return `OTAFIX bootloader (${uf2s.map(file => link(file, file.board)).join(', ')})`;
}

// Builds firmware.version from releases: { [version]: { notes, files: [{ type, name, title }] } }
// `source.files` maps file type (flash, flash-wipe, flash-update, download) to a filename regex.
function matchReleaseFiles(releases, source, sourceKey) {
  const patterns = Object.entries(source.files).map(([type, re]) => [type, new RegExp(re)]);
  const versions = {};

  for(const [type, re] of patterns) {
    for(const release of releases) {
      if(release.type !== source.type) continue;
      const version = versions[release.version] ??= { notes: release.notes, files: [] };

      for(const file of release.files) {
        if(!re.test(file.name)) continue;
        version.files.push({ type, name: `${file.url}?repo=${sourceKey}`, title: file.name, source: firmwareSourceLabel(sourceKey) });
      }
    }
  }

  for(const [name, version] of Object.entries(versions)) {
    if(version.files.length === 0) delete versions[name];
  }

  return versions;
}

export const hasVersions = (firmware) => Object.values(firmware.version ?? {}).some(v => v.files.length > 0);

export async function loadCatalog() {
  const config = await loadConfig(await getConfigName(), {
    bootloaderSource: defaultBootloaderSources,
    commands: commandReference,
  });
  const bootloaderSources = config.bootloaderSource;
  const firmwares = config.device.flatMap(device => device.firmware);

  const firmwareRepos = new Set(firmwares.map(releaseSourceKey).filter(Boolean));
  const bootloaderRepos = config.device
    .flatMap(device => Object.keys(device.bootloader ?? {}))
    .filter(key => bootloaderSources[key])
    .map(key => bootloaderSources[key].repo ?? key);
  // a missing bootloader source must not take the firmware list down with it
  const releases = Object.fromEntries(await Promise.all(
    [...new Set([...firmwareRepos, ...bootloaderRepos])].map(async repo => {
      try {
        return [repo, await fetchJson(`/releases?repo=${repo}`)];
      } catch(err) {
        if(firmwareRepos.has(repo)) throw err;
        console.warn(`cannot load ${repo} releases`, err);
        return [repo, []];
      }
    })
  ));

  for(const firmware of firmwares) {
    const key = releaseSourceKey(firmware);
    if(!firmware[key]?.files) continue;
    firmware.version = matchReleaseFiles(releases[key], firmware[key], key);
  }

  for(const device of config.device) {
    if(device.type !== 'nrf52') continue;
    for(const firmware of device.firmware) {
      firmware.bootloaders = matchBootloaders(bootloaderSources, releases, device, firmware.role);
    }
    // without a role only OTAFIX matches
    const files = matchBootloaders(bootloaderSources, releases, device);
    // a getter, because the text depends on the language
    Object.defineProperty(device, 'otafixLink', { get: () => otafixLink(config, files) });
  }

  config.device = config.device.filter(device => device.firmware.some(hasVersions));

  return config;
}

// Firmware title/icon/tooltip fall back to its role's defaults
export const roleValue = (config, firmware, key) => firmware[key] ?? config.role[firmware.role]?.[key] ?? '';

// Notices may reference device fields, e.g. ${otafixLink} (arrays use their first item)
export function renderNotice(config, device, firmware) {
  const notice = t(config.notice?.[firmware.notice] || firmware.notice || '');

  return notice.replaceAll(/\$\{(\w+)\}/g, (_, field) => {
    const value = device[field];
    return (Array.isArray(value) ? value[0] : value) || '';
  });
}

const escapeHtml = (text) => text.replaceAll(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

// Everything formatChangeLog treats specially; text outside of these matches needs no escaping
const changelogTokens = new RegExp([
  /<a\s[^>]*?href=(?<quote>["'])(?<href>https?:\/\/[^"'\s<>]+)\k<quote>[^>]*>/, // link to a http(s) page
  /<(?<tag>\/?(?:a|b|strong|i|em|u|s|code|br))\s*\/?>/, // formatting tag without attributes
  /(?<url>https?:\/\/[-\w@:%.+~#=()?&\/]+)/,
  /#(?<pull>\d+)/,
  /(?<special>[&<>"'])/,
].map(re => re.source).join('|'), 'gi');

// Returns HTML for v-html. Release notes are written by third parties, so only links and the basic
// formatting tags above get through (rebuilt, without their other attributes); the rest is shown as text.
export function formatChangeLog(changelog) {
  let inLink = false;
  const openLink = (url) => `<a target="_blank" href="${escapeHtml(url)}">`;
  const link = (url, text) => inLink ? escapeHtml(text) : `${openLink(url)}${escapeHtml(text)}</a>`;

  return changelog
    .replace(/^Release notes:'/, '')
    .replace(/change log:\r?\n/i, '')
    .replaceAll(/^[-*] /mg, '')
    .replaceAll(changelogTokens, (match, ...args) => {
      const { href, tag, url, pull } = args.at(-1);

      if(href) {
        inLink = true;
        return openLink(href);
      }
      if(tag) {
        const name = tag.toLowerCase();
        if(name === 'a') return '';
        if(name === '/a') inLink = false;
        return `<${name}>`;
      }
      if(url) return link(url, url);
      if(pull) return link(`https://github.com/meshcore-dev/MeshCore/pull/${pull}`, match);

      return escapeHtml(match);
    });
}

export const firmwareUrl = (config, file) => file.name.startsWith('/') ? file.name : `${config.staticPath}/${file.name}`;
