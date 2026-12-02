import { crc32 } from "node:zlib";

import {
  orientationOnlyExif,
  readExifOrientation,
  type OrientationReading,
} from "@/lib/image-metadata-exif";

/**
 * Hidden-data removal for PNG images, behind `stripImageMetadata` in
 * `@/lib/image-metadata` (#2242; #5244 split it out and made it keep the EXIF
 * Orientation). Returns the cleaned bytes, or `null` when the structure cannot
 * be walked with confidence, and the caller refuses the upload.
 */

/**
 * The chunks that draw the picture: the four critical chunks, transparency,
 * colour and pixel-size information, and animation (APNG). Everything else —
 * text, EXIF, timestamps, Content Credentials (`caBX`), vendor chunks — is
 * dropped, so a new metadata chunk is removed without being named here.
 */
const PNG_DRAWING_CHUNKS = new Set([
  "IHDR", "PLTE", "IDAT", "IEND",
  "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "sBIT", "bKGD", "pHYs",
  "cICP", "mDCV", "cLLI", "mDCv", "cLLi", // HDR (final and draft names)
  "acTL", "fcTL", "fdAT",
]);

/** A chunk name starting upper-case is critical: a decoder cannot skip it. */
const isCritical = (type: string) => /^[A-Z]/.test(type);

const PNG_SIGNATURE_BYTES = 8;

/** A chunk's place in the file: its data, and `end` after its CRC. */
type PngChunk = { type: string; start: number; data: number; dataEnd: number; end: number };

/**
 * The chunk whose header is at `offset` (#5360): the one step rule
 * `stripPngMetadata` and `readPngOrientation` both walk by. `null` when the
 * bytes end before the header does; `whole` says whether they hold the chunk
 * to its CRC.
 */
function pngChunkAt(bytes: Buffer, offset: number): (PngChunk & { whole: boolean }) | null {
  if (offset + 8 > bytes.length) return null;
  const len = bytes.readUInt32BE(offset);
  const end = offset + 12 + len; // len(4) + type(4) + data(len) + crc(4)
  return {
    type: bytes.toString("ascii", offset + 4, offset + 8),
    start: offset,
    data: offset + 8,
    dataEnd: offset + 8 + len,
    end,
    whole: end <= bytes.length,
  };
}

/** The picture data begins: an `eXIf` after this does not count. */
const startsPictureData = (type: string) => type === "IDAT" || type === "IEND";

/**
 * Keep only the chunks that draw a PNG, replacing the first eXIf before the
 * picture data — the one browsers and `readPngOrientation` read — with one
 * holding only its Orientation. Fail-CLOSED: bytes come back only if the chunk
 * walk reaches an IEND chunk; a truncated chunk, an unknown critical chunk or a
 * walk that ends without IEND returns `null`.
 */
export function stripPngMetadata(bytes: Buffer): Buffer | null {
  if (bytes.length < PNG_SIGNATURE_BYTES + 12) return null;
  const kept: Buffer[] = [bytes.subarray(0, PNG_SIGNATURE_BYTES)];
  let offset = PNG_SIGNATURE_BYTES;
  let exifDecided = false;
  for (;;) {
    const chunk = pngChunkAt(bytes, offset);
    if (!chunk?.whole) return null; // truncated, or no IEND → reject (fail-closed)
    const { type } = chunk;
    if (startsPictureData(type)) exifDecided = true;
    if (PNG_DRAWING_CHUNKS.has(type)) {
      kept.push(bytes.subarray(chunk.start, chunk.end));
    } else if (isCritical(type)) {
      return null; // a chunk the picture needs but this does not know
    } else if (type === "eXIf" && !exifDecided) {
      // Replaced in place by a chunk holding only the Orientation.
      exifDecided = true;
      const orientation = readExifOrientation(bytes.subarray(chunk.data, chunk.dataEnd));
      if (orientation !== null) kept.push(pngChunk("eXIf", orientationOnlyExif(orientation)));
    }
    if (type === "IEND") return Buffer.concat(kept);
    offset = chunk.end;
  }
}

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

/**
 * The Orientation a PNG displays with: that of its first `eXIf` chunk before
 * the picture data (#5360), the one `stripPngMetadata` keeps, walked by the
 * same `pngChunkAt`; the PNG specification puts it there and browsers read it
 * there. `"not-reached"` when `bytes` end before the picture data does; `null`
 * for none.
 */
export function readPngOrientation(bytes: Buffer): OrientationReading {
  let offset = PNG_SIGNATURE_BYTES;
  for (;;) {
    const chunk = pngChunkAt(bytes, offset);
    if (!chunk) return "not-reached";
    if (startsPictureData(chunk.type)) return null;
    if (!chunk.whole) return "not-reached";
    if (chunk.type === "eXIf") return readExifOrientation(bytes.subarray(chunk.data, chunk.dataEnd));
    offset = chunk.end;
  }
}
