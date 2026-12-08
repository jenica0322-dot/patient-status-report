// app/lib/honorific.ts
// Customer names are shown with 「様」 (武田 和義 → 武田 和義 様). Display only:
// the stored name, search and voice matching use the plain name.
export function withSama(name?: string | null): string {
  const n = (name ?? "").trim();
  if (!n) return "";
  return /様$/.test(n) ? n : `${n} 様`;
}
