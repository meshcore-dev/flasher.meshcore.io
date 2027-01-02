// Flashing backends: esptool.js for ESP32, adafruit-nrfutil style serial DFU for nRF52
import { Dfu } from '/lib/dfu.js';
import { ESPLoader, Transport, HardReset } from '/lib/esp32.js';
import { t } from './i18n.js';
import { delay } from './util.js';
import { serialAPI } from './serial.js';

// ESP32 app partition; merged images (bootloader + partitions + app) start at 0
const ESP32_APP_ADDRESS = 0x10000;
const PARTITION_TABLE_ADDRESS = 0x8000;
const PARTITION_TABLE_SIZE = 0xC00;
const USE_MERGED_IMAGE = 'Nothing was written. Use the "-merged.bin" image with "Erase device" instead. ' +
  'That erases the identity and settings, so back them up first.';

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

// Refuses an app-only image that the device cannot take. An OTA update leaves the bootloader pointing at the second
// app slot, so an app written to the first one would never start. Returns the image that selects the first slot again
// (boot_app0.bin of the Arduino core, also part of the merged images), or null if the device has no OTA slots.
async function firstSlotSelector(loader, appAddress, appSize) {
  let table;
  try {
    table = await loader.readFlash(PARTITION_TABLE_ADDRESS, PARTITION_TABLE_SIZE);
  }
  catch(e) {
    throw new Error(`Cannot read the partition table of the device, nothing was written. Please try again. Detail: ${e}`);
  }

  const view = new DataView(table.buffer, table.byteOffset, table.byteLength);
  let otaData = null;
  let app = null;
  let hasOtaSlots = false;
  const corruptTable = () => new Error(`The partition table is corrupt. ${USE_MERGED_IMAGE}`);

  if(table.length !== PARTITION_TABLE_SIZE) throw corruptTable();

  // ZephCore can have code here instead. A later partition entry or checksum
  // marker still identifies a table whose first entry was damaged.
  if(view.getUint16(0, true) !== 0x50AA) {
    for(let entry = 0; entry < table.length; entry += 32) {
      const magic = view.getUint16(entry, true);
      if(magic === 0x50AA || magic === 0xEBEB) throw corruptTable();
    }
    return null;
  }

  // 32-byte entries: magic, type, subtype, offset, size, ...
  for(let entry = 0; entry < table.length; entry += 32) {
    const magic = view.getUint16(entry, true);
    if(magic === 0xEBEB) {
      // MD5 of the entries before this one, as the bootloader checks it; the chip computes it from its flash
      const stored = Array.from(table.subarray(entry + 16, entry + 32), byte => byte.toString(16).padStart(2, '0')).join('');
      if(await loader.flashMd5sum(PARTITION_TABLE_ADDRESS, entry) !== stored) throw corruptTable();
      break;
    }
    if(table.subarray(entry).every(byte => byte === 0xFF)) break;
    if(magic !== 0x50AA) throw corruptTable();
    const type = view.getUint16(entry + 2);
    const address = view.getUint32(entry + 4, true);
    const size = view.getUint32(entry + 8, true);
    if(type === 0x0100) otaData = { address, size };
    if(type >= 0x0010 && type <= 0x001F) hasOtaSlots = true;
    if(address === appAddress) app = { type, size };
  }

  // the first OTA slot, or the factory app of a layout without OTA slots
  if(!(app?.type === 0x0010 || (app?.type === 0x0000 && !hasOtaSlots))) {
    throw new Error(`The partition table of the device has no app slot for this update. ${USE_MERGED_IMAGE}`);
  }
  if(appSize > app.size) {
    throw new Error(`The firmware (${appSize} bytes) is bigger than the app slot of the device (${app.size} bytes). ${USE_MERGED_IMAGE}`);
  }
  if(!otaData || !hasOtaSlots) return null;

  const data = new Uint8Array(otaData.size).fill(0xFF);
  data.set([1, 0, 0, 0]); // sequence number 1 = first slot
  data.set([0x9A, 0x98, 0x43, 0x47], 28); // its CRC32
  return { data, address: otaData.address };
}

// onLoader receives the ESPLoader as soon as it exists, so the caller can release the port later
export async function flashEsp32(port, data, { address, eraseAll, terminal, onProgress, onLoader }) {
  const firmware = new Uint8Array(await data.arrayBuffer());
  if(!firmware.length) throw new Error('The firmware file is empty. Nothing was written.');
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
    fileArray: [{ data: firmware, address }],
    // only the first file (the firmware); 100 % means "safe to unplug", so it is reported once everything is written
    reportProgress: (index, written, total) => { if(index === 0) onProgress(Math.min(99, (written / total) * 100)) },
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
    if(address === ESP32_APP_ADDRESS) {
      const selector = await firstSlotSelector(loader, address, options.fileArray[0].data.length);
      if(selector) options.fileArray.push(selector);
    }
    await loader.writeFlash(options);
    onProgress(100);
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
