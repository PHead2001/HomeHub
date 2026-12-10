import { writeFileSync } from 'node:fs';

// A fake camera for the scanner (audit 3 EH-7): Chromium plays a Y4M file as the camera
// (`--use-fake-device-for-media-stream --use-file-for-fake-video-capture=<file>`), so the
// real decoder reads real frames: camera start-up, the formats it decodes and repeated scans
// are tested end to end. The barcodes are drawn here from their published encodings (EAN-13,
// EAN-8, UPC-A, UPC-E, Code 128 code set C), and QR codes from the app's own encoder
// (src/lib/qr-code.ts); tests/unit/fake-camera-barcodes.test.ts decodes every one with
// @zxing/library, so a drawing mistake fails there first. A real camera on the
// wall tablet (focus, glare, a curved package) is not covered.

const L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
const R = L.map((code) => [...code].map((bit) => (bit === '0' ? '1' : '0')).join(''));
const G = R.map((code) => [...code].reverse().join(''));
/** EAN-13: the first digit picks odd (L) or even (G) parity for the left six. */
const EAN13_PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];
/** UPC-E, number system 0: the check digit picks the parity of the six (E = even, G codes). */
const UPCE_PARITY = ['EEEOOO', 'EEOEOO', 'EEOOEO', 'EEOOOE', 'EOEEOO', 'EOOEEO', 'EOOOEE', 'EOEOEO', 'EOEOOE', 'EOOEOE'];
/** Code 128 symbol widths (bar, space, bar, …), values 0 to 106. */
const CODE128 = (
  '212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 221312 231212 112232 122132 122231 113222 123122 123221 223211 221132 '
  + '221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 212123 212321 232121 111323 131123 131321 112313 132113 132311 211313 '
  + '231113 231311 112133 112331 132131 113123 113321 133121 313121 211331 231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 '
  + '314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 '
  + '111242 121142 121241 114212 124112 124211 411212 421112 421211 212141 214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 '
  + '114131 311141 411131 211412 211214 211232 2331112'
).split(' ');

const digits = (text: string) => [...text].map(Number);

export type FakeBarcodeFormat = 'EAN_13' | 'EAN_8' | 'UPC_A' | 'UPC_E' | 'CODE_128';

/** The modules (true = bar) of a barcode, without the quiet zone. */
export function barcodeModules(format: FakeBarcodeFormat, text: string): boolean[] {
  let bits: string;
  if (format === 'EAN_13' || format === 'UPC_A') {
    const d = digits(format === 'UPC_A' ? `0${text}` : text);
    if (d.length !== 13) throw new Error(`${format} needs ${format === 'UPC_A' ? 12 : 13} digits`);
    const parity = EAN13_PARITY[d[0]];
    bits = '101' + d.slice(1, 7).map((n, i) => (parity[i] === 'L' ? L[n] : G[n])).join('') + '01010' + d.slice(7).map((n) => R[n]).join('') + '101';
  } else if (format === 'EAN_8') {
    const d = digits(text);
    if (d.length !== 8) throw new Error('EAN_8 needs 8 digits');
    bits = '101' + d.slice(0, 4).map((n) => L[n]).join('') + '01010' + d.slice(4).map((n) => R[n]).join('') + '101';
  } else if (format === 'UPC_E') {
    const d = digits(text);
    if (d.length !== 8 || d[0] !== 0) throw new Error('UPC_E needs 8 digits, number system 0');
    const parity = UPCE_PARITY[d[7]];
    bits = '101' + d.slice(1, 7).map((n, i) => (parity[i] === 'E' ? G[n] : L[n])).join('') + '010101';
  } else {
    if (!/^(\d\d)+$/.test(text)) throw new Error('CODE_128 here is code set C: an even number of digits');
    const values = [105, ...(text.match(/\d\d/g) ?? []).map(Number)];
    const check = values.reduce((sum, value, i) => sum + value * (i === 0 ? 1 : i), 0) % 103;
    bits = [...values, check, 106].map((value) => [...CODE128[value]].map((width, i) => (i % 2 === 0 ? '1' : '0').repeat(Number(width))).join('')).join('');
  }
  return [...bits].map((bit) => bit === '1');
}

export const FRAME_WIDTH = 480;
export const FRAME_HEIGHT = 270;
const WHITE = 235;
const BLACK = 16;

/** One grey frame (the luma plane): a barcode drawn in the middle, or blank paper. */
export function drawFrame(modules: boolean[] | null, moduleWidth = 3): Uint8Array {
  const luma = new Uint8Array(FRAME_WIDTH * FRAME_HEIGHT).fill(WHITE);
  if (!modules) return luma;
  const width = modules.length * moduleWidth;
  if (width + 20 * moduleWidth > FRAME_WIDTH) throw new Error('barcode too wide for the frame');
  const left = Math.floor((FRAME_WIDTH - width) / 2);
  const top = Math.floor(FRAME_HEIGHT * 0.2);
  const bottom = Math.floor(FRAME_HEIGHT * 0.8);
  for (let y = top; y < bottom; y += 1) {
    for (let m = 0; m < modules.length; m += 1) {
      if (!modules[m]) continue;
      luma.fill(BLACK, y * FRAME_WIDTH + left + m * moduleWidth, y * FRAME_WIDTH + left + (m + 1) * moduleWidth);
    }
  }
  return luma;
}

/** One grey frame with a QR code (`size` × `size` modules, row-major `dark`) in the middle, 4-module quiet zone. */
export function drawQrFrame({ size, dark }: { size: number; dark: boolean[] }, moduleWidth = 5): Uint8Array {
  const luma = new Uint8Array(FRAME_WIDTH * FRAME_HEIGHT).fill(WHITE);
  const side = size * moduleWidth;
  if (side + 8 * moduleWidth > FRAME_HEIGHT) throw new Error('QR code too big for the frame');
  const left = Math.floor((FRAME_WIDTH - side) / 2);
  const top = Math.floor((FRAME_HEIGHT - side) / 2);
  for (let y = 0; y < side; y += 1) {
    const row = Math.floor(y / moduleWidth);
    for (let x = 0; x < size; x += 1) {
      if (dark[row * size + x]) luma.fill(BLACK, (top + y) * FRAME_WIDTH + left + x * moduleWidth, (top + y) * FRAME_WIDTH + left + (x + 1) * moduleWidth);
    }
  }
  return luma;
}

export const FAKE_CAMERA_FPS = 5;

/** Writes the frames as a Y4M video (4:2:0, grey) for Chromium's fake camera; it loops. */
export function writeY4m(path: string, frames: Uint8Array[]): void {
  const chroma = Buffer.alloc((FRAME_WIDTH / 2) * (FRAME_HEIGHT / 2) * 2, 128);
  const parts: Buffer[] = [Buffer.from(`YUV4MPEG2 W${FRAME_WIDTH} H${FRAME_HEIGHT} F${FAKE_CAMERA_FPS}:1 Ip A1:1 C420jpeg\n`)];
  for (const frame of frames) parts.push(Buffer.from('FRAME\n'), Buffer.from(frame), chroma);
  writeFileSync(path, Buffer.concat(parts));
}

/** Chromium flags that make `path` the camera, permission granted. */
export const fakeCameraArgs = (path: string) => ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${path}`];
