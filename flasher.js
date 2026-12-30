import "/lib/beer.min.js";
import { createApp } from "/lib/vue.min.js";
import ReadMore from '/lib/overflow.vue.js';
import { createSetup } from '/js/app.js';
import { loadCatalog } from '/js/catalog.js';
import { initLanguage } from '/js/i18n.js';
import LanguageSelect from '/js/language-select.js';

const config = await loadCatalog();
await initLanguage(config.language);

createApp({
  setup: createSetup(config),
  components: { ReadMore, LanguageSelect },
}).mount('#app');
