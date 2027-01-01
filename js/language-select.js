// Language button: a native <select> lies invisibly over it, so it works well with touch and keyboard
import { chooseLanguage, language, languages, t } from './i18n.js';

export default {
  name: 'LanguageSelect',
  setup: () => ({ chooseLanguage, language, languages, t }),
  template: `
    <label class="language-select" :title="t('Language')">
      <i>translate</i>
      <span>{{ language.toUpperCase() }}</span>
      <select :value="language" :aria-label="t('Language')" @change="chooseLanguage($event.target.value)">
        <option v-for="(title, name) in languages" :value="name">{{ title }}</option>
      </select>
    </label>
  `,
};
