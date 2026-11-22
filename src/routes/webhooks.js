// Inbound webhook — replaces the Monday.com board integration.
// Point the band website (and the existing wkf.ms forms) at:
//   POST {APP_URL}/api/webhooks/lead?key={WEBHOOK_SECRET}
// Accepts flexible JSON: native Zooglot fields, Monday.com webhook payloads,
// or arbitrary form-field names (mapped heuristically).
const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const config = require('../config');
const { createLeadFromPayload } = require('./forms');
const whatsapp = require('../services/whatsapp');
const email = require('../services/email');
const { phoneKey } = require('../lib/phone');
const { whatsappText, leadEmail, bandEmail } = require('../lib/websiteLead');

const router = express.Router();

const ALIASES = {
  name: ['name', 'full_name', 'fullname', 'שם', 'שם מלא', 'pulseName'],
  contact_name: ['contact', 'contact_name', 'איש קשר'],
  email: ['email', 'mail', 'מייל', 'אימייל'],
  phone1: ['phone', 'phone1', 'tel', 'טלפון', 'טלפון 1'],
  phone2: ['phone2', 'טלפון 2'],
  event_date: ['event_date', 'date', 'תאריך', 'תאריך האירוע'],
  event_location: ['event_location', 'location', 'venue', 'מיקום', 'מקום האירוע'],
  event_type: ['event_type', 'type', 'סוג אירוע'],
  relation: ['relation', 'קרבה'],
  hear_about_us: ['hear_about_us', 'source', 'איך שמעתם עלינו'],
  referrer: ['referrer', 'מי המליץ'],
  notes: ['notes', 'message', 'הערות', 'הודעה'],
};

function normalize(raw) {
  // Monday webhook envelope: { event: { pulseName, columnValues... } }
  if (raw && typeof raw.event === 'object') {
    raw = { pulseName: raw.event.pulseName, ...flattenMondayColumns(raw.event), ...raw.event };
  }
  const lower = {};
  for (const [k, v] of Object.entries(raw || {})) {
    if (v === null || typeof v === 'object') continue;
    lower[String(k).trim().toLowerCase()] = v;
  }
  const out = {};
  for (const [field, aliases] of Object.entries(ALIASES)) {
    for (const a of aliases) {
      const hit = lower[a.toLowerCase()];
      if (hit !== undefined && hit !== '') { out[field] = hit; break; }
    }
  }
  // keep unmapped keys so nothing is lost (they land in the lead's update log)
  for (const [k, v] of Object.entries(lower)) {
    const mapped = Object.values(ALIASES).some(list => list.some(a => a.toLowerCase() === k));
    if (!mapped) out[k] = v;
  }
  return out;
}

function flattenMondayColumns(event) {
  const out = {};
  for (const cv of event.columnValues ? Object.values(event.columnValues) : []) {
    if (cv && cv.label) out[cv.title || cv.id || 'col'] = cv.label;
  }
  return out;
}

router.post('/lead', async (req, res) => {
  const key = req.query.key || req.headers['x-webhook-key'];
  if (key !== config.webhookSecret) return res.status(401).json({ error: 'invalid webhook key' });

  // Monday webhook handshake support
  if (req.body && req.body.challenge) return res.json({ challenge: req.body.challenge });

  const payload = normalize(req.body);
  if (!payload.name && !payload.contact_name && !payload.phone1 && !payload.email) {
    return res.status(400).json({ error: 'payload has no identifiable lead fields' });
  }
  const lead = await createLeadFromPayload(payload, 'webhook', req.headers.referer || 'webhook');
  res.status(201).json({ ok: true, lead_id: lead.id });
});

// ---- kolotband.co.il contact form ----
// Called server-to-server by the website (never from a browser), with the same
// WEBHOOK_SECRET in the x-webhook-key header. Unlike /lead it also sends the
// visitor a WhatsApp confirmation from the band's linked number and emails both
// sides — so it must never be reachable without the secret, or anyone could
// make the band's WhatsApp message arbitrary numbers.
//
// Body: { lang: 'he'|'en', page, whatsapp_consent, fields: { contact_name,
//   relation, event_date, event_location, phone1, email, hear_about_us,
//   referrer, notes } }
const WEBSITE_FIELDS = ['contact_name', 'relation', 'event_date', 'event_location', 'phone1',
  'email', 'hear_about_us', 'referrer', 'notes'];

function sameSecret(given) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(String(config.webhookSecret || ''));
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max);

router.post('/website-lead', async (req, res) => {
  if (!sameSecret(req.headers['x-webhook-key'])) return res.status(401).json({ error: 'invalid webhook key' });

  const body = req.body || {};
  const lang = body.lang === 'en' ? 'en' : 'he';
  const page = clean(body.page, 200);
  const fields = {};
  for (const k of WEBSITE_FIELDS) {
    const v = clean(body.fields?.[k], k === 'notes' ? 2000 : 200);
    if (v) fields[k] = v;
  }
  if (fields.event_date && !/^\d{4}-\d{2}-\d{2}$/.test(fields.event_date)) delete fields.event_date;
  if (fields.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email)) delete fields.email;
  if (!phoneKey(fields.phone1)) return res.status(400).json({ error: 'phone is required' });

  // 1) the lead — same create-or-update rules as the Zooglot forms (an open lead
  //    with this number is updated rather than duplicated). source_ref stays empty
  //    until we have the WhatsApp chat id: replies from the board are sent to it.
  const lead = await createLeadFromPayload(fields, 'form', null);
  await db.insert('lead_updates', {
    lead_id: lead.id, author_id: null, kind: 'system',
    body: `🌐 ליד מהאתר kolotband.co.il${page ? ` (${page})` : ''} · ${lang === 'en' ? 'אנגלית' : 'עברית'}`,
  }).catch(() => {});

  // 2) WhatsApp confirmation (only if the visitor agreed, and the band phone is linked)
  let wa = 'skipped';
  if (body.whatsapp_consent === false) {
    wa = 'declined';
  } else if (!whatsapp.isReady()) {
    wa = 'not-connected';
    whatsapp.ensureLive().catch(() => {});
  } else {
    try {
      // a known chat id, else the phone — sendToLead looks the number up on WhatsApp first
      const jid = /@(s\.whatsapp\.net|lid)$/.test(lead.source_ref || '') ? lead.source_ref : fields.phone1;
      const text = whatsappText(lang, fields);
      const sent = await whatsapp.sendToLead(lead, text, jid);
      wa = 'sent';
      // Baileys echoes our own send back (fromMe) — insert with its id so the echo dedupes
      const waId = sent?.id || null;
      const dup = waId ? await db.getBy('whatsapp_messages', 'wa_message_id', waId).catch(() => null) : null;
      if (!dup) {
        await db.insert('whatsapp_messages', {
          wa_chat_id: sent?.jid || jid, wa_message_id: waId,
          from_number: null, from_name: 'אתר kolotband.co.il',
          body: text, lead_id: lead.id, direction: 'out',
        }).catch(() => {});
      }
      if (!lead.source_ref) await db.update('leads', lead.id, { source_ref: sent?.jid || jid }).catch(() => {});
    } catch (e) {
      wa = 'failed';
      console.warn(`[website-lead] whatsapp to lead ${lead.id} failed: ${e.message}`);
    }
  }
  if (wa !== 'sent') {
    const why = { declined: 'הלקוח ביקש לא לקבל וואטסאפ', 'not-connected': 'וואטסאפ אינו מחובר', failed: 'השליחה נכשלה', skipped: '' }[wa];
    await db.insert('lead_updates', {
      lead_id: lead.id, author_id: null, kind: 'system',
      body: `ℹ️ לא נשלחה הודעת וואטסאפ אוטומטית${why ? ` — ${why}` : ''}`,
    }).catch(() => {});
  }

  // 3) emails — best effort, the lead is already safe
  const mail = { lead: 'skipped', band: 'skipped' };
  const waLabel = { sent: 'נשלח ✅', declined: 'הלקוח ביקש לא לקבל', 'not-connected': 'לא נשלח — וואטסאפ לא מחובר', failed: 'נכשל', skipped: '—' }[wa];
  await Promise.all([
    fields.email && (async () => {
      try { const m = leadEmail(lang, fields); await email.send(fields.email, m.subject, m.html); mail.lead = 'sent'; }
      catch (e) { mail.lead = 'failed'; console.warn(`[website-lead] lead email failed: ${e.message}`); }
    })(),
    (async () => {
      try {
        const m = bandEmail(fields, { lang, page, whatsapp: waLabel });
        await email.send(process.env.WEBSITE_LEAD_NOTIFY_EMAIL || 'kolotmusic@gmail.com', m.subject, m.html);
        mail.band = 'sent';
      } catch (e) { mail.band = 'failed'; console.warn(`[website-lead] band email failed: ${e.message}`); }
    })(),
  ].filter(Boolean));

  res.status(201).json({ ok: true, lead_id: lead.id, whatsapp: wa, email: mail });
});

module.exports = router;
