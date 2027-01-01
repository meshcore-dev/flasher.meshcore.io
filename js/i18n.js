// Translations. The English text is the key: t('Close') returns its translation from /lang/<language>.json,
// or the English text when there is none. {name} in a text is replaced with params.name.
// To add a language, list it here and create its file; tools/check-translations.ts finds what is missing.
import { ref, shallowRef } from '../lib/vue.min.js';
import { fetchJson } from './util.js';

export const languages = {
  en: 'English',
  cs: 'Čeština',
  de: 'Deutsch',
  es: 'Español',
  fr: 'Français',
  hu: 'Magyar',
  pl: 'Polski',
  pt: 'Português',
  sk: 'Slovenčina',
};

const STORAGE_KEY = 'language';
export const language = ref('en');
const messages = shallowRef({});

export function t(text, params = {}) {
  return (messages.value[text] ?? text)
    .replaceAll(/\{(\w+)\}/g, (match, name) => Object.hasOwn(params, name) ? params[name] : match);
}

const isSupported = (name) => Object.hasOwn(languages, name ?? '');

// storage may be blocked by the browser, which must not stop the page from working
function savedLanguage() {
  try { return localStorage.getItem(STORAGE_KEY) }
  catch { return null }
}

async function loadLanguage(name) {
  let loaded = {};
  if(name !== 'en') {
    try {
      loaded = await fetchJson(`/lang/${name}.json`);
    }
    catch(e) {
      console.warn(`cannot load language ${name}`, e);
      name = 'en';
    }
  }
  messages.value = loaded;
  language.value = name;
  document.documentElement.lang = name;
}

// ?lang=, then the visitor's earlier choice, then the site's language (from its config), then the browser's
export async function initLanguage(siteLanguage) {
  const candidates = [
    new URLSearchParams(location.search).get('lang'),
    savedLanguage(),
    siteLanguage,
    ...navigator.languages.map(name => name.split('-')[0]),
  ];
  await loadLanguage(candidates.find(isSupported) ?? 'en');
}

export async function chooseLanguage(name) {
  try { localStorage.setItem(STORAGE_KEY, name) }
  catch { /* the choice lasts until the page is closed */ }

  // ?lang= would win over the choice after a reload
  const url = new URL(location.href);
  if(url.searchParams.has('lang')) {
    url.searchParams.delete('lang');
    history.replaceState(history.state, '', url);
  }
  await loadLanguage(name);
}
