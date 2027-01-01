// Compares lang/*.json with the texts used in the page, the scripts and the configs:
//   deno run --allow-read tools/check-translations.ts
// Reports missing and unused translations, and ones whose placeholders, tags or links differ from the English text.
const root = new URL('..', import.meta.url);
const read = (path: string) => Deno.readTextFileSync(new URL(path, root));
const list = (dir: string, re: RegExp) => [...Deno.readDirSync(new URL(dir, root))].map(entry => entry.name).filter(name => re.test(name)).sort();

const used = new Set<string>();
const unescape = (text: string) => text.replaceAll(/\\(.)/g, (_, char) => char === 'n' ? '\n' : char);
const collect = (source: string, re: RegExp) => {
  for(const match of source.matchAll(re)) used.add(unescape(match.groups!.text));
};

// t('text') calls with a literal text
const call = /\bt\(\s*(?<quote>['"])(?<text>(?:\\.|(?!\k<quote>).)+)\k<quote>/g;
collect(read('index.html'), call);
// (the comment lines of i18n.js contain examples)
for(const file of list('js/', /\.js$/)) collect(read(`js/${file}`).replaceAll(/^\s*\/\/.*$/gm, ''), call);

// firmwareClasses in catalog.js are translated when shown
const classes = read('js/catalog.js').match(/firmwareClasses = \{.*?\n\};/s)![0];
collect(classes, /(?:title|tooltip): '(?<text>(?:\\.|[^'])+)'/g);

// configs: tooltips, notices and warnings. Names of roles and firmwares stay in English
for(const file of list('.', /^config.*\.json$/)) {
  const config = JSON.parse(read(file));
  const firmwares = Array.isArray(config.device) ? config.device.flatMap((device: { firmware: unknown }) => device.firmware) : [];
  const texts = [
    ...Object.values(config.notice ?? {}),
    ...[...Object.values(config.role ?? {}), ...firmwares].map(item => (item as { tooltip?: string }).tooltip),
    ...firmwares.map((firmware: { notice?: string }) => config.notice?.[firmware.notice!] ? '' : firmware.notice),
    ...Object.values(config.bootloaderSource ?? {}).map(source => (source as { warning?: { text: string } }).warning?.text),
  ];
  texts.push(config.migration?.warning);
  for(const text of texts) if(text) used.add(text as string);
}

const markup = (text: string) => (text.match(/\$?\{\w+\}|<[^>]+>/g) ?? []).sort().join(' ');
let problems = 0;
const report = (file: string, problem: string, text: string) => {
  problems++;
  console.log(`${file}: ${problem}: ${JSON.stringify(text)}`);
};

for(const file of list('lang/', /\.json$/)) {
  const messages: Record<string, string> = JSON.parse(read(`lang/${file}`));
  for(const text of used) if(!messages[text]) report(file, 'missing', text);
  for(const [text, translation] of Object.entries(messages)) {
    if(!used.has(text)) report(file, 'unused', text);
    else if(markup(text) !== markup(translation)) report(file, 'different placeholders or tags', text);
  }
}
console.log(`${used.size} texts, ${problems} problems`);
Deno.exit(problems ? 1 : 0);
