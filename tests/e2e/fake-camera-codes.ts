// The barcodes the fake camera shows (tests/e2e/fake-camera.ts): one of each format the
// scanner decodes, every check digit valid, none in the lookup fixtures. `reads` is the text
// the decoder reports (checked by tests/unit/fake-camera-barcodes.test.ts).
export const CAMERA_CODES = [
  { format: 'EAN_13', text: '4006381333931', reads: '4006381333931' },
  { format: 'EAN_8', text: '96385074', reads: '96385074' },
  { format: 'UPC_A', text: '036000291452', reads: '036000291452' },
  { format: 'UPC_E', text: '01234565', reads: '01234565' },
  { format: 'CODE_128', text: '12345678901234', reads: '12345678901234' },
] as const;
