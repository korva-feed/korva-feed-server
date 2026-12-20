/**
 * Vendor list unwrapping.
 * PitchAPI answers `{ data: { matches: [...] } }` and `{ data: { leagues: [...] } }`,
 * older responses came back as a bare array or under a top-level key. Every
 * adapter goes through here so a shape change is handled in one place.
 */
export function unwrapList(body, key) {
  if (Array.isArray(body)) return body;
  const data = body && typeof body === 'object' ? body.data : undefined;
  const candidates = [
    data && typeof data === 'object' ? data[key] : undefined,
    body && typeof body === 'object' ? body[key] : undefined,
    Array.isArray(data) ? data : undefined,
  ];
  for (const c of candidates) if (Array.isArray(c)) return c;
  return [];
}
