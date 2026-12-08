// Customer names on printed reports carry 「様」 (武田 和義 → 武田 和義 様).
// Same rule as app/lib/honorific.ts; file names keep the plain name.
function withSama(name) {
  const n = String(name ?? "").trim();
  if (!n) return "";
  return /様$/.test(n) ? n : `${n} 様`;
}

module.exports = { withSama };
