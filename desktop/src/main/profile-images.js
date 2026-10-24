'use strict';

// Header dimensions are checked BEFORE invoking the native decoder. A compressed
// image must not turn a small IPC message into an unbounded bitmap allocation.
function dimensions(bytes) {
  if (bytes.length >= 33 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) &&
      bytes.toString('ascii', 12, 16) === 'IHDR') return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  if (bytes[0] !== 255 || bytes[1] !== 216) return null;
  let at = 2;
  while (at + 4 < bytes.length) {
    if (bytes[at++] !== 255) return null;
    while (bytes[at] === 255) at++;
    const tag = bytes[at++];
    if (tag === 217 || tag === 218) return null;
    if (tag === 1 || tag >= 208 && tag <= 215) continue;
    if (at + 2 > bytes.length) return null;
    const length = bytes.readUInt16BE(at);
    if (length < 2 || at + length > bytes.length) return null;
    if ([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(tag)) {
      return length >= 8 ? [bytes.readUInt16BE(at + 5), bytes.readUInt16BE(at + 3)] : null;
    }
    at += length;
  }
  return null;
}
function normalizeImage(uri, nativeImage) {
  if (uri === '') return '';
  if (typeof uri !== 'string' || uri.length > 2800000 ||
      !/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(uri)) throw new Error('PROFILE_IMAGE');
  const bytes = Buffer.from(uri.slice(uri.indexOf(',') + 1), 'base64'), size = dimensions(bytes);
  if (!size || size.some(x => x < 1 || x > 2048) || size[0] * size[1] > 4194304) throw new Error('PROFILE_IMAGE');
  const image = nativeImage.createFromBuffer(bytes);
  if (image.isEmpty()) throw new Error('PROFILE_IMAGE');
  const decoded = image.getSize();
  if (decoded.width !== size[0] || decoded.height !== size[1]) throw new Error('PROFILE_IMAGE');
  const side = Math.min(decoded.width, decoded.height);
  const result = image.crop({ x: Math.floor((decoded.width - side) / 2), y: Math.floor((decoded.height - side) / 2),
    width: side, height: side }).resize({ width: 192, height: 192, quality: 'best' }).toPNG();
  if (result.length > 256000) throw new Error('PROFILE_IMAGE');
  // Re-encoding strips metadata and any appended content. No source filename saved.
  return 'data:image/png;base64,' + result.toString('base64');
}
module.exports = { dimensions, normalizeImage };
