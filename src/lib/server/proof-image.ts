import 'server-only';

import { MAX_PROOF_BYTES, type ProofImageType } from '@/lib/chores/proof';

/**
 * Audit 3 HH-12: a proof photo is decoded on the server before anyone but its uploader may see
 * it. The bytes must be the declared format (the file's own signature, not its name or the
 * content type it was uploaded with), a single still image within the size and pixel limits,
 * and every pixel must decode. libvips (sharp) refuses anything larger than
 * `MAX_PROOF_PIXELS` before decoding it.
 *
 * sharp (a native module) is loaded only here, on first use, so the chores server actions that
 * share this module's bundle never depend on it: if it could not load, only proof photos are
 * refused (fail closed, logged), and completing, moving or swapping chores is unaffected.
 */
let sharpModule: Promise<typeof import('sharp')> | null = null;
const loadSharp = () => {
  sharpModule ??= import('sharp').catch((error: unknown) => {
    sharpModule = null;
    throw error;
  });
  return sharpModule;
};
export const MAX_PROOF_EDGE = 4096;
export const MAX_PROOF_PIXELS = MAX_PROOF_EDGE * MAX_PROOF_EDGE;

const FORMAT: Record<ProofImageType, string> = { 'image/jpeg': 'jpeg', 'image/png': 'png', 'image/webp': 'webp' };

export type ProofImageCheck =
  | { ok: true; width: number; height: number }
  | { ok: false; reason: 'size' | 'format' | 'dimensions' | 'animated' | 'undecodable' };

export async function validateProofImage(bytes: Uint8Array, declared: ProofImageType): Promise<ProofImageCheck> {
  return validateImageBytes(bytes, declared, MAX_PROOF_BYTES);
}

/**
 * The same check with another size limit (SH3-23: a wall tablet's product photo, which the
 * server receives as bytes). Throws when the image library is unavailable (fail closed).
 */
export async function validateImageBytes(bytes: Uint8Array, declared: ProofImageType, maxBytes: number): Promise<ProofImageCheck> {
  if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) return { ok: false, reason: 'size' };
  let sharp: Awaited<ReturnType<typeof loadSharp>>['default'];
  try {
    sharp = (await loadSharp()).default;
  } catch (error) {
    console.error('Proof photos cannot be checked: the image library did not load', error instanceof Error ? error.message : String(error));
    throw new Error('Image validation is unavailable');
  }
  try {
    const image = sharp(bytes, { limitInputPixels: MAX_PROOF_PIXELS, failOn: 'error', animated: true });
    const meta = await image.metadata();
    if (meta.format !== FORMAT[declared]) return { ok: false, reason: 'format' };
    if ((meta.pages ?? 1) > 1) return { ok: false, reason: 'animated' };
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    if (width < 1 || height < 1 || width > MAX_PROOF_EDGE || height > MAX_PROOF_EDGE) return { ok: false, reason: 'dimensions' };
    // Decodes every pixel: a truncated or corrupt file fails here.
    await sharp(bytes, { limitInputPixels: MAX_PROOF_PIXELS, failOn: 'error' }).stats();
    return { ok: true, width, height };
  } catch {
    return { ok: false, reason: 'undecodable' };
  }
}

/**
 * Re-encodes a photo `validateImageBytes` accepted, in its own format: turned upright from its
 * EXIF orientation first, then shrunk to at most `maxEdge` px on the longer side (never
 * enlarged), with every metadata block (EXIF, GPS, XMP, ICC beyond sRGB) dropped, so nothing the
 * camera recorded besides the pixels is stored. Throws when the image library is unavailable or
 * the photo cannot be encoded.
 */
export async function reencodeImage(bytes: Uint8Array, declared: ProofImageType, maxEdge: number): Promise<Uint8Array> {
  const sharp = (await loadSharp()).default;
  const image = sharp(bytes, { limitInputPixels: MAX_PROOF_PIXELS, failOn: 'error' })
    .rotate()
    .resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true });
  const output = declared === 'image/png' ? image.png() : declared === 'image/webp' ? image.webp({ quality: 82 }) : image.jpeg({ quality: 82, mozjpeg: true });
  return new Uint8Array(await output.toBuffer());
}
