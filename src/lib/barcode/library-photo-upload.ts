'use client';

import { getDownloadURL, ref, uploadBytes } from 'firebase/storage';
import { auth, storage } from '@/lib/firebase';

export type UploadedProductPhoto = { imageUrl: string; imagePath: string };

/**
 * Uploads a product photo (already downscaled, `downscaleImage`) to the household's Barcode
 * Library folder in Storage (`households/{householdId}/barcode-library/{uuid}.{ext}`, which the
 * Storage rules allow for members) and answers its download URL and path. Shared by the Library
 * page's Add and Edit and the scan card's optional photo (SH3-23). The uploader is recorded in the
 * object's metadata (`uploadedByUid`): the server's Undo of a card that remembered the product
 * deletes the photo only when the person undoing it uploaded it (`removeUndonePhoto`).
 */
export async function uploadLibraryPhoto(householdId: string, photoFile: File): Promise<UploadedProductPhoto> {
  const fileExtension = photoFile.name.split('.').pop() || 'jpg';
  const fileName = `${crypto.randomUUID()}.${fileExtension}`;
  const storageRef = ref(storage, `households/${householdId}/barcode-library/${fileName}`);
  const uploadedByUid = auth.currentUser?.uid;
  await uploadBytes(storageRef, photoFile, { contentType: photoFile.type || 'image/jpeg', ...(uploadedByUid ? { customMetadata: { uploadedByUid } } : {}) });
  return { imageUrl: await getDownloadURL(storageRef), imagePath: storageRef.fullPath };
}
