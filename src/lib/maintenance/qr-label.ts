// QR labels (MA-31): the QR code for an asset's or vehicle's deep link
// (`maintenanceDeepLink`, in `label-link.ts` and re-exported here) as an SVG path.
// The QR matrix comes from @zxing/library's encoder (also used for the device
// setup QR); it runs without a DOM, so it is unit tested
// (tests/unit/maintenance-insights-qr.test.ts), which decodes the drawn code.
// Imported only by the print label, which loads when its dialog opens (audit 3 EH-7).
import { EncodeHintType, QRCodeDecoderErrorCorrectionLevel, QRCodeEncoder } from '@zxing/library';

export { maintenanceDeepLink, type LabelTarget } from './label-link';

/** Modules of white space around the code, as the QR standard asks. */
export const QR_QUIET_ZONE = 4;

export type QrMatrix = { size: number; dark: boolean[][] };

/** The QR modules for `text` (error correction M, UTF-8), row by row. */
export function qrMatrix(text: string): QrMatrix {
  const hints = new Map<EncodeHintType, unknown>([[EncodeHintType.CHARACTER_SET, 'UTF-8']]);
  const matrix = QRCodeEncoder.encode(text, QRCodeDecoderErrorCorrectionLevel.M, hints).getMatrix();
  const size = matrix.getWidth();
  const dark = Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => matrix.get(x, y) === 1));
  return { size, dark };
}

/**
 * One SVG path drawing every dark module as a 1×1 square, offset by the quiet
 * zone; `viewBox` is `0 0 side side`. Each dark run on a row is one rectangle.
 */
export function qrSvg(text: string): { path: string; side: number } {
  const { size, dark } = qrMatrix(text);
  const parts: string[] = [];
  for (let y = 0; y < size; y += 1) {
    let x = 0;
    while (x < size) {
      if (!dark[y][x]) {
        x += 1;
        continue;
      }
      const start = x;
      while (x < size && dark[y][x]) x += 1;
      parts.push(`M${start + QR_QUIET_ZONE} ${y + QR_QUIET_ZONE}h${x - start}v1h-${x - start}z`);
    }
  }
  return { path: parts.join(''), side: size + QR_QUIET_ZONE * 2 };
}
