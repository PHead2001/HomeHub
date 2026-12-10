import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BarcodeFormat, BinaryBitmap, DecodeHintType, HybridBinarizer, MultiFormatReader, RGBLuminanceSource } from '@zxing/library';
import { SCAN_FORMATS } from '../../src/lib/barcode/scanner-camera';
import { qrModules } from '../../src/lib/qr-code';
import { barcodeModules, drawFrame, drawQrFrame, FRAME_HEIGHT, FRAME_WIDTH, type FakeBarcodeFormat } from '../e2e/fake-camera';
import { CAMERA_CODES } from '../e2e/fake-camera-codes';

// The e2e fake camera (audit 3 EH-7, tests/e2e/barcode-camera.spec.ts) draws its barcodes
// itself: each one must decode, with the scanner's own format list, to the text the e2e test
// expects, so a camera test that fails points at the app and not at the drawing.
//
// UPC-E is the exception: @zxing/library's UPC-E reader (0.20 to 0.23) decodes the six digits
// but drops the number system and check digit (it fills a copy of its result), so its checksum
// never passes and no UPC-E is ever returned. A UPC-E is typed. When this test fails because
// the library reads it, the scanner reads UPC-E from the camera: update the barcode library
// README and the camera e2e test.

const decode = (luma: Uint8Array) => {
  const reader = new MultiFormatReader();
  reader.setHints(new Map([[DecodeHintType.POSSIBLE_FORMATS, SCAN_FORMATS.map((name) => BarcodeFormat[name])]]));
  return reader.decode(new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(new Uint8ClampedArray(luma.buffer, luma.byteOffset, luma.length), FRAME_WIDTH, FRAME_HEIGHT))));
};

describe('fake camera barcodes', () => {
  test('cover every format the scanner decodes', () => {
    assert.deepEqual([...new Set(CAMERA_CODES.map((entry) => entry.format))].sort(), [...SCAN_FORMATS].sort());
  });

  test('UPC-E is not read by the decoder (a library limitation, see above)', () => {
    const upce = CAMERA_CODES.find((entry) => entry.format === 'UPC_E')!;
    assert.throws(() => decode(drawFrame(barcodeModules('UPC_E', upce.text))));
    // The drawing is right: the same digits expanded to UPC-A (01234500006, check 5) read.
    assert.equal(decode(drawFrame(barcodeModules('UPC_A', '012345000065'))).getText(), '012345000065');
  });

  for (const { format, text, reads } of CAMERA_CODES.filter((entry) => entry.format !== 'UPC_E')) {
    test(`${format} ${text} decodes as ${reads}`, () => {
      const result = decode(drawFrame(barcodeModules(format as FakeBarcodeFormat, text)));
      assert.equal(BarcodeFormat[result.getBarcodeFormat()], format);
      assert.equal(result.getText(), reads);
    });
  }

  test('the setup QR frame decodes to its link (devices-setup-camera.spec.ts)', () => {
    const link = 'http://127.0.0.1:9002/setup#code=ZZZZ-ZZZZ-ZZ';
    const luma = drawQrFrame(qrModules(link));
    const reader = new MultiFormatReader();
    const result = reader.decode(new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(new Uint8ClampedArray(luma.buffer, luma.byteOffset, luma.length), FRAME_WIDTH, FRAME_HEIGHT))));
    assert.equal(BarcodeFormat[result.getBarcodeFormat()], 'QR_CODE');
    assert.equal(result.getText(), link);
  });

  test('blank paper decodes as nothing', () => {
    assert.throws(() => decode(drawFrame(null)));
  });
});
