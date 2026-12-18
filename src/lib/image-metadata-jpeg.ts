import { must } from "@/lib/indexed-access";
import {
  EXIF_APP1_PREFIX,
  orientationOnlyExif,
  readExifOrientation,
  type FileStartReading,
  type ImageDimensions,
  type OrientationReading,
} from "@/lib/image-metadata-exif";

/**
 * Hidden-data removal for JPEG images, behind `stripImageMetadata` in
 * `@/lib/image-metadata` (#2242; #5244 split it out, made it keep the EXIF
 * Orientation and accept `FF` fill bytes before a marker). Returns the cleaned
 * bytes, or `null` when the structure cannot be walked with confidence, and the
 * caller refuses the upload. The readers of what the cleaner keeps, a photo's
 * rotation and its width and height, live here too, on the same walk.
 */

/** A length-prefixed segment, from its `FF` to `end`. */
type JpegSegment = { kind: "segment"; marker: number; start: number; end: number };

/** One step of a JPEG's marker walk: what sits at an offset. */
type JpegMarker =
  | JpegSegment
  /** Start of scan: entropy-coded picture data follows its header. */
  | { kind: "scan"; start: number }
  /** End of image. */
  | { kind: "end"; start: number }
  /** Not a marker, a marker with no length, or a length too short to be one. */
  | { kind: "unwalkable" }
  /** The bytes end before the marker or its segment does. */
  | { kind: "truncated" };

/**
 * The marker at `offset` (#5360): the one step rule every walk of a JPEG's
 * segments goes by: `stripJpegMetadata` (the cleaner) and, through
 * `readBeforeFirstScan`, `readJpegOrientation` (the rotation) and
 * `readJpegFrameSize` (the width and height, #5669). A new walk of a JPEG's
 * segments belongs in this file, on this rule. Any run of `FF` fill bytes may
 * precede a marker (T.81 §B.1.1.2); `start` is the last of them, so the fill
 * is dropped.
 */
function jpegMarkerAt(bytes: Buffer, offset: number): JpegMarker {
  if (offset + 2 > bytes.length) return { kind: "truncated" };
  if (bytes[offset] !== 0xff) return { kind: "unwalkable" };
  let start = offset;
  while (start + 2 < bytes.length && bytes[start + 1] === 0xff) start += 1;
  const marker = must(bytes[start + 1], "jpegMarkerAt: start within bytes.length");
  if (marker === 0xd9) return { kind: "end", start };
  if (marker === 0xda) return { kind: "scan", start };
  // Markers with no length, or reserved for extensions this does not walk,
  // cannot be stepped over safely outside a scan: refuse rather than guess.
  if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8) || (marker >= 0xf0 && marker <= 0xfd)) {
    return { kind: "unwalkable" };
  }
  if (start + 4 > bytes.length) return { kind: "truncated" };
  const segLen = bytes.readUInt16BE(start + 2);
  if (segLen < 2) return { kind: "unwalkable" };
  const end = start + 2 + segLen;
  if (end > bytes.length) return { kind: "truncated" };
  return { kind: "segment", marker, start, end };
}

/** Whether `bytes` open with the start-of-image marker every walk begins after. */
function startsWithJpegSoi(bytes: Buffer): boolean {
  return bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8;
}

/** Start-of-frame markers (SOF0-SOF15): `C0`-`CF` bar DHT, JPG and DAC. */
function isJpegFrameHeader(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

/**
 * The width and height a frame header declares: `undefined` for any other
 * segment, `null` for a frame header too short to hold a size. One reading for
 * the size reader and the cleaner, which refuses a frame header with no size
 * here and keeps a scan only behind one that has.
 */
function jpegFrameSize(bytes: Buffer, segment: JpegSegment): ImageDimensions | null | undefined {
  if (!isJpegFrameHeader(segment.marker)) return undefined;
  // Marker (2), length (2), sample precision (1), then height and width.
  if (segment.end < segment.start + 9) return null;
  return {
    width: bytes.readUInt16BE(segment.start + 7),
    height: bytes.readUInt16BE(segment.start + 5),
  };
}

/** The TIFF data of an EXIF APP1 segment, or `null` for any other segment. */
function jpegExifTiff(bytes: Buffer, segment: JpegSegment): Buffer | null {
  return segment.marker === 0xe1 &&
    bytes.toString("latin1", segment.start + 4, segment.start + 10) === EXIF_APP1_PREFIX
    ? bytes.subarray(segment.start + 10, segment.end)
    : null;
}

/**
 * Remove metadata from a JPEG by copying only the colour/rendering marker
 * segments — JFIF (APP0), an ICC-profile APP2, Adobe (APP14) — and the
 * structural markers, dropping every other APPn (EXIF/XMP APP1, IPTC/Photoshop
 * APP13, Ducky APP12, the MPF index APP2, vendor blocks) and every COM comment,
 * any of which can carry creator contact info, location or GPS. The parser runs
 * through the entropy-coded scan(s) to the primary EOI and STOPS there, dropping
 * any bytes appended after it — an MPF multi-picture / motion-photo JPEG appends
 * a second image with its own EXIF/GPS. The first EXIF APP1 before the first
 * scan — the one browsers and `readJpegOrientation` read — is replaced by one
 * holding only its Orientation, so a phone portrait keeps its rotation; `FF`
 * fill bytes before a marker are accepted and dropped. Fail-CLOSED: bytes come back
 * ONLY on the primary-EOI-terminated path; any malformed/nonstandard structure
 * returns `null` so the caller refuses the upload. That includes a scan with no
 * frame header ahead of it and a frame header too short to hold a size
 * (#5669), neither of which is a picture: `readJpegFrameSize` stops at both
 * with no size, and a frame header kept from beyond them would go unmeasured.
 */
export function stripJpegMetadata(bytes: Buffer): Buffer | null {
  if (!startsWithJpegSoi(bytes)) return null;
  const kept: Buffer[] = [bytes.subarray(0, 2)]; // SOI
  let offset = 2;
  // Whether the EXIF APP1 that counts has been passed: the first one, before
  // the first scan.
  let exifDecided = false;
  // Whether a frame header (SOFn) has been passed: a scan needs one before it.
  let frameSeen = false;
  for (;;) {
    const step = jpegMarkerAt(bytes, offset);
    if (step.kind === "truncated" || step.kind === "unwalkable") return null; // fail-closed

    if (step.kind === "end") {
      // Primary EOI: end of the primary image. Emit it and STOP, dropping any
      // appended trailer (MPF / motion-photo secondary image + its EXIF/GPS).
      // This is the ONLY confirmed-clean exit.
      kept.push(bytes.subarray(step.start, step.start + 2));
      return Buffer.concat(kept);
    }

    if (step.kind === "scan") {
      // Start of scan: copy the SOS header + entropy-coded data up to the next
      // real marker (an 0xff not part of 0xff00 byte-stuffing or an RSTn
      // 0xd0-0xd7), then continue so a following EOI truncates any trailer and a
      // following scan (progressive JPEG) is handled normally.
      // A scan before any frame header is not a picture, and the size reader
      // stops here: a frame header kept from beyond it would go unmeasured.
      if (!frameSeen) return null;
      exifDecided = true;
      if (step.start + 4 > bytes.length) return null;
      const sosLen = bytes.readUInt16BE(step.start + 2);
      let scan = step.start + 2 + sosLen;
      if (scan > bytes.length) return null;
      while (scan + 1 < bytes.length) {
        if (bytes[scan] === 0xff) {
          const m = must(bytes[scan + 1], "stripJpegMetadata scan: scan+1 within bytes.length");
          if (m === 0x00 || (m >= 0xd0 && m <= 0xd7)) {
            scan += 2; // stuffed byte or restart marker → part of the scan
            continue;
          }
          break; // real marker
        }
        scan += 1;
      }
      kept.push(bytes.subarray(step.start, scan));
      offset = scan;
      continue;
    }

    // Length-prefixed marker segment (APPn, COM, DQT, DHT, SOFn, DRI, …).
    const { marker, start, end } = step;
    const frameSize = jpegFrameSize(bytes, step);
    // The size reader gives no size at such a frame header, so nothing behind
    // it is kept either.
    if (frameSize === null) return null;
    if (frameSize) frameSeen = true;
    const segLen = end - start - 2;
    // Allow-list, not deny-list: metadata lives across many APPn markers (APP1
    // EXIF/XMP, APP13 IPTC/Photoshop, APP12 Ducky, vendor APP3-APP11), any of
    // which can carry creator contact info, location or GPS. Preserve ONLY the
    // colour/rendering segments — APP0 (JFIF) and APP14 (Adobe), both rebuilt
    // from their defined bytes, and an APP2 that is an ICC profile (identified by its "ICC_PROFILE\0" tag, so the MPF index
    // APP2 that points at appended images is NOT kept) — and drop every other
    // APPn and every COM comment. Structural markers (DQT, DHT, SOFn, DRI, …)
    // are not APPn/COM and are always kept.
    const isAppSegment = marker >= 0xe0 && marker <= 0xef;
    const tag = (text: string) => bytes.toString("latin1", start + 4, start + 4 + text.length) === text;
    const isJfif = marker === 0xe0 && segLen >= 16 && tag("JFIF\0");
    const isAdobe = marker === 0xee && segLen >= 14 && tag("Adobe");
    const isIccApp2 = marker === 0xe2 && tag("ICC_PROFILE\0");
    const drop =
      (isAppSegment && !isJfif && !isAdobe && !isIccApp2) || marker === 0xfe; // COM
    const exifTiff = exifDecided ? null : jpegExifTiff(bytes, step);
    if (isJfif) {
      // JFIF without its optional thumbnail, which can show the uncropped
      // original: the 14 defined bytes with a 0x0 thumbnail.
      kept.push(Buffer.concat([
        Buffer.from([0xff, 0xe0, 0x00, 0x10]),
        bytes.subarray(start + 4, start + 16),
        Buffer.from([0x00, 0x00]),
      ]));
    } else if (isAdobe) {
      // Adobe's 12 defined bytes (tag, version, flags, colour transform) only.
      kept.push(Buffer.concat([
        Buffer.from([0xff, 0xee, 0x00, 0x0e]),
        bytes.subarray(start + 4, start + 16),
      ]));
    } else if (!drop) {
      kept.push(bytes.subarray(start, end));
    } else if (exifTiff) {
      // The EXIF APP1 that counts is replaced, in place, by one holding only
      // the Orientation, so a phone portrait is not turned sideways.
      exifDecided = true;
      const orientation = readExifOrientation(exifTiff);
      if (orientation !== null) kept.push(jpegOrientationSegment(orientation));
    }
    offset = end;
  }
}

function jpegOrientationSegment(orientation: number): Buffer {
  const tiff = orientationOnlyExif(orientation);
  const header = Buffer.alloc(4 + EXIF_APP1_PREFIX.length);
  header.writeUInt16BE(0xffe1, 0);
  header.writeUInt16BE(2 + EXIF_APP1_PREFIX.length + tiff.length, 2);
  header.write(EXIF_APP1_PREFIX, 4, "latin1");
  return Buffer.concat([header, tiff]);
}

/**
 * Walks the segments ahead of a JPEG's first scan, by `jpegMarkerAt`, to the
 * first one `read` answers for (anything but `undefined`): the one walk under
 * `readJpegOrientation` and `readJpegFrameSize`, so both stop where the
 * cleaner would. Only the start of the file is needed: `"not-reached"` when
 * `bytes` end before the walk does. `null` when a scan, the end of the image
 * or a structure the cleaner refuses comes first; there is no resync past it.
 */
function readBeforeFirstScan<T>(
  bytes: Buffer,
  read: (segment: JpegSegment) => T | null | undefined,
): FileStartReading<T> {
  if (!startsWithJpegSoi(bytes)) return null;
  let offset = 2;
  for (;;) {
    const step = jpegMarkerAt(bytes, offset);
    if (step.kind === "truncated") return "not-reached";
    if (step.kind !== "segment") return null;
    const value = read(step);
    if (value !== undefined) return value;
    offset = step.end;
  }
}

/**
 * The Orientation a JPEG displays with: that of its first EXIF APP1 before the
 * first scan, the one `stripJpegMetadata` keeps (#5360), found by
 * `readBeforeFirstScan`. `null` for none, or a structure it cannot walk.
 */
export function readJpegOrientation(bytes: Buffer): OrientationReading {
  return readBeforeFirstScan(bytes, (segment) => {
    const exifTiff = jpegExifTiff(bytes, segment);
    return exifTiff ? readExifOrientation(exifTiff) : undefined;
  });
}

/**
 * The stored width and height of a JPEG (#5669): those of its first frame
 * header before the first scan, found by `readBeforeFirstScan`, so a size is
 * only read from a part of the file the cleaner can walk too. `null` for none,
 * a structure it cannot walk, or a frame header too short to hold a size.
 */
export function readJpegFrameSize(bytes: Buffer): FileStartReading<ImageDimensions> {
  return readBeforeFirstScan(bytes, (segment) => jpegFrameSize(bytes, segment));
}
