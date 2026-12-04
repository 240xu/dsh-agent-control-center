/**
 * Minimal ZIP writer for the workspace package download.
 *
 * The plugin may not spawn subprocesses, so the archive is assembled in process:
 * one local header per entry, then the central directory and the end record. The
 * limits below are what keep the format simple — no Zip64 — so a package that
 * exceeds them is refused rather than written incorrectly.
 *
 * @module dsh-agent-control-center/core/zip
 */

/** 65535 entries is the non-Zip64 limit; the cap leaves room for a central record. */
export const ZIP_MAX_ENTRIES = 60_000

/** 4 GiB − 1 is the non-Zip64 size limit; the caller keeps far below it. */
export const ZIP_MAX_BYTES = 3 * 1024 * 1024 * 1024

/** @type {Uint32Array | null} */
let crcTable = null

/** Build the CRC-32 table once. @returns {Uint32Array} */
function table() {
  if (crcTable !== null) return crcTable
  const built = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    built[index] = value >>> 0
  }
  crcTable = built
  return built
}

/**
 * CRC-32 of a byte buffer, as the ZIP format stores it.
 * @param {Uint8Array} bytes
 * @returns {number}
 */
export function crc32(bytes) {
  const lookup = table()
  let crc = 0xffffffff
  for (let index = 0; index < bytes.length; index += 1) crc = lookup[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * MS-DOS date and time, the only timestamp a base ZIP entry carries.
 * @param {Date} date
 * @returns {{ time: number, date: number }}
 */
function dosStamp(date) {
  const year = Math.min(Math.max(date.getFullYear(), 1980), 2107)
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  }
}

/**
 * Collects entries and writes one archive. Entries are appended in call order and
 * the central directory is written on `finish()`.
 */
export class ZipWriter {
  /** @param {{ now?: Date, deflate?: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array }} [options] */
  constructor(options = {}) {
    this.now = options.now instanceof Date ? options.now : new Date()
    this.deflate = options.deflate ?? null
    /** @type {Array<{ name: Uint8Array, crc: number, compressed: Uint8Array, size: number, method: number, offset: number, time: number, date: number }>} */
    this.entries = []
    /** @type {Uint8Array[]} */
    this.chunks = []
    this.offset = 0
    this.finished = false
  }

  /**
   * Append one file. An empty body is stored rather than deflated, because
   * deflating it costs bytes and gains nothing.
   * @param {string} name
   * @param {Uint8Array} bytes
   * @param {Date} [modified]
   */
  async add(name, bytes, modified) {
    if (this.finished) throw new Error('archive already finished')
    if (this.entries.length >= ZIP_MAX_ENTRIES) throw new Error(`entry limit ${ZIP_MAX_ENTRIES} reached`)
    const encoder = new TextEncoder()
    const nameBytes = encoder.encode(name)
    const stamp = dosStamp(modified instanceof Date && Number.isFinite(modified.getTime()) ? modified : this.now)
    const crc = crc32(bytes)
    let method = 0
    let compressed = bytes
    if (this.deflate !== null && bytes.length > 0) {
      try {
        const deflated = await this.deflate(bytes)
        // Keep the smaller of the two; a tiny or incompressible file can grow.
        if (deflated.length < bytes.length) {
          method = 8
          compressed = deflated
        }
      } catch {
        method = 0
        compressed = bytes
      }
    }
    const offset = this.offset
    const header = new Uint8Array(30 + nameBytes.length)
    const view = new DataView(header.buffer)
    view.setUint32(0, 0x04034b50, true)
    view.setUint16(4, 20, true)
    view.setUint16(6, 0x0800, true) // bit 11: names are UTF-8
    view.setUint16(8, method, true)
    view.setUint16(10, stamp.time, true)
    view.setUint16(12, stamp.date, true)
    view.setUint32(14, crc, true)
    view.setUint32(18, compressed.length, true)
    view.setUint32(22, bytes.length, true)
    view.setUint16(26, nameBytes.length, true)
    view.setUint16(28, 0, true)
    header.set(nameBytes, 30)
    this.chunks.push(header, compressed)
    this.offset += header.length + compressed.length
    this.entries.push({ name: nameBytes, crc, compressed, size: bytes.length, method, offset, time: stamp.time, date: stamp.date })
  }

  /**
   * Write the central directory and the end record.
   * @returns {Uint8Array[]} the whole archive, in order
   */
  finish() {
    if (this.finished) return this.chunks
    this.finished = true
    const directoryOffset = this.offset
    let directorySize = 0
    for (const entry of this.entries) {
      const record = new Uint8Array(46 + entry.name.length)
      const view = new DataView(record.buffer)
      view.setUint32(0, 0x02014b50, true)
      view.setUint16(4, 20, true)
      view.setUint16(6, 20, true)
      view.setUint16(8, 0x0800, true)
      view.setUint16(10, entry.method, true)
      view.setUint16(12, entry.time, true)
      view.setUint16(14, entry.date, true)
      view.setUint32(16, entry.crc, true)
      view.setUint32(20, entry.compressed.length, true)
      view.setUint32(24, entry.size, true)
      view.setUint16(28, entry.name.length, true)
      view.setUint16(30, 0, true)
      view.setUint16(32, 0, true)
      view.setUint16(34, 0, true)
      view.setUint16(36, 0, true)
      view.setUint32(38, 0, true)
      view.setUint32(42, entry.offset, true)
      record.set(entry.name, 46)
      this.chunks.push(record)
      directorySize += record.length
    }
    const end = new Uint8Array(22)
    const view = new DataView(end.buffer)
    view.setUint32(0, 0x06054b50, true)
    view.setUint16(4, 0, true)
    view.setUint16(6, 0, true)
    view.setUint16(8, this.entries.length, true)
    view.setUint16(10, this.entries.length, true)
    view.setUint32(12, directorySize, true)
    view.setUint32(16, directoryOffset, true)
    view.setUint16(20, 0, true)
    this.chunks.push(end)
    return this.chunks
  }
}
