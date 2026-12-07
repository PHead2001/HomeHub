/**
 * The wall tablet's product photo on the scan card (SH3-23; docs/modules/barcode-library/README.md,
 * "Tablet photos"). Pure: the limits the tablet shrinks a photo to before sending its bytes to the
 * server (`uploadLibraryPhotoFromTabletAction`), which checks them again. Under Next's 1 MB Server
 * Action body once base64 adds its third.
 */

/** Largest photo a tablet sends (bytes, before base64). */
export const TABLET_PHOTO_MAX_BYTES = 640 * 1024;
/** The longer edge a tablet photo is shrunk to (px), as the Library page's own photos. */
export const TABLET_PHOTO_MAX_EDGE = 1024;

export const TABLET_PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type TabletPhotoType = (typeof TABLET_PHOTO_TYPES)[number];

/** Whether a shrunk photo can be sent as it is (one of the three types, within the size). */
export const tabletPhotoSendable = (file: { type: string; size: number }): file is { type: TabletPhotoType; size: number } =>
  (TABLET_PHOTO_TYPES as readonly string[]).includes(file.type) && file.size > 0 && file.size <= TABLET_PHOTO_MAX_BYTES;
