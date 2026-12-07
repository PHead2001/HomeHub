'use client';

import { getDownloadURL, ref, uploadBytes } from 'firebase/storage';
import { storage } from '@/lib/firebase';

export type UploadedProductPhoto = { imageUrl: string; imagePath: string };

/**
 * Uploads a product photo (already downscaled, `downscaleImage`) to the household's Barcode
 * Library folder in Storage (`households/{householdId}/barcode-library/{uuid}.{ext}`, which the
 * Storage rules allow for members) and answers its download URL and path. Shared by the Library
 * page's Add and Edit and the scan card's optional photo (SH3-23).
 */
export async function uploadLibraryPhoto(householdId: string, photoFile: File): Promise<UploadedProductPhoto> {
  const fileExtension = photoFile.name.split('.').pop() || 'jpg';
  const fileName = `${crypto.randomUUID()}.${fileExtension}`;
  const storageRef = ref(storage, `households/${householdId}/barcode-library/${fileName}`);
  await uploadBytes(storageRef, photoFile, { contentType: photoFile.type || 'image/jpeg' });
  return { imageUrl: await getDownloadURL(storageRef), imagePath: storageRef.fullPath };
}
