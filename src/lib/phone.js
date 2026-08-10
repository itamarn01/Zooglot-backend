// Canonical key for comparing two phone numbers. The same line reaches us
// written many ways — 0506712068, 972506712068, +972-50-671-2068, 506712068 —
// and they must all collapse to one key or the same person looks like two.
//
// Deliberately identical to the frontend's phoneKey (frontend/js/phone.js): the
// board's duplicate detection and the server's WhatsApp matching have to agree
// on what "the same number" means, or a thread lands on a record the board
// never grouped.
function phoneKey(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('972')) d = '0' + d.slice(3);
  else if (d.length === 9 && !d.startsWith('0')) d = '0' + d; // 5XXXXXXXX → 05XXXXXXXX
  // too short to be a real number — don't let '12' pair unrelated people
  return d.length >= 7 ? d : '';
}

// Every spelling of one number that might be sitting in a `from_number` column.
// WhatsApp stores E.164 without the plus (972501112233); the CRM stores whatever
// was typed. Used to query rows written by the other half of the system.
function phoneVariants(raw) {
  const key = phoneKey(raw);
  if (!key) return [];
  const out = new Set([key, String(raw || '')]);
  if (key.startsWith('0')) {
    const intl = '972' + key.slice(1);
    out.add(intl);
    out.add('+' + intl);
    out.add(key.slice(1));
  }
  return [...out].filter(Boolean);
}

module.exports = { phoneKey, phoneVariants };
