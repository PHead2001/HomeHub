'use client';

import { useEffect, useState } from 'react';
import { collection, onSnapshot } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { storedNutrition, type NutriScore } from './nutrition';
import { cardProductFields, type CardProductFields } from './library-writes';

/** A saved product as the device holds it: name, photo, BL-22 facts and the scan card's fields (SH3-22). */
export type LibraryPhoto = { name: string; imageUrl?: string; allergens?: string[]; nutriScore?: NutriScore | null } & CardProductFields;
type PhotoState = { householdId: string; photos: ReadonlyMap<string, LibraryPhoto> } | null;

/**
 * Live map of the household's Barcode Library products (name and photo) by
 * barcode (one listener), so shopping rows (`rowPhoto`) and pantry tiles
 * (`productPhotoForName`) show a product's current photo. Null while the
 * first snapshot is pending, after a failed read, or for another household.
 */
export function useLibraryPhotos(householdId: string | null): ReadonlyMap<string, LibraryPhoto> | null {
  const [state, setState] = useState<PhotoState>(null);
  useEffect(() => {
    if (!householdId) return;
    return onSnapshot(
      collection(db, 'households', householdId, 'barcode-library'),
      (snapshot) => {
        const photos = new Map<string, LibraryPhoto>();
        snapshot.docs.forEach((document) => {
          const imageUrl = document.get('imageUrl');
          const name = document.get('name');
          // BL-22: allergens and Nutri-Score for the rows' chips.
          const { allergens, nutriScore } = storedNutrition({ allergens: document.get('allergens'), nutriScore: document.get('nutriScore') });
          // SH3-22: the household's brand, package text, aisle and shelf, so an on-device hit
          // prefills the scan card with the household's corrections.
          photos.set(document.id, { name: typeof name === 'string' ? name : '', imageUrl: typeof imageUrl === 'string' ? imageUrl : '', allergens, nutriScore, ...cardProductFields(document.data()) });
        });
        setState({ householdId, photos });
      },
      // A failed read only drops back to the stored URLs (rows hide a broken image).
      () => setState(null),
    );
  }, [householdId]);
  return state && state.householdId === householdId ? state.photos : null;
}
