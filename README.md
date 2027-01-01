## flasher.meshcore.io

Frontend part of the flasher 
- esp32 flashing using esptool.js
- custom nrf52 serial flashing based on adafruit-nrfutil
- serial console

### Sites and configs

`domains.json` maps each domain to its config; `default` is used for any other domain. A regional config extends a common one and lists only its differences
(merge rules are described in `js/config.js`):

| Domain | Config | GDFU releases |
|---|---|---|
| flasher.meshcore.io | `config.json` | `github-gdfu` |
| zephcore.meshcore.dev | `config-zephcore.json` | `github-gdfu` |
| zephcore-sk.meshcore.dev | `config-zephcore-sk.json` | `github-gdfu-sk` |
| zephcore-hu.meshcore.dev | `config-zephcore-hu.json` | `github-gdfu-hu` |

The header logo is the config's `logo` (a file in `img/`). A config's `commands` change the console's autocomplete, on top of the MeshCore commands in `js/commands.js`.

A ZephCore repeater's `migration` is a zip in `firmware/` (from [MCtoZC](https://github.com/recrof/MCtoZC/releases)) that converts a MeshCore repeater's
data and is flashed before ZephCore. Its SoftDevice version must match the board's `erase` file.

Any config can be tried on any domain with `?config=<name>`. Release sources (`github-*`) are defined in the backend.

### Languages

Texts are translated with `t('English text')` from `js/i18n.js`; `lang/<language>.json` maps the English text to its
translation, and anything missing is shown in English. This covers the page, messages, and the tooltips, notices and
warnings of the configs. Role and firmware names, changelogs, console commands and flashing logs stay in English.

The language is the first available of: `?lang=`, the visitor's earlier choice, the config's `language`, the browser's language.

After changing any text, look for missing, unused or broken translations:

```sh
deno run --allow-read tools/check-translations.ts
```

### Local debugging

`tools/dev-server.ts` serves all domains of `domains.json` as `http://<name>.meshcore.local:8080`
and starts the backend from `../MeshCoreGithubHelper`:

```sh
deno run -A tools/dev-server.ts hosts | sudo tee -a /etc/hosts   # once
deno run -A tools/dev-server.ts
```

Browsers offer Web Serial only on https and localhost. To flash from these domains, add their URLs (with the port) to
`chrome://flags/#unsafely-treat-insecure-origin-as-secure`.
