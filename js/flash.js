// Flashing backends: esptool.js for ESP32, adafruit-nrfutil style serial DFU for nRF52
import { Dfu } from '/lib/dfu.js';
import { ESPLoader, Transport, HardReset } from '/lib/esp32.js';
import { t } from './i18n.js';
import { delay } from './util.js';
import { serialAPI } from './serial.js';

// ESP32 app partition; merged images (bootloader + partitions + app) start at 0
const ESP32_APP_ADDRESS = 0x10000;

export async function downloadFirmware(url) {
  console.log(`downloading: ${url}`);
  const res = await fetch(url);
  if(!res.ok) {
    throw new Error(t('Could not download the firmware file from the server, reported: HTTP {status}.\nPlease try again.', { status: res.status }));
  }

  return await res.blob();
}

export const isMergedImage = (filename) => /-merged\.bin$/.test(filename);

export function esp32Address(file) {
  return file.type === 'flash-wipe' || isMergedImage(file.title ?? file.file?.name ?? '') ? 0 : ESP32_APP_ADDRESS;
}

// Picks the file to flash from a version's files (custom uploads carry the File object itself)
export function pickFlashFile(files, { esp32, wipe }) {
  const flashFiles = files.filter(f => f.type.startsWith('flash'));
  if(esp32) {
    const preferred = flashFiles.find(f => f.type === (wipe ? 'flash-wipe' : 'flash-update'));
    if(preferred) return preferred;
  }

  return flashFiles[0];
}

async function pulseRts(transport) {
  await transport.setRTS(true);
  await delay(100);
  await transport.setRTS(false);
}

// onLoader receives the ESPLoader as soon as it exists, so the caller can release the port later
export async function flashEsp32(port, data, { address, eraseAll, terminal, onProgress, onLoader }) {
  const transport = new Transport(port, true);
  const options = {
    transport,
    terminal,
    compress: true,
    eraseAll,
    flashSize: 'keep',
    flashMode: 'keep',
    flashFreq: 'keep',
    baudrate: 115200,
    romBaudrate: 115200,
    enableTracing: false,
    fileArray: [{ data: new Uint8Array(await data.arrayBuffer()), address }],
    reportProgress: (_, written, total) => onProgress((written / total) * 100),
  };

  const loader = new ESPLoader(options);
  loader.hr = new HardReset(transport);
  onLoader?.(loader);

  try {
    await loader.main();
    await loader.flashId();
  }
  catch(e) {
    console.error(e);
    throw new Error(t('Failed to initialize. Did you place the device into firmware download mode? Detail: {error}', { error: e }));
  }

  try {
    await loader.writeFlash(options);
    await delay(100);
    await loader.after('hard_reset');
    await delay(100);
  }
  catch(e) {
    console.error(e);
    throw new Error(t('ESP32 flashing failed: {error}', { error: e }));
  }
  finally {
    await pulseRts(transport);
    await transport.disconnect();
  }
}

// After a SoftDevice/bootloader update the device resets; find it again once it is back in DFU mode
// (same USB ids as before, the bootloader enumerates with different ids than the app)
async function reconnectDfuPort(oldPort, timeoutMs = 15000) {
  const { usbVendorId, usbProductId } = oldPort.getInfo();
  const deadline = Date.now() + timeoutMs;
  while(Date.now() < deadline) {
    const ports = await serialAPI.getPorts();
    const port = ports.find(p => {
      const info = p.getInfo();
      return info.usbVendorId === usbVendorId && info.usbProductId === usbProductId && !p.readable;
    });
    if(port) return port;
    await delay(500);
  }
  throw new Error(t('Device did not come back in DFU mode. Put it into DFU mode again and flash the remaining firmware separately.'));
}

export async function flashNrf52(dfu, data, onProgress, onStatus) {
  try {
    await dfu.dfuUpdate(data, onProgress, { onStatus, reconnect: reconnectDfuPort });
  }
  catch(e) {
    console.error(e);
    throw new Error(t('nRF flashing failed: {error}. Please reset the device and try again.', { error: e }));
  }
}

// Resets / closes whatever a previous flashing attempt left open
export async function releaseFlasher(instance) {
  try {
    if(instance instanceof ESPLoader) {
      await instance.hr.reset();
      await instance.transport.disconnect();
    }
    else if(instance instanceof Dfu) {
      await instance.close();
    }
  }
  catch(e) {
    console.error(e);
  }
}

export { Dfu };
