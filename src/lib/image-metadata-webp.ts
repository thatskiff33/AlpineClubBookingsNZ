import { must } from "@/lib/indexed-access";
import {
  EXIF_APP1_PREFIX,
  orientationOnlyExif,
  readExifOrientation,
  type OrientationReading,
} from "@/lib/image-metadata-exif";

/**
 * Hidden-data removal for WebP images, behind `stripImageMetadata` in
 * `@/lib/image-metadata` (#2242; #5244 split it out and made it keep the EXIF
 * Orientation). Returns the cleaned bytes, or `null` when the structure cannot
 * be walked with confidence, and the caller refuses the upload.
 */

/** Top-level chunks that draw the picture; `ANMF` frames are rebuilt below. */
const WEBP_DRAWING_CHUNKS = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ICCP"]);
/** What an animation frame (`ANMF`) may hold after its 16-byte header. */
const WEBP_FRAME_CHUNKS = new Set(["ALPH", "VP8 ", "VP8L"]);
const ANMF_HEADER_BYTES = 16;
/** Chunks with a fixed size: anything past it is cut off. */
const FIXED_CHUNK_BYTES: Record<string, number> = { VP8X: 10, ANIM: 6 };

type Chunk = { fourCC: string; start: number; data: number; size: number; end: number };

/**
 * The chunk whose 8-byte `header` sits at `offset` in a run of chunks ending
 * at `end` (#5360): the one step rule `stripWebpMetadata` and
 * `webpOrientationWalk` both walk by. A chunk is padded to an even size; a
 * final odd-sized chunk may omit its pad byte when it ends exactly at `end`.
 * `null` when it overruns `end`.
 */
function riffChunkAt(header: Buffer, offset: number, end: number): Chunk | null {
  const size = header.readUInt32LE(4);
  let chunkEnd = offset + 8 + size + (size % 2);
  if (chunkEnd > end) {
    if (offset + 8 + size !== end) return null;
    chunkEnd = end;
  }
  return { fourCC: header.toString("ascii", 0, 4), start: offset, data: offset + 8, size, end: chunkEnd };
}

/** The RIFF chunks in [start, end), or `null` when one overruns. */
function riffChunks(bytes: Buffer, start: number, end: number): Chunk[] | null {
  const chunks: Chunk[] = [];
  for (let offset = start; offset + 8 <= end; ) {
    const chunk = riffChunkAt(bytes.subarray(offset, offset + 8), offset, end);
    if (!chunk) return null;
    chunks.push(chunk);
    offset = chunk.end;
  }
  return chunks;
}

/**
 * The TIFF data of an `EXIF` chunk's body: some writers prefix it with JPEG's
 * "Exif\0\0".
 */
function webpExifTiff(body: Buffer): Buffer {
  return body.toString("latin1", 0, 6) === EXIF_APP1_PREFIX ? body.subarray(6) : body;
}

/** The VP8X flags bit saying an EXIF chunk follows; XMP's is 0x04. */
const VP8X_EXIF_FLAG = 0b0000_1000;
const VP8X_XMP_FLAG = 0b0000_0100;

function riffChunk(fourCC: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(8 + data.length + (data.length % 2));
  chunk.write(fourCC, 0, "ascii");
  chunk.writeUInt32LE(data.length, 4);
  data.copy(chunk, 8);
  return chunk;
}

/** An animation frame holding only its header and drawing chunks. */
function cleanFrame(bytes: Buffer, frame: Chunk): Buffer | null {
  const body = frame.data + ANMF_HEADER_BYTES;
  const dataEnd = frame.data + frame.size;
  if (body > dataEnd) return null;
  const inner = riffChunks(bytes, body, dataEnd);
  if (!inner) return null;
  const kept = inner.filter((chunk) => WEBP_FRAME_CHUNKS.has(chunk.fourCC));
  // Copied whole only when its chunks are all kept and cover it exactly: up to
  // seven stray bytes after the last chunk are not a chunk the walk can see.
  const coversFrame = (inner.at(-1)?.end ?? body) === dataEnd;
  if (kept.length === inner.length && coversFrame && frame.size % 2 === 0) {
    return bytes.subarray(frame.start, frame.end);
  }
  return riffChunk("ANMF", Buffer.concat([
    bytes.subarray(frame.data, body),
    ...kept.map((chunk) => bytes.subarray(chunk.start, chunk.end)),
  ]));
}

/**
 * Keep only the chunks that draw a WebP — dropping XMP, Content Credentials
 * and any other metadata chunk without naming it — replace the first EXIF chunk
 * by one holding only its Orientation (dropping it when there is none), set the
 * matching VP8X metadata flag bits and recompute the RIFF size. Fail-CLOSED:
 * bytes come back when the chunk walk completes cleanly to EOF — including the
 * "nothing to strip" case (the input is returned as is) and the legitimate
 * final-odd-pad case. A malformed chunk overrun (or a bad RIFF/WEBP header)
 * returns `null`.
 */
export function stripWebpMetadata(bytes: Buffer): Buffer | null {
  if (
    bytes.length < 12 ||
    bytes.toString("ascii", 0, 4) !== "RIFF" ||
    bytes.toString("ascii", 8, 12) !== "WEBP"
  ) {
    return null;
  }
  const chunks = riffChunks(bytes, 12, bytes.length);
  if (!chunks) return null;
  const kept: Buffer[] = [];
  let vp8xIndex: number | null = null;
  let orientation: number | null = null;
  let exifSeen = false;
  for (const chunk of chunks) {
    if (chunk.fourCC === "EXIF") {
      // Replaced in place by a chunk holding only the Orientation.
      if (exifSeen) continue;
      exifSeen = true;
      orientation = readExifOrientation(webpExifTiff(bytes.subarray(chunk.data, chunk.data + chunk.size)));
      if (orientation !== null) kept.push(riffChunk("EXIF", orientationOnlyExif(orientation)));
    } else if (chunk.fourCC === "ANMF") {
      const frame = cleanFrame(bytes, chunk);
      if (!frame) return null;
      kept.push(frame);
    } else if (WEBP_DRAWING_CHUNKS.has(chunk.fourCC)) {
      const fixed = FIXED_CHUNK_BYTES[chunk.fourCC];
      if (fixed !== undefined && chunk.size < fixed) return null;
      if (chunk.fourCC === "VP8X") vp8xIndex = kept.length;
      kept.push(fixed !== undefined && chunk.size > fixed
        ? riffChunk(chunk.fourCC, bytes.subarray(chunk.data, chunk.data + fixed))
        : bytes.subarray(chunk.start, chunk.end));
    }
  }
  if (vp8xIndex !== null) {
    // The VP8X flags byte says which metadata chunks follow: XMP (0x04) never
    // does now, EXIF (0x08) only when an Orientation was kept.
    const vp8x = Buffer.from(must(kept[vp8xIndex], "stripWebpMetadata: VP8X index recorded from kept"));
    const flags = must(vp8x[8], "stripWebpMetadata: VP8X chunk has more than 8 bytes");
    vp8x[8] = (flags & ~(VP8X_XMP_FLAG | VP8X_EXIF_FLAG)) | (orientation !== null ? VP8X_EXIF_FLAG : 0);
    kept[vp8xIndex] = vp8x;
  }
  const body = Buffer.concat(kept);
  const out = Buffer.alloc(12 + body.length);
  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(4 + body.length, 4); // "WEBP" tag + chunk bytes
  out.write("WEBP", 8, "ascii");
  body.copy(out, 12);
  // Clean walk to EOF. Nothing to strip is a confirmed-clean result too, and
  // returns the input itself.
  return out.equals(bytes) ? bytes : out;
}

/**
 * The most chunk headers `webpOrientationWalk` hops before giving up (#5360):
 * a picture has a handful of chunks, an animation one per frame. Each hop is a
 * file read for a gallery render, and the cleaner keeps repeats of a drawing
 * chunk, so a file of many empty chunks would otherwise cost a read per 8
 * bytes. Past the cap the Orientation counts as not reached: the stored size
 * is used, unturned.
 */
export const MAX_WEBP_CHUNK_HOPS = 1024;

/** Bytes a walk needs next: `length` of them from `offset` in the file. */
type ByteRequest = { offset: number; length: number };

/**
 * The walk to the Orientation a WebP displays with: that of its first EXIF
 * chunk, the one `stripWebpMetadata` keeps, when the VP8X flags declare one
 * (#5360). It steps chunk to chunk by the cleaner's own `riffChunkAt`, to the
 * end of the file's bytes as the cleaner does (`fileLength`, or `Infinity`
 * when unknown: the walk then stops where the bytes do). It asks for the bytes
 * it needs as it goes — the header, then each chunk header in turn, then the
 * EXIF chunk — so a caller can serve them from memory or from a file; it gets
 * `undefined` for bytes the caller cannot give. The EXIF chunk follows the
 * picture data, so hopping the chunk headers reads a few bytes per chunk
 * rather than the whole picture, for at most `MAX_WEBP_CHUNK_HOPS` chunks.
 */
function* webpOrientationWalk(
  fileLength: number,
): Generator<ByteRequest, OrientationReading, Buffer | undefined> {
  const header = yield { offset: 0, length: 21 };
  if (!header) return "not-reached";
  const declaresExif =
    header.toString("ascii", 12, 16) === "VP8X" &&
    (must(header[20], "webpOrientationWalk: 21 bytes given") & VP8X_EXIF_FLAG) !== 0;
  if (!declaresExif) return null;
  for (let offset = 12, hops = 0; offset + 8 <= fileLength; hops += 1) {
    if (hops === MAX_WEBP_CHUNK_HOPS) return "not-reached";
    const chunkHeader = yield { offset, length: 8 };
    if (!chunkHeader) return "not-reached";
    const chunk = riffChunkAt(chunkHeader, offset, fileLength);
    if (!chunk) return null; // overruns the file: the cleaner refuses such a file
    if (chunk.fourCC === "EXIF") {
      const body = yield { offset: chunk.data, length: chunk.size };
      if (!body) return "not-reached";
      return readExifOrientation(webpExifTiff(body));
    }
    offset = chunk.end;
  }
  return null;
}

/**
 * A WebP's Orientation (`webpOrientationWalk`) from the bytes at hand:
 * `"not-reached"` when they end before the walk does. `null` for none.
 */
export function readWebpOrientation(bytes: Buffer): OrientationReading {
  // The bytes at hand may be only the start of the file.
  const walk = webpOrientationWalk(Infinity);
  let step = walk.next();
  while (!step.done) {
    const { offset, length } = step.value;
    step = walk.next(offset + length <= bytes.length ? bytes.subarray(offset, offset + length) : undefined);
  }
  return step.value;
}

/**
 * A WebP's Orientation (`webpOrientationWalk`) read from a file of
 * `fileLength` bytes through `read`, which returns fewer bytes than asked for
 * at the end of the file. `"not-reached"` only for a file cut short or one
 * past `MAX_WEBP_CHUNK_HOPS`.
 */
export async function readWebpOrientationFrom(
  fileLength: number,
  read: (offset: number, length: number) => Promise<Buffer>,
): Promise<OrientationReading> {
  const walk = webpOrientationWalk(fileLength);
  let step = walk.next();
  while (!step.done) {
    const { offset, length } = step.value;
    const bytes = await read(offset, length);
    step = walk.next(bytes.length === length ? bytes : undefined);
  }
  return step.value;
}
