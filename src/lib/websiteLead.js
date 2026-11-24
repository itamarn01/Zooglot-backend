// Messages sent when someone fills the contact form on kolotband.co.il:
// the WhatsApp confirmation to the lead, and the two emails (lead + band).
// Everything the visitor typed is untrusted — escape it before it goes into HTML.

const RELATION_EN = { 'כלה': 'Bride', 'חתן': 'Groom', 'הורה': 'Parent', 'מפיק/ה': 'Producer', 'אחר': 'Other' };
const HEAR_EN = {
  'ניגנתם אצל חברים': "You played at a friend's event", 'המלצה': 'Recommendation', 'גוגל': 'Google', 'אחר': 'Other',
  Youtube: 'YouTube',
};

const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// "2027-05-14" → "14/05/2027" (the way the band writes dates)
function prettyDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso || '');
}

const LABELS = {
  he: {
    contact_name: 'שם', relation: 'קרבה לאירוע', event_date: 'תאריך האירוע', event_location: 'מיקום האירוע',
    phone1: 'טלפון', email: 'מייל', hear_about_us: 'איך שמעתם עלינו', referrer: 'מי המליץ', notes: 'הערות',
  },
  en: {
    contact_name: 'Name', relation: 'Relation to the event', event_date: 'Event date', event_location: 'Location',
    phone1: 'Phone', email: 'Email', hear_about_us: 'How you heard about us', referrer: 'Recommended by', notes: 'Notes',
  },
};

// The fields as the visitor should see them back: in their language, in form order.
function summaryRows(lang, d) {
  const L = LABELS[lang] || LABELS.he;
  const show = (key, v) => {
    if (v === undefined || v === null || v === '') return null;
    let val = v;
    if (key === 'event_date') val = prettyDate(v);
    if (lang === 'en' && key === 'relation') val = RELATION_EN[v] || v;
    if (lang === 'en' && key === 'hear_about_us') val = HEAR_EN[v] || v;
    return [L[key], String(val)];
  };
  return ['contact_name', 'relation', 'event_date', 'event_location', 'phone1', 'email', 'hear_about_us', 'referrer', 'notes']
    .map(k => show(k, d[k])).filter(Boolean);
}

// A short thank-you. The visitor just typed their details, so they aren't echoed back.
function whatsappText(lang, d) {
  const first = String(d.contact_name || '').trim().split(/\s+/)[0] || '';
  if (lang === 'en') {
    return [
      `Hi${first ? ' ' + first : ''}! 🎶`,
      'Thank you for contacting *KOLOT* through our website 💙',
      "We've got your details and we'll get back to you very soon.",
      '',
      "Can't wait to celebrate with you!",
      '— The KOLOT team 🎷',
    ].join('\n');
  }
  return [
    `היי${first ? ' ' + first : ''}! 🎶`,
    'תודה שפניתם ללהקת *קולות* דרך האתר 💙',
    'קיבלנו את הפרטים ונחזור אליכם בהקדם.',
    '',
    'מחכים כבר לחגוג איתכם!',
    '— צוות קולות 🎷',
  ].join('\n');
}

// ---- email ----
// The website's look: near-black, white text, yellow #F7C11E as the only accent.
// Gmail drops <html>/<body> attributes, so direction and alignment are set on every
// table and cell; layout is tables + inline styles so Gmail/Outlook/Apple Mail agree.
const C = { bg: '#0a0a0a', card: '#141414', line: '#262626', text: '#ffffff', muted: '#9a9a9a', accent: '#f7c11e', onAccent: '#0a0a0a' };
const FONT = "'Assistant',Arial,Helvetica,sans-serif";
const BAND_WA = '972555081080';
// the white logo from the site's hero, as a PNG (mail clients don't show SVG/WebP); hosted by the website
const LOGO_URL = process.env.WEBSITE_LEAD_LOGO_URL || 'https://www.kolotband.co.il/media/email/kolot-logo.png';

const side = (lang) => (lang === 'en' ? { dir: 'ltr', align: 'left' } : { dir: 'rtl', align: 'right' });

function shell(lang, preheader, inner) {
  const { dir, align } = side(lang);
  return `<!doctype html>
<html lang="${lang === 'en' ? 'en' : 'he'}" dir="${dir}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark">
<link href="https://fonts.googleapis.com/css2?family=Assistant:wght@400;600;800&display=swap" rel="stylesheet"></head>
<body style="margin:0;padding:0;background:${C.bg};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" dir="${dir}" bgcolor="${C.bg}" style="background:${C.bg};">
<tr><td align="center" style="padding:32px 14px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" dir="${dir}" style="max-width:600px;font-family:${FONT};color:${C.text};direction:${dir};text-align:${align};">
  <tr><td dir="${dir}" style="text-align:${align};padding:0 0 28px;">
    <img src="${LOGO_URL}" width="120" height="119" alt="KOLOT · TURN IT UP." style="display:inline-block;width:120px;height:auto;border:0;outline:none;text-decoration:none;color:${C.accent};font-family:${FONT};font-size:28px;font-weight:800;">
  </td></tr>
  ${inner}
  <tr><td dir="${dir}" style="text-align:${align};padding:32px 0 0;border-top:1px solid ${C.line};font-size:12px;line-height:1.7;color:${C.muted};font-family:${FONT};">
    KOLOT · <a href="https://kolotband.co.il" style="color:${C.muted};text-decoration:underline;">kolotband.co.il</a> · <span dir="ltr">055-5081080</span>
  </td></tr>
</table>
</td></tr></table></body></html>`;
}

// one full-width row of the outer layout
const row = (lang, html, pad = '0 0 24px') => {
  const { dir, align } = side(lang);
  return `<tr><td dir="${dir}" style="text-align:${align};padding:${pad};font-family:${FONT};">${html}</td></tr>`;
};

// Hebrew letters are never spaced out; Latin caps are
const track = (lang, px) => (lang === 'en' ? px : 0);
const eyebrow = (lang, t) => `<div style="font-size:13px;font-weight:600;letter-spacing:${track(lang, 2)}px;color:${C.accent};margin:0 0 8px;">${esc(t)}</div>`;
const heading = (t) => `<div style="font-size:30px;font-weight:800;line-height:1.15;color:${C.text};margin:0;">${t}</div>`;
const para = (t) => `<div style="font-size:16px;line-height:1.65;color:${C.text};margin:0;">${t}</div>`;

// label / value list, aligned to the reading side
function details(lang, rows) {
  const { dir, align } = side(lang);
  if (!rows.length) return '';
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" dir="${dir}" style="border-collapse:collapse;">
${rows.map(([k, v, ltr]) => `<tr>
  <td dir="${dir}" valign="top" style="text-align:${align};padding:12px 0;border-bottom:1px solid ${C.line};font-size:13px;color:${C.muted};white-space:nowrap;width:1%;padding-${align === 'right' ? 'left' : 'right'}:24px;font-family:${FONT};">${esc(k)}</td>
  <td dir="${ltr ? 'ltr' : dir}" valign="top" style="text-align:${align};padding:12px 0;border-bottom:1px solid ${C.line};font-size:16px;color:${C.text};white-space:pre-wrap;font-family:${FONT};">${v}</td>
</tr>`).join('\n')}
</table>`;
}

// the two facts that matter first: when and where
function keyFacts(lang, d) {
  const { dir, align } = side(lang);
  const L = LABELS[lang] || LABELS.he;
  const days = daysUntil(d.event_date);
  const when = d.event_date
    ? `${esc(prettyDate(d.event_date))}${days !== null && days >= 0 ? `<div style="font-size:13px;font-weight:400;color:${C.muted};margin-top:4px;">${lang === 'en' ? `in ${days} days` : `בעוד ${days} ימים`}</div>` : ''}`
    : `<span style="color:${C.muted};font-weight:400;">${lang === 'en' ? 'No date yet' : 'עוד לא נקבע'}</span>`;
  const where = d.event_location ? esc(d.event_location) : `<span style="color:${C.muted};font-weight:400;">${lang === 'en' ? 'Not set yet' : 'עוד לא נקבע'}</span>`;
  const cell = (label, value) => `<td dir="${dir}" valign="top" width="50%" style="text-align:${align};background:${C.card};border-top:3px solid ${C.accent};padding:16px 18px;font-family:${FONT};">
    <div style="font-size:12px;letter-spacing:${track(lang, 1)}px;color:${C.muted};margin-bottom:6px;">${esc(label)}</div>
    <div style="font-size:18px;font-weight:700;line-height:1.35;color:${C.text};">${value}</div></td>`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" dir="${dir}"><tr>
  ${cell(L.event_date, when)}<td width="10" style="width:10px;font-size:0;">&nbsp;</td>${cell(L.event_location, where)}
</tr></table>`;
}

function notesCard(lang, label, text) {
  const { dir, align } = side(lang);
  if (!text) return '';
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" dir="${dir}"><tr>
  <td dir="${dir}" style="text-align:${align};background:${C.card};border-${align}:3px solid ${C.accent};padding:16px 18px;font-family:${FONT};">
    <div style="font-size:12px;letter-spacing:${track(lang, 1)}px;color:${C.muted};margin-bottom:6px;">${esc(label)}</div>
    <div style="font-size:16px;line-height:1.65;color:${C.text};white-space:pre-wrap;">${esc(text)}</div>
  </td></tr></table>`;
}

const button = (lang, href, label, style = 'primary') => {
  const gap = lang === 'en' ? '0 8px 8px 0' : '0 0 8px 8px'; // space after each button, on the reading side
  const s = {
    primary: `background:${C.accent};color:${C.onAccent};border:2px solid ${C.accent};`,
    ghost: `background:transparent;color:${C.text};border:2px solid ${C.text};`,
  }[style];
  return `<a href="${esc(href)}" style="display:inline-block;${s}text-decoration:none;font-family:${FONT};font-size:15px;font-weight:700;padding:12px 24px;border-radius:999px;margin:${gap};">${esc(label)}</a>`;
};

function daysUntil(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!m) return null;
  const today = new Date(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date()));
  return Math.round((Date.UTC(+m[1], m[2] - 1, +m[3]) - today.getTime()) / 86400000);
}

const waLink = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '');
  const intl = digits.startsWith('972') || String(phone || '').trim().startsWith('+') || digits.startsWith('00')
    ? digits.replace(/^00/, '')
    : digits.replace(/^0/, '972');
  return `https://wa.me/${intl}`;
};

function leadEmail(lang, d) {
  const L = LABELS[lang] || LABELS.he;
  const first = String(d.contact_name || '').trim().split(/\s+/)[0] || '';
  const rows = [];
  if (d.relation) rows.push([L.relation, esc(lang === 'en' ? RELATION_EN[d.relation] || d.relation : d.relation)]);
  if (d.phone1) rows.push([L.phone1, esc(d.phone1), true]);
  if (d.email) rows.push([L.email, esc(d.email), true]);
  const en = lang === 'en';
  const inner = [
    row(lang, eyebrow(lang, en ? 'WE GOT YOUR REQUEST' : 'הפנייה התקבלה') + heading(`${en ? 'Thank you' : 'תודה'}${first ? (en ? ', ' : ' ') + esc(first) : ''}!`), '0 0 16px'),
    row(lang, para(en
      ? "We've received your details and someone from the band will get back to you very soon. Here's what you sent us:"
      : 'קיבלנו את הפרטים ומישהו מהלהקה יחזור אליכם בהקדם. אלה הפרטים ששלחתם:')),
    row(lang, keyFacts(lang, d), '0 0 16px'),
    row(lang, details(lang, rows)),
    row(lang, notesCard(lang, L.notes, d.notes)),
    row(lang, para(en ? 'Want to add something? Just reply to this email or message us on WhatsApp.' : 'רוצים להוסיף משהו? פשוט השיבו למייל הזה או כתבו לנו בוואטסאפ.'), '0 0 16px'),
    row(lang, button(lang, waLink(BAND_WA), en ? 'WhatsApp us' : 'לוואטסאפ של הלהקה'), '0 0 32px'),
  ].join('\n');
  return {
    subject: en ? 'Thank you for contacting KOLOT 🎶' : 'תודה שפניתם ללהקת קולות 🎶',
    html: shell(lang, en ? "We've got your details and will be in touch soon." : 'קיבלנו את הפרטים ונחזור אליכם בהקדם.', inner),
  };
}

function bandEmail(d, meta) {
  const L = LABELS.he;
  const rows = [];
  if (d.phone1) rows.push([L.phone1, `<a href="tel:${esc(String(d.phone1).replace(/[^\d+]/g, ''))}" style="color:${C.text};text-decoration:none;">${esc(d.phone1)}</a>`, true]);
  if (d.email) rows.push([L.email, `<a href="mailto:${esc(d.email)}" style="color:${C.text};text-decoration:none;">${esc(d.email)}</a>`, true]);
  if (d.hear_about_us) rows.push([L.hear_about_us, esc(d.hear_about_us)]);
  if (d.referrer) rows.push([L.referrer, esc(d.referrer)]);

  const meta3 = [
    meta.lang === 'en' ? 'טופס באנגלית' : 'טופס בעברית',
    meta.page && `עמוד: ${meta.page}`,
    `וואטסאפ אוטומטי: ${meta.whatsapp}`,
  ].filter(Boolean).map(esc).join(' &nbsp;·&nbsp; ');

  const inner = [
    row('he', eyebrow('he', 'ליד חדש מהאתר') + heading(esc(d.contact_name || d.phone1 || 'ליד חדש'))
      + (d.relation ? `<div style="font-size:16px;color:${C.muted};margin-top:6px;">${esc(d.relation)}</div>` : ''), '0 0 20px'),
    row('he', keyFacts('he', d), '0 0 20px'),
    row('he', details('he', rows)),
    row('he', notesCard('he', L.notes, d.notes)),
    row('he', button('he', waLink(d.phone1), 'וואטסאפ ללקוח')
      + button('he', `tel:${String(d.phone1 || '').replace(/[^\d+]/g, '')}`, 'חיוג', 'ghost')
      + (meta.leadUrl ? button('he', meta.leadUrl, 'פתיחה ב-Zooglot', 'ghost') : ''), '0 0 20px'),
    row('he', `<div style="font-size:12px;line-height:1.7;color:${C.muted};">${meta3}</div>`, '0 0 28px'),
  ].join('\n');

  return {
    subject: `🌐 ליד חדש מהאתר: ${d.contact_name || d.phone1 || ''}`,
    html: shell('he', [d.event_date && prettyDate(d.event_date), d.event_location].filter(Boolean).join(' · ') || 'ליד חדש מהאתר', inner),
  };
}

module.exports = { whatsappText, leadEmail, bandEmail, summaryRows, prettyDate, esc };
