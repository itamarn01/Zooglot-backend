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

function whatsappText(lang, d) {
  const first = String(d.contact_name || '').trim().split(/\s+/)[0] || '';
  const rows = summaryRows(lang, d).map(([k, v]) => `• ${k}: ${v}`).join('\n');
  if (lang === 'en') {
    return [
      `Hi${first ? ' ' + first : ''}! 🎶`,
      'Thank you for contacting *KOLOT* through our website 💙',
      "We've got your details and we'll get back to you very soon:",
      '',
      rows,
      '',
      "Can't wait to celebrate with you!",
      '— The KOLOT team 🎷',
    ].join('\n');
  }
  return [
    `היי${first ? ' ' + first : ''}! 🎶`,
    'תודה שפניתם ללהקת *קולות* דרך האתר 💙',
    'קיבלנו את הפרטים ונחזור אליכם בהקדם:',
    '',
    rows,
    '',
    'מחכים כבר לחגוג איתכם!',
    '— צוות קולות 🎷',
  ].join('\n');
}

// ---- email ----
const shell = (lang, title, inner) => `<!doctype html>
<html lang="${lang === 'en' ? 'en' : 'he'}" dir="${lang === 'en' ? 'ltr' : 'rtl'}"><body style="margin:0;background:#000;font-family:Arial,Helvetica,sans-serif;">
<div style="max-width:600px;margin:0 auto;padding:32px 22px;color:#eef7fa;">
  <div style="font-size:30px;font-weight:bold;letter-spacing:4px;color:#87cede;margin-bottom:6px;">KOLOT</div>
  <div style="height:3px;width:80px;background:#f7c11e;margin-bottom:24px;"></div>
  <h2 style="margin:0 0 14px;font-size:22px;color:#fff;">${title}</h2>
  ${inner}
  <p style="color:#7fa3ad;font-size:12px;margin-top:30px;">KOLOT · kolotband.co.il · 055-5081080</p>
</div></body></html>`;

const table = (rows) => `<table role="presentation" style="width:100%;border-collapse:collapse;margin:16px 0;font-size:15px;">
${rows.map(([k, v]) => `<tr><td style="padding:9px 10px;border-bottom:1px solid #1f2d33;color:#87cede;white-space:nowrap;vertical-align:top;">${esc(k)}</td><td style="padding:9px 10px;border-bottom:1px solid #1f2d33;color:#fff;white-space:pre-wrap;">${esc(v)}</td></tr>`).join('\n')}
</table>`;

const button = (href, label, bg = '#f7c11e', fg = '#000') =>
  `<a href="${esc(href)}" style="display:inline-block;background:${bg};color:${fg};text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:999px;margin:6px 4px 0 0;">${esc(label)}</a>`;

const waLink = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '');
  const intl = digits.startsWith('972') ? digits : digits.replace(/^0/, '972');
  return `https://wa.me/${intl}`;
};

function leadEmail(lang, d) {
  const rows = summaryRows(lang, d);
  if (lang === 'en') {
    return {
      subject: 'Thank you for contacting KOLOT 🎶',
      html: shell('en', `Thank you${d.contact_name ? ', ' + esc(d.contact_name) : ''}!`,
        `<p style="font-size:16px;line-height:1.6;">We've received your details and someone from the band will get back to you very soon. Here is what you sent us:</p>
         ${table(rows)}
         <p style="font-size:16px;line-height:1.6;">Want to add something? Just reply to this email or message us on WhatsApp.</p>
         ${button(waLink('972555081080'), 'WhatsApp us')}`),
    };
  }
  return {
    subject: 'תודה שפניתם ללהקת קולות 🎶',
    html: shell('he', `תודה${d.contact_name ? ' ' + esc(d.contact_name) : ''}!`,
      `<p style="font-size:16px;line-height:1.6;">קיבלנו את הפרטים ומישהו מהלהקה יחזור אליכם בהקדם. אלה הפרטים ששלחתם:</p>
       ${table(rows)}
       <p style="font-size:16px;line-height:1.6;">רוצים להוסיף משהו? פשוט השיבו למייל הזה או כתבו לנו בוואטסאפ.</p>
       ${button(waLink('972555081080'), 'לוואטסאפ של הלהקה')}`),
  };
}

function bandEmail(d, meta) {
  const rows = summaryRows('he', d);
  rows.push(['שפה', meta.lang === 'en' ? 'אנגלית' : 'עברית']);
  if (meta.page) rows.push(['עמוד באתר', meta.page]);
  rows.push(['וואטסאפ אוטומטי', meta.whatsapp]);
  return {
    subject: `🌐 ליד חדש מהאתר: ${d.contact_name || d.phone1 || ''}`,
    html: shell('he', 'ליד חדש מהאתר kolotband.co.il',
      `${table(rows)}
       ${button(waLink(d.phone1), 'וואטסאפ ללקוח', '#25d366', '#000')}
       ${button(`tel:${String(d.phone1 || '').replace(/[^\d+]/g, '')}`, 'חיוג', '#87cede', '#000')}
       ${meta.leadUrl ? button(meta.leadUrl, 'פתיחת הליד ב-Zooglot', '#fff', '#000') : ''}`),
  };
}

module.exports = { whatsappText, leadEmail, bandEmail, summaryRows, prettyDate, esc };
