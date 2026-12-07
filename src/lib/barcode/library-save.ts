/**
 * Counting library scans (BL-23). Saving an Open Food Facts find to the library (BL-19) is
 * the server's create-only library save (audit 3 EH-23, `saveProductToLibraryAction`),
 * queued as `library.save` in the personal scanner queue; the scan card remembers a product inside
 * its own action instead (BL3-3).
 */
import { doc, increment, serverTimestamp, updateDoc } from 'firebase/firestore';
import { db } from '@/lib/firebase';

/**
 * Counts a scan that found a saved product (BL-23): `scanCount` + 1 and
 * `lastScannedAt` = server time, the only update the rules allow on these
 * fields. Best effort and not awaited: it queues offline, and a refused write
 * (a member without `shopping.edit`, a product deleted meanwhile) is ignored.
 */
export function countLibraryScan(householdId: string, productId: string): void {
  void updateDoc(doc(db, 'households', householdId, 'barcode-library', productId), {
    scanCount: increment(1),
    lastScannedAt: serverTimestamp(),
  }).catch(() => undefined);
}
