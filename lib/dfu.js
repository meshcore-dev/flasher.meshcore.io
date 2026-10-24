// Legacy Nordic serial DFU (HCI/SLIP), as spoken by the Adafruit nRF52 bootloader.
// Port of adafruit-nrfutil (nordicsemi/dfu/dfu.py + dfu_transport_serial.py) to Web Serial.
import * as zip from "./zip.min.js";

// --- Timing (seconds, from dfu_transport_serial.py) ---
const DFU_TOUCH_BAUD = 1200;
const DFU_BAUD = 115200;
const SERIAL_PORT_OPEN_WAIT_TIME = 0.1;
const TOUCH_RESET_WAIT_TIME = 1.5;

const ACK_TIMEOUT = 5.0;          // per attempt; START waits for page erase before ACKing on some bootloaders
const SEND_ATTEMPTS = 3;
const FLASH_PAGE_SIZE = 4096;
const FLASH_PAGE_ERASE_TIME = 0.0897; // nRF52840 max erase time
const FLASH_WORD_WRITE_TIME = 0.000100; // nRF52840 max write time
const FLASH_PAGE_WRITE_TIME = (FLASH_PAGE_SIZE / 4) * FLASH_WORD_WRITE_TIME;
const DFU_PACKET_MAX_SIZE = 512;
const FRAMES_PER_PAGE = FLASH_PAGE_SIZE / DFU_PACKET_MAX_SIZE;

// --- HCI / DFU protocol ---
const DATA_INTEGRITY_CHECK_PRESENT = 1;
const RELIABLE_PACKET = 1;
const HCI_PACKET_TYPE = 14;

const DFU_INIT_PACKET = 1;
const DFU_START_PACKET = 3;
const DFU_DATA_PACKET = 4;
const DFU_STOP_DATA_PACKET = 5;

const SLIP_END = 0xC0;
const SLIP_ESC = 0xDB;
const SLIP_ESC_END = 0xDC;
const SLIP_ESC_ESC = 0xDD;

// Image types (nordicsemi/dfu/model.py HexType). Order = flashing order used by nrfutil.
export const DfuMode = Object.freeze({
  SOFTDEVICE: 1,
  BOOTLOADER: 2,
  SD_BL: 3,
  APPLICATION: 4,
});

const IMAGE_ORDER = [
  ['softdevice_bootloader', DfuMode.SD_BL, 'SoftDevice + bootloader'],
  ['softdevice', DfuMode.SOFTDEVICE, 'SoftDevice'],
  ['bootloader', DfuMode.BOOTLOADER, 'bootloader'],
  ['application', DfuMode.APPLICATION, 'application'],
];

// --- Helpers ---

const sleep = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

function u32le(...values) {
  const out = new Uint8Array(values.length * 4);
  const view = new DataView(out.buffer);
  values.forEach((v, i) => view.setUint32(i * 4, v, true));
  return out;
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

// CRC-16/CCITT-FALSE as in nordicsemi/dfu/crc16.py
export function calcCrc16(data, crc = 0xFFFF) {
  for (let i = 0; i < data.length; i++) {
    crc = ((crc >> 8) & 0x00FF) | ((crc << 8) & 0xFF00);
    crc ^= data[i];
    crc ^= (crc & 0x00FF) >> 4;
    crc ^= (crc << 12) & 0xFFFF;
    crc ^= (crc & 0x00FF) << 5;
    crc &= 0xFFFF;
  }
  return crc;
}

function slipEncode(data) {
  const out = new Uint8Array(data.length * 2 + 2);
  let n = 0;
  out[n++] = SLIP_END;
  for (const byte of data) {
    if (byte === SLIP_END) {
      out[n++] = SLIP_ESC;
      out[n++] = SLIP_ESC_END;
    } else if (byte === SLIP_ESC) {
      out[n++] = SLIP_ESC;
      out[n++] = SLIP_ESC_ESC;
    } else {
      out[n++] = byte;
    }
  }
  out[n++] = SLIP_END;
  return out.subarray(0, n);
}

function slipDecode(data) {
  const out = [];
  for (let i = 0; i < data.length; i++) {
    if (data[i] !== SLIP_ESC) {
      out.push(data[i]);
      continue;
    }
    const next = data[++i];
    if (next === SLIP_ESC_END) out.push(SLIP_END);
    else if (next === SLIP_ESC_ESC) out.push(SLIP_ESC);
    else throw new Error(`Invalid SLIP escape sequence: 0xDB followed by ${next?.toString(16) ?? 'end of frame'}`);
  }
  return out;
}

// Builds a reliable HCI packet (4-byte header + payload + CRC16), SLIP framed
export function encodeHciPacket(seq, payload) {
  const len = payload.length;
  const raw = new Uint8Array(4 + len + 2);
  raw[0] = seq | (((seq + 1) % 8) << 3) | (DATA_INTEGRITY_CHECK_PRESENT << 6) | (RELIABLE_PACKET << 7);
  raw[1] = HCI_PACKET_TYPE | ((len & 0x000F) << 4);
  raw[2] = (len & 0x0FF0) >> 4;
  raw[3] = (~(raw[0] + raw[1] + raw[2]) + 1) & 0xFF;
  raw.set(payload, 4);
  const crc = calcCrc16(raw.subarray(0, 4 + len));
  raw[4 + len] = crc & 0xFF;
  raw[5 + len] = crc >> 8;
  return slipEncode(raw);
}

// Reads a legacy (pre-SDK12) DFU zip and returns the images to flash, in flashing order
export async function readDfuPackage(zipFile) {
  const reader = new zip.ZipReader(new zip.BlobReader(zipFile));
  try {
    const entries = await reader.getEntries();
    const decoder = new TextDecoder();
    // match on basename, some tools put files in a subfolder
    const byName = new Map(entries.map(e => [decoder.decode(e.rawFilename).split('/').pop(), e]));

    const manifestEntry = byName.get('manifest.json');
    if (!manifestEntry) {
      throw new Error("manifest.json not found in the ZIP file. Is this an nRF52 DFU package?");
    }
    const manifest = JSON.parse(await manifestEntry.getData(new zip.TextWriter()))?.manifest;
    if (!manifest) {
      throw new Error("manifest.json has no 'manifest' section.");
    }

    const read = async (name) => {
      const entry = byName.get(name);
      if (!entry) throw new Error(`${name} referenced by manifest.json not found in the ZIP file.`);
      return entry.getData(new zip.Uint8ArrayWriter());
    };

    const images = [];
    for (const [key, mode, label] of IMAGE_ORDER) {
      const info = manifest[key];
      if (!info) continue;
      if (!info.bin_file || !info.dat_file) {
        throw new Error(`Manifest entry '${key}' is missing bin_file or dat_file.`);
      }

      const firmware = await read(info.bin_file);
      const initPacket = await read(info.dat_file);
      const sizes = { softdevice: 0, bootloader: 0, application: 0 };

      if (mode === DfuMode.SD_BL) {
        sizes.softdevice = info.sd_size;
        sizes.bootloader = info.bl_size;
        if (!Number.isInteger(info.sd_size) || !Number.isInteger(info.bl_size) || info.sd_size + info.bl_size !== firmware.length) {
          throw new Error(
            `SoftDevice (${info.sd_size}) + bootloader (${info.bl_size}) size does not match ` +
            `the firmware file size (${firmware.length} bytes).`
          );
        }
      }
      else if (mode === DfuMode.SOFTDEVICE) sizes.softdevice = firmware.length;
      else if (mode === DfuMode.BOOTLOADER) sizes.bootloader = firmware.length;
      else sizes.application = firmware.length;

      images.push({ key, mode, label, firmware, initPacket, sizes });
    }

    if (!images.length) {
      throw new Error("manifest.json contains no application, bootloader or SoftDevice image.");
    }
    return images;
  }
  finally {
    await reader.close();
  }
}

// --- Main DFU class ---

export class Dfu {
  /**
   * @param {SerialPort} port - Web Serial (or WebUSB polyfill) port, not yet opened.
   */
  constructor(port) {
    this.port = port;
    this.transferInProgress = false;
    this.seq = 0;
    this.reader = null;
    this.writer = null;
    this.pendingRead = null;
    this.rx = [];
  }

  // 1200 baud "touch": makes the running firmware reboot into the bootloader. THANKS Liam!!!
  static async forceDfuMode(port) {
    await port.open({ baudRate: DFU_TOUCH_BAUD });

    // DTR needs to be deasserted to enter DFU mode. This usually happens
    // when the port is closed, except in Firefox on Linux. Firefox on Linux
    // explicitly disables this behavior, so we have to do it ourselves.
    try {
      await port.setSignals({ dataTerminalReady: false });
    }
    catch (error) {
      // ignore any errors here, just in case
      console.debug("Ignoring DTR touch error:", error);
    }

    await sleep(SERIAL_PORT_OPEN_WAIT_TIME);

    // Close port. Deasserting DTR earlier should probably cause the device
    // to reset and enter DFU mode, causing the port to be closed, so this
    // will probably just throw an error. But let's close the port anyway, just
    // in case.
    try {
      await port.close();
    }
    catch (error) {
      console.debug("Ignoring DFU port close error:", error);
    }

    await sleep(TOUCH_RESET_WAIT_TIME);
  }

  // --- transport ---

  async open() {
    await this.port.open({ baudRate: DFU_BAUD });
    await sleep(SERIAL_PORT_OPEN_WAIT_TIME);
    this.reader = this.port.readable.getReader();
    this.writer = this.port.writable.getWriter();
    this.pendingRead = null;
    this.rx = [];
    this.seq = 0;
  }

  // Releases the streams and closes the port; safe to call repeatedly and after errors
  async close() {
    if (this.reader) {
      try { await this.reader.cancel(); } catch (e) { console.debug('DFU: cancel reader:', e); }
      try { this.reader.releaseLock(); } catch (e) { console.debug('DFU: release reader:', e); }
    }
    if (this.writer) {
      try { this.writer.releaseLock(); } catch (e) { console.debug('DFU: release writer:', e); }
    }
    this.reader = this.writer = this.pendingRead = null;
    try {
      if (this.port?.readable || this.port?.writable) await this.port.close();
    } catch (e) {
      console.debug('DFU: close port:', e);
    }
  }

  // Next complete, non-empty SLIP frame from the receive buffer, or null
  takeFrame() {
    for (;;) {
      const start = this.rx.indexOf(SLIP_END);
      if (start === -1) {
        this.rx = [];
        return null;
      }
      const end = this.rx.indexOf(SLIP_END, start + 1);
      if (end === -1) {
        if (start > 0) this.rx = this.rx.slice(start);
        return null;
      }
      const frame = this.rx.slice(start + 1, end);
      // keep the closing delimiter, it may also open the next frame
      this.rx = this.rx.slice(end);
      if (frame.length) return frame;
    }
  }

  async readFrame(timeoutSeconds) {
    const deadline = Date.now() + timeoutSeconds * 1000;
    for (;;) {
      const frame = this.takeFrame();
      if (frame) return slipDecode(frame);

      const remaining = deadline - Date.now();
      if (remaining <= 0) return null;

      // a read that lost the race against the timer stays pending and is reused, so no data is dropped
      this.pendingRead ??= this.reader.read();
      let timer;
      const result = await Promise.race([
        this.pendingRead,
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), remaining); }),
      ]);
      clearTimeout(timer);
      if (!result) return null;

      this.pendingRead = null;
      if (result.done) throw new Error("Serial port closed while waiting for the bootloader.");
      if (result.value) this.rx.push(...result.value);
    }
  }

  // Sends one HCI packet and waits for its ACK, retransmitting on timeout or NAK
  async sendPacket(payload) {
    this.seq = (this.seq + 1) % 8;
    const data = encodeHciPacket(this.seq, payload);
    const expectedAck = (this.seq + 1) % 8;

    for (let attempt = 1; attempt <= SEND_ATTEMPTS; attempt++) {
      this.rx = []; // drop stale/duplicate ACKs from earlier retransmits
      await this.writer.write(data);

      const frame = await this.readFrame(ACK_TIMEOUT);
      if (!frame) {
        console.warn(`DFU: no ACK for packet ${this.seq} (attempt ${attempt}/${SEND_ATTEMPTS})`);
        continue;
      }
      const ack = (frame[0] >> 3) & 0x07;
      if (ack === expectedAck) return;
      // bootloader still expects this sequence number: it rejected the packet (e.g. CRC error)
      console.warn(`DFU: unexpected ACK ${ack} for packet ${this.seq}, expected ${expectedAck} (attempt ${attempt}/${SEND_ATTEMPTS})`);
    }
    throw new Error(`Bootloader did not acknowledge packet ${this.seq} after ${SEND_ATTEMPTS} attempts. Is the device in DFU mode?`);
  }

  // --- DFU commands ---

  async sendStartDfu(mode, { softdevice = 0, bootloader = 0, application = 0 }) {
    await this.sendPacket(u32le(DFU_START_PACKET, mode, softdevice, bootloader, application));
    // bootloader erases the target area after ACKing START
    await sleep(eraseWaitTime(softdevice + bootloader + application));
  }

  async sendInitPacket(initPacket) {
    await this.sendPacket(concat(u32le(DFU_INIT_PACKET), initPacket, new Uint8Array(2)));
  }

  async sendFirmware(firmware, onBytes) {
    const opcode = u32le(DFU_DATA_PACKET);
    await sleep(FLASH_PAGE_WRITE_TIME);

    for (let offset = 0, frame = 1; offset < firmware.length; offset += DFU_PACKET_MAX_SIZE, frame++) {
      const chunk = firmware.subarray(offset, offset + DFU_PACKET_MAX_SIZE);
      await this.sendPacket(concat(opcode, chunk));
      onBytes?.(chunk.length);
      // give the bootloader time to write each full flash page
      if (frame % FRAMES_PER_PAGE === 0) await sleep(FLASH_PAGE_WRITE_TIME);
    }

    await sleep(FLASH_PAGE_WRITE_TIME); // last page
    await this.sendPacket(u32le(DFU_STOP_DATA_PACKET));
  }

  async sendImage(image, onBytes, onStatus) {
    const { mode, label, firmware, initPacket, sizes } = image;
    console.log(`DFU: ${label}, SoftDevice ${sizes.softdevice} B, bootloader ${sizes.bootloader} B, application ${sizes.application} B`);

    await this.open();
    try {
      onStatus?.(`Erasing flash for ${label}...`);
      await this.sendStartDfu(mode, sizes);
      await this.sendInitPacket(initPacket);

      onStatus?.(`Writing ${label} (${firmware.length} bytes)...`);
      await this.sendFirmware(firmware, onBytes);
    }
    finally {
      await this.close();
    }

    // After STOP the bootloader validates the image, copies it from bank 1 into place and resets.
    // For SoftDevice/bootloader this must not be interrupted (power loss here can brick the device),
    // so wait as long as adafruit-nrfutil does. An interrupted application copy is recoverable via DFU,
    // and the full wait would add ~40 s to every update, so only wait for the settings page there.
    if (mode === DfuMode.APPLICATION) {
      await sleep(FLASH_PAGE_ERASE_TIME + FLASH_PAGE_WRITE_TIME);
    } else {
      onStatus?.(`Activating ${label}, do not disconnect or reset the device...`);
      await sleep(activateWaitTime(firmware.length));
    }
  }

  /**
   * Flashes every image in a DFU zip (SoftDevice/bootloader first, then application).
   * @param {Blob} zipFile
   * @param {(percent: number) => void} [progressCallback]
   * @param {object} [options]
   * @param {(text: string) => void} [options.onStatus] - human readable progress messages
   * @param {() => Promise<SerialPort>} [options.reconnect] - returns the port of the device once it is back in
   *   DFU mode; needed only for packages with more than one image, since the device resets between them
   */
  async dfuUpdate(zipFile, progressCallback, { onStatus, reconnect } = {}) {
    if (this.transferInProgress) {
      throw new Error("DFU update already in progress.");
    }
    this.transferInProgress = true;

    try {
      const images = await readDfuPackage(zipFile);
      const totalBytes = images.reduce((n, img) => n + img.firmware.length, 0);
      let sentBytes = 0;
      let lastPercent = -1;
      const onBytes = (n) => {
        sentBytes += n;
        // 100 % is reported only once everything (including activation) is done: the UI treats it as "safe to unplug"
        const percent = Math.min(99, Math.floor((sentBytes / totalBytes) * 100));
        if (percent !== lastPercent) progressCallback?.(lastPercent = percent);
      };

      for (const [index, image] of images.entries()) {
        if (index > 0) {
          if (!reconnect) {
            throw new Error(
              `The ${images[index - 1].label} was updated. Put the device into DFU mode again and flash the ${image.label} separately.`
            );
          }
          onStatus?.('Waiting for the device to restart in DFU mode...');
          this.port = await reconnect(this.port);
        }

        await this.sendImage(image, onBytes, onStatus);
      }

      progressCallback?.(100);
      onStatus?.('DFU update complete.');
      console.log("DFU update complete.");
    }
    catch (error) {
      console.error("DFU update failed:", error);
      throw error;
    }
    finally {
      this.transferInProgress = false;
      await this.close();
    }
  }
}

function eraseWaitTime(totalSize) {
  // always wait at least 0.5 seconds
  return Math.max(0.5, (Math.floor(totalSize / FLASH_PAGE_SIZE) + 1) * FLASH_PAGE_ERASE_TIME);
}

function activateWaitTime(totalSize) {
  const writeWaitTime = (Math.floor(totalSize / FLASH_PAGE_SIZE) + 1) * FLASH_PAGE_WRITE_TIME;
  return eraseWaitTime(totalSize) + writeWaitTime;
}
