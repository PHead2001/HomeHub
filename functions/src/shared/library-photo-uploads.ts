// Product photos a wall tablet sends with the scan card (SH3-23,
// docs/modules/barcode-library/README.md, "Tablet photos"). A tablet has no
// Storage access: the server decodes the photo, writes it under the household's
// barcode-library folder and records an upload ticket in Firestore. The card's
// Put in pantry or Add to list takes the ticket in its own transaction (the
// photo then belongs to the product it saved); Skip, an action that did not
// take it, or hourly upkeep once it has expired removes the ticket and its
// photo. Pure constants and checks, shared by the server
// (src/lib/server/library-photo-uploads.ts), upkeep and the tests.

/** Firestore folder of the tickets, under households/{id}/. */
export const LIBRARY_PHOTO_UPLOAD_FOLDER = "library-photo-uploads";

/** Storage folder of the product photos, under households/{id}/. */
export const LIBRARY_PHOTO_FOLDER = "barcode-library";

/**
 * File name prefix of a photo a tablet sent (one path segment: the library's
 * rules allow no subfolder).
 */
export const TABLET_PHOTO_PREFIX = "tablet-";

/**
 * A ticket a card action has not taken within this long is expired: the
 * action saves the product without the photo and upkeep removes both.
 */
export const LIBRARY_PHOTO_UPLOAD_TTL_MS = 15 * 60 * 1000;

/** Most expired tickets one upkeep run removes in one household. */
export const LIBRARY_PHOTO_SWEEP_LIMIT = 100;

/**
 * Whether a path is a tablet photo of this household's library folder.
 * @param {unknown} path Object path.
 * @param {string} householdId Household id.
 * @return {boolean} A tablet photo path.
 */
export const isTabletPhotoPath = (
  path: unknown,
  householdId: string,
): path is string => typeof path === "string" &&
  path.length <= 512 &&
  path.startsWith(
    `households/${householdId}/${LIBRARY_PHOTO_FOLDER}/${TABLET_PHOTO_PREFIX}`,
  ) &&
  !path.slice(`households/${householdId}/${LIBRARY_PHOTO_FOLDER}/`.length)
    .includes("/");
