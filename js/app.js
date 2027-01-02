import { reactive, ref, shallowRef, nextTick, watch, computed } from '/lib/vue.min.js';
import { SerialConsole } from '/lib/console.js';
import { firmwareClasses, hasVersions, roleValue, renderNotice, formatChangeLog, firmwareUrl, isBootloader, bootloaderWarning, isMigration, migrationFiles } from './catalog.js';
import { Dfu, downloadFirmware, esp32Address, flashEsp32, flashNrf52, isMergedImage, pickFlashFile, releaseFlasher } from './flash.js';
import { t } from './i18n.js';
import { CONSOLE_PATH, buildPath, parsePath, isSamePage } from './router.js';
import { serialAPI, serialSupported } from './serial.js';
import { isIframe } from './site.js';

export function createSetup(config) {
  return function setup() {
    const consoleEditBox = ref();
    const consoleWindow = ref();
    const deviceFilterText = ref('');
    // device tooltips embed large SVG pictures, so only the hovered one is rendered
    const hoveredDevice = shallowRef(null);
    const displayWelcomeBanner = ref(isIframe && !localStorage.getItem('welcomeBannerDismissed'));

    const snackbar = reactive({ text: '', class: '', icon: '' });

    const selected = reactive({
      device: null,
      firmware: null,
      version: null,
      firmwareClass: null,
      wipe: false,
      // file picked from the Flash button's menu; null = the version's default flash file
      flashFile: null,
    });

    const flashing = reactive({
      supported: serialSupported,
      instance: null,
      active: false,
      percent: 0,
      log: '',
      error: '',
      dfuComplete: false,
      // the file being flashed, for the completion screen
      file: null,
    });

    // nRF52 "Erase Flash": flashes a formatter firmware that wipes the external flash
    const eraser = reactive({ active: false, percent: 0 });

    const serialCon = reactive({
      instance: null,
      opened: false,
      content: '',
      edit: '',
    });

    window.app = { selected, flashing, serialCon };

    const log = {
      clean() { flashing.log = '' },
      write(data) { flashing.log += data },
      writeLine(data) { flashing.log += data + '\n' },
    };

    const webSerialUnsupported = computed(() => t("Your browser doesn't support Web Serial API. Please use Chrome or Edge on Desktop"));

    // --- catalog views ---

    const fwValue = (firmware, key) => roleValue(config, firmware, key);
    const currentVersion = computed(() => selected.firmware?.version[selected.version] ?? null);
    const notice = computed(() => selected.firmware ? renderNotice(config, selected.device, selected.firmware) : '');

    const devices = computed(() => {
      const filter = deviceFilterText.value.toLowerCase();
      return config.device
        .toSorted((a, b) => a.name.localeCompare(b.name))
        .filter(d => d.name.toLowerCase().includes(filter));
    });

    const deviceFirmwareByClass = computed(() => {
      if(!selected.device) return {};
      const groups = {};
      for(const fw of selected.device.firmware) {
        if(!hasVersions(fw)) continue;
        if(selected.firmwareClass && fw.class !== selected.firmwareClass) continue;
        (groups[fw.class || 'other'] ??= []).push(fw);
      }
      // known classes first, in their defined order
      const order = [...Object.keys(firmwareClasses), ...Object.keys(groups)];
      return Object.fromEntries([...new Set(order)].filter(cls => groups[cls]).map(cls => [cls, groups[cls]]));
    });

    // Warning shown with a bootloader's or migration's files, or ''
    const fileWarning = (file) =>
      isMigration(file) ? t(config.migration.warning) :
      isBootloader(file) && selected.firmware ? bootloaderWarning(config, selected.firmware, selected.version, file.bootloader) : '';

    // [{ source, warning, files }] in first-seen order, for the labelled sections of the Download and Flash menus
    const groupBySource = (files) => {
      const groups = new Map();
      for(const file of files) {
        if(!groups.has(file.source)) groups.set(file.source, { source: file.source, warning: fileWarning(file), files: [] });
        groups.get(file.source).files.push(file);
      }
      return [...groups.values()];
    };

    const downloads = computed(() => {
      const { device } = selected;
      if(!currentVersion.value || currentVersion.value.customFile) return [];
      const toLink = (file) => ({ ...file, href: firmwareUrl(config, file) });
      const files = currentVersion.value.files.map(toLink);
      if(device.type === 'nrf52') {
        if(device.erase) {
          const eraseUf2 = device.erase.replace('.zip', '.uf2');
          files.push({ title: eraseUf2, source: t('Flash Eraser'), href: `${config.staticPath}/${eraseUf2}` });
        }
        files.push(...migrationFiles(config, selected.firmware).map(toLink), ...(selected.firmware.bootloaders ?? []).map(toLink));
      }
      return groupBySource(files);
    });

    // nRF52 zips offered in the Flash button's menu: the version's DFU packages, the migration and the firmware's bootloaders
    const flashChoices = computed(() => {
      const { device } = selected;
      if(device?.type !== 'nrf52' || !currentVersion.value) return [];
      return groupBySource([
        ...currentVersion.value.files.filter(f => f.title?.endsWith('.zip')),
        ...migrationFiles(config, selected.firmware),
        ...(selected.firmware.bootloaders ?? []).filter(f => f.type === 'flash'),
      ]);
    });

    const flashFile = computed(() =>
      selected.flashFile ?? (currentVersion.value && pickFlashFile(currentVersion.value.files, {
        esp32: selected.device.type === 'esp32',
        wipe: selected.wipe,
      }))
    );

    // "Erase device" applies to one choice only: any change of device, firmware, version or file unticks it.
    // Synchronous, so code that changes the selection can tick it again right after (merged custom files).
    watch(() => [selected.firmware, selected.version], () => { selected.flashFile = null }, { flush: 'sync' });
    watch(() => [selected.device, selected.firmware, selected.version, selected.flashFile], () => { selected.wipe = false }, { flush: 'sync' });

    const selectFlashFile = (file) => { selected.flashFile = file };

    // Menus open below their button, from its left edge; slide one sideways so it stays inside the viewport
    // (the Download button sits on the right on wide screens, on the left once the row wraps on phones)
    const fitMenu = (ev) => {
      const menu = document.querySelector(ev.currentTarget.dataset.ui);
      if(!menu) return;
      const margin = 8;
      const anchor = menu.offsetParent?.getBoundingClientRect().left ?? 0;
      // offsetWidth ignores the opening animation's scale transform
      const width = menu.offsetWidth;
      let shift = Math.min(0, innerWidth - margin - width - anchor);
      shift = Math.max(shift, margin - anchor);
      menu.style.left = `${shift}px`;
    };

    const flashFileLoad = (ev) => {
      const file = ev.target.files[0];
      ev.target.value = ''; // allow picking the same file again
      if(!file) return;

      selected.flashFile = { type: 'flash', title: file.name, file };
      if(isMergedImage(file.name)) {
        alert(t('You selected a file that ends with "merged.bin". This will erase your flash! Proceed with caution. If you want just to update your firmware, please use non-merged bin.'));
        selected.wipe = true;
      }
    };

    // --- navigation ---

    const selectFirmware = (firmware) => {
      selected.firmware = firmware;
      selected.version = firmware && Object.keys(firmware.version).find(v => firmware.version[v].files.length > 0);
    };

    const applySelection = ({ device, firmware, version, firmwareClass }) => {
      selected.device = device;
      selected.firmwareClass = firmwareClass;
      selectFirmware(firmware);
      if(version) selected.version = version;
    };

    const stepBack = () => {
      if(selected.firmware) {
        // custom files have no role screen to go back to
        if(currentVersion.value?.customFile) selected.device = null;
        selectFirmware(null);
        return;
      }
      selected.device = null;
      selected.firmwareClass = null;
    };

    let flashAttempt = 0;

    const resetFlashing = async () => {
      flashAttempt++;
      await releaseFlasher(flashing.instance);
      Object.assign(flashing, { instance: null, active: false, percent: 0, log: '', error: '', dfuComplete: false, file: null });
    };

    const retry = resetFlashing;

    // after a bootloader or migration package the device has no firmware: go back with the version's default file selected
    const flashFirmwareNext = async () => {
      selected.flashFile = null;
      await resetFlashing();
    };
    const close = () => location.reload();

    // --- URL sync ---

    const currentPath = computed(() => {
      if(serialCon.opened) return CONSOLE_PATH;
      // a local file can't be linked to
      if(currentVersion.value?.customFile) return '/';
      return buildPath(config, selected);
    });

    // keeps ?config= and ?iframe= across navigation
    const setLocation = (path, replace) => history[replace ? 'replaceState' : 'pushState'](null, '', path + location.search);

    watch(currentPath, (path) => {
      if(location.pathname === path) return;
      setLocation(path, isSamePage(location.pathname, path));
    });

    // restores the selection from the URL, then normalizes the URL in place (e.g. adds the default version)
    const applyLocation = () => {
      applySelection(parsePath(config, location.pathname));
      setLocation(currentPath.value, true);
    };

    window.addEventListener('popstate', () => {
      flashAttempt++;
      if(serialCon.opened) closeSerialCon();
      flashing.active = false;
      flashing.log = '';
      flashing.error = '';
      applyLocation();
    });

    applyLocation();

    // --- serial console ---

    const openSerialGUI = () => {
      window.open('https://config.meshcore.io', 'meshcore_config', 'directories=no,titlebar=no,toolbar=no,location=no,status=no,menubar=no,scrollbars=no,resizable=no,width=1000,height=800');
    };

    const openSerialCon = async () => {
      const serialConsole = serialCon.instance = new SerialConsole(await serialAPI.requestPort());

      serialCon.content =
        '-------------------------------------------------------------------------\n' +
        'Welcome to MeshCore serial console.\n' +
        'Click on the cursor to get all supported commands.\n' +
        '-------------------------------------------------------------------------\n\n';

      serialConsole.onOutput = (text) => { serialCon.content += text };
      serialConsole.connect();
      serialCon.opened = true;
      await nextTick();
      consoleEditBox.value.focus();
    };

    const closeSerialCon = async () => {
      serialCon.opened = false;
      await serialCon.instance.disconnect();
    };

    const sendCommand = async (text) => {
      const consoleEl = consoleWindow.value;
      serialCon.edit = '';
      await serialCon.instance.sendCommand(text);
      setTimeout(() => consoleEl.scrollTop = consoleEl.scrollHeight, 100);
    };

    const showMessage = (text, icon = '', displayMs = 2000) => {
      Object.assign(snackbar, { class: 'active', text, icon });
      setTimeout(() => Object.assign(snackbar, { class: '', text: '', icon: '' }), displayMs);
    };

    const consoleMouseUp = () => {
      const selection = window.getSelection().toString();
      if(selection.length) {
        navigator.clipboard.writeText(selection);
        showMessage(t('text copied to clipboard'));
      }
      consoleEditBox.value.focus();
    };

    // --- flashing ---

    const dfuMode = async () => {
      await Dfu.forceDfuMode(await serialAPI.requestPort({}));
      flashing.dfuComplete = true;
    };

    const customFirmwareLoad = (ev) => {
      const file = ev.target.files[0];
      selected.device = {
        name: t('Custom device'),
        type: file.name.endsWith('.bin') ? 'esp32' : 'nrf52',
      };

      selected.firmware = {
        icon: 'unknown_document',
        title: file.name,
        version: {
          [file.name]: { customFile: true, files: [{ type: 'flash', title: file.name, file }] },
        },
      };
      selected.version = file.name;

      // after the selection: changing it unticks "Erase device"
      if(isMergedImage(file.name)) {
        alert(t('You selected a file that ends with "merged.bin". This will erase your flash! Proceed with caution. If you want just to update your firmware, please use non-merged bin.'));
        selected.wipe = true;
      }
    };

    const nrfErase = async () => {
      const { device } = selected;
      if(!(device.type === 'nrf52' && device.erase)) {
        console.error('nRF erase called for non-nrf device or device.erase is not defined');
        return;
      }

      // before the download: browsers refuse to show the port picker once ~5 s have passed since the click
      const attempt = ++flashAttempt;
      const dfu = new Dfu(await serialAPI.requestPort({}));
      if(attempt !== flashAttempt) return;
      eraser.active = true;

      let data;
      try {
        data = await downloadFirmware(`${config.staticPath}/${device.erase}`);
      }
      catch(e) {
        eraser.active = false;
        if(attempt === flashAttempt) alert(e.message);
        return;
      }
      if(attempt !== flashAttempt) {
        eraser.active = false;
        return;
      }

      try {
        await flashNrf52(dfu, data, (progress) => { eraser.percent = progress });
        eraser.active = false;
        flashing.dfuComplete = false;
        setTimeout(() => alert(t('Device erase firmware has been flashed and flash has been erased.\nYou can flash MeshCore now.')), 200);
      }
      catch(e) {
        alert(`${e.message}\n${t('Did you put the device into DFU mode before attempting erasing?')}`);
        eraser.active = false;
        eraser.percent = 0;
      }
    };

    const flashDevice = async () => {
      const esp32 = selected.device.type === 'esp32';
      const file = flashFile.value;
      if(!file) {
        alert(t('Cannot find configuration for flash file! please report this to Discord.'));
        return;
      }

      // a full erase also removes the bootloader and partition table, which only a merged image (written at 0) restores
      const address = esp32 ? esp32Address(file) : 0;
      const eraseAll = selected.wipe;
      if(esp32 && eraseAll && address !== 0) {
        alert(t(
          '"Erase device" needs a full image (a file ending with "-merged.bin"), but {file} is an app-only update. Erasing would leave the device unable to boot.\nUntick "Erase device" to update with this file, or choose a merged file.',
          { file: file.title },
        ));
        return;
      }

      // before the download: browsers refuse to show the port picker once ~5 s have passed since the click
      const attempt = ++flashAttempt;
      const port = await serialAPI.requestPort({});
      if(attempt !== flashAttempt) return;
      const onProgress = (percent) => { if(attempt === flashAttempt) flashing.percent = percent };
      flashing.file = file;
      flashing.percent = 0;   // may still be 100 from an earlier flash that was left with Back
      flashing.active = true;

      try {
        const data = file.file ?? await downloadFirmware(firmwareUrl(config, file));
        if(attempt !== flashAttempt) return;
        if(esp32) {
          await flashEsp32(port, data, {
            address,
            eraseAll,
            terminal: log,
            onProgress,
            onLoader: (loader) => { flashing.instance = loader },
          });
        }
        else {
          const dfu = flashing.instance = new Dfu(port);
          await flashNrf52(dfu, data, onProgress, (text) => log.writeLine(text));
        }
      }
      catch(e) {
        if(attempt === flashAttempt) flashing.error = e.message;
      }
    };

    return {
      config, isIframe, firmwareClasses, webSerialUnsupported, t,
      displayWelcomeBanner, dismissWelcomeBanner() {
        localStorage.setItem('welcomeBannerDismissed', '1');
        displayWelcomeBanner.value = false;
      },
      snackbar,
      selected, flashing, eraser, serialCon,
      deviceFilterText, hoveredDevice, devices, deviceFirmwareByClass,
      currentVersion, notice, downloads, fwValue, formatChangeLog, flashChoices, flashFile, selectFlashFile, flashFileLoad,
      isBootloader, isMigration, fileWarning, flashFirmwareNext, fitMenu,
      selectFirmware, stepBack, retry, close,
      consoleEditBox, consoleWindow, consoleMouseUp, openSerialCon, closeSerialCon, sendCommand, openSerialGUI,
      dfuMode, nrfErase, flashDevice, customFirmwareLoad,
    };
  };
}
