// QR label deep links (MA-31): the link holds only the page and the record id: no token,
// no household id, no credentials. Opening it still needs a signed-in member with
// `maintenance.view`; an id that does not exist (deleted, or another household's) shows the
// page's "no longer available" notice. Kept apart from the QR drawing (`qr-label.ts`) so the
// Maintenance page can build the link without loading the barcode library (audit 3 EH-7).

export type LabelTarget = { type: 'home_asset' | 'vehicle'; id: string };

/**
 * The absolute deep link for a label: `<origin>/maintenance?asset=<id>` or
 * `?vehicle=<id>`, the id URL-encoded. Only the scheme, host and port of
 * `origin` are kept (a path, query, fragment or user name in it is dropped).
 * Null for an origin that is not http(s) or an empty id.
 */
export function maintenanceDeepLink(origin: string, target: LabelTarget): string | null {
  if (!target.id) return null;
  let base: URL;
  try {
    base = new URL(origin);
  } catch {
    return null;
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') return null;
  const key = target.type === 'vehicle' ? 'vehicle' : 'asset';
  return `${base.origin}/maintenance?${key}=${encodeURIComponent(target.id)}`;
}
