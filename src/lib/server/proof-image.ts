import 'server-only';

import sharp from 'sharp';
import { MAX_PROOF_BYTES, type ProofImageType } from '@/lib/chores/proof';

/**
 * Audit 3 HH-12: a proof photo is decoded on the server before anyone but its uploader may see
 * it. The bytes must be the declared format (the file's own signature, not its name or the
 * content type it was uploaded with), a single still image within the size and pixel limits,
 * and every pixel must decode. libvips (sharp) refuses anything larger than
 * `MAX_PROOF_PIXELS` before decoding it.
 */
export const MAX_PROOF_EDGE = 4096;
export const MAX_PROOF_PIXELS = MAX_PROOF_EDGE * MAX_PROOF_EDGE;

const FORMAT: Record<ProofImageType, string> = { 'image/jpeg': 'jpeg', 'image/png': 'png', 'image/webp': 'webp' };

export type ProofImageCheck =
  | { ok: true; width: number; height: number }
  | { ok: false; reason: 'size' | 'format' | 'dimensions' | 'animated' | 'undecodable' };

export async function validateProofImage(bytes: Uint8Array, declared: ProofImageType): Promise<ProofImageCheck> {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_PROOF_BYTES) return { ok: false, reason: 'size' };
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
