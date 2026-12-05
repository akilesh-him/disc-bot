'use strict';

const { gzipSync } = require('node:zlib');
const { DeployError } = require('./errors');

const BLOCK_SIZE = 512;
// The published site is mostly already-compressed assets (wasm, images, fonts),
// so level 9 spends seconds to save very little. 6 keeps the archive small while
// cutting the CPU time per hourly run.
const DEFAULT_GZIP_LEVEL = 6;

function writeText(buffer, offset, length, value) {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length > length) {
    throw new DeployError('A file path inside the upload is too long for Surge.');
  }
  bytes.copy(buffer, offset);
}

function writeOctal(buffer, offset, length, value) {
  const text = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, '0');
  if (text.length > length - 1) {
    throw new DeployError('A file inside the upload is too large for Surge.');
  }
  buffer.write(text, offset, length - 1, 'ascii');
  buffer[offset + length - 1] = 0;
}

/**
 * Splits a long path into the ustar `prefix` (155 bytes) and `name` (100 bytes)
 * fields. Throws when the path cannot be represented in a plain ustar header.
 */
function splitTarPath(fullPath) {
  if (Buffer.byteLength(fullPath, 'utf8') <= 100) {
    return { name: fullPath, prefix: '' };
  }

  for (let index = fullPath.lastIndexOf('/'); index > 0; index = fullPath.lastIndexOf('/', index - 1)) {
    const prefix = fullPath.slice(0, index);
    const name = fullPath.slice(index + 1);
    if (Buffer.byteLength(name, 'utf8') <= 100 && Buffer.byteLength(prefix, 'utf8') <= 155) {
      return { name, prefix };
    }
  }

  throw new DeployError('A file path inside the upload is too long for Surge.');
}

function buildHeader(name, prefix, size, mtimeSeconds, typeflag = '0') {
  const header = Buffer.alloc(BLOCK_SIZE, 0);

  writeText(header, 0, 100, name);
  writeOctal(header, 100, 8, 0o644); // mode
  writeOctal(header, 108, 8, 0); // uid
  writeOctal(header, 116, 8, 0); // gid
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, mtimeSeconds);
  header.fill(0x20, 148, 156); // checksum placeholder (spaces)
  header[156] = typeflag.charCodeAt(0);
  writeText(header, 257, 6, 'ustar'); // magic "ustar\0"
  header[263] = 0x30; // version "00"
  header[264] = 0x30;
  writeText(header, 345, 155, prefix);

  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;

  return header;
}

function padded(data) {
  const remainder = data.length % BLOCK_SIZE;
  return remainder === 0 ? [] : [Buffer.alloc(BLOCK_SIZE - remainder, 0)];
}

/**
 * Creates a gzipped tar archive in memory. Surge expects every entry beneath a
 * single top-level directory, which it strips before publishing the site.
 *
 * Paths that do not fit a ustar header are emitted with a GNU LongLink entry,
 * so long hashed asset names work too.
 *
 * @param {Array<{path: string, data: Buffer}>} files
 * @param {string} topLevelDirectory
 * @param {{ level?: number }} [options]
 * @returns {Buffer}
 */
function createTarGz(files, topLevelDirectory = 'site', { level = DEFAULT_GZIP_LEVEL } = {}) {
  const blocks = [];
  const mtimeSeconds = Math.floor(Date.now() / 1000);

  for (const file of files) {
    const relativePath = String(file.path).replace(/^\/+/, '');
    const fullPath = `${topLevelDirectory}/${relativePath}`;
    const data = Buffer.from(file.data);

    let split = null;
    try {
      split = splitTarPath(fullPath);
    } catch {
      split = null;
    }

    if (split) {
      blocks.push(buildHeader(split.name, split.prefix, data.length, mtimeSeconds));
    } else {
      const longName = Buffer.concat([Buffer.from(fullPath, 'utf8'), Buffer.from([0])]);
      blocks.push(buildHeader('././@LongLink', '', longName.length, mtimeSeconds, 'L'));
      blocks.push(longName, ...padded(longName));

      // The name in the following header is ignored because of the LongLink.
      const fallbackName = Buffer.from(fullPath, 'utf8').subarray(0, 100).toString('utf8');
      blocks.push(buildHeader(fallbackName, '', data.length, mtimeSeconds));
    }

    blocks.push(data, ...padded(data));
  }

  blocks.push(Buffer.alloc(BLOCK_SIZE * 2, 0));
  return gzipSync(Buffer.concat(blocks), { level });
}

module.exports = { createTarGz, splitTarPath, buildHeader };
