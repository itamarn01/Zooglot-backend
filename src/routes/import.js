// Excel / CSV import for מעקב זוגות — a Monday-style flow:
//   1) POST /import/parse  — upload .xlsx/.xls/.csv, get columns + rows back
//   2) POST /import/leads  — commit mapped rows as leads (add / skip / update)
//   3) POST /import/updates — import a Monday "Updates" export into lead threads
const express = require('express');
const multer = require('multer');
const XLSX = require('xlsx');
const db = require('../db');
const { broadcast } = require('../lib/events');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

// keep uploads in memory — these files are small and we only read them once
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

// ---- importable lead fields (target columns) ----
const RELATIONS = ['כלה', 'חתן', 'הורה', 'מפיק/ה', 'אחר'];
const EVENT_TYPES = ['חתונה', 'בר/בת מצווה', 'אירוע חברה', 'אחר'];
const HEAR = ['Instagram', 'Youtube', 'ניגנתם אצל חברים', 'המלצה', 'גוגל', 'אחר'];

const LEAD_TARGETS = [
  { key: 'name', label: 'שם', type: 'text', required: true },
  { key: 'contact_name', label: 'איש קשר', type: 'text' },
  { key: 'groom_name', label: 'שם החתן', type: 'text' },
  { key: 'bride_name', label: 'שם הכלה', type: 'text' },
  { key: 'relation', label: 'קרבה', type: 'select' },
  { key: 'event_type', label: 'סוג אירוע', type: 'select' },
  { key: 'event_date', label: 'תאריך אירוע', type: 'date' },
  { key: 'event_location', label: 'מיקום האירוע', type: 'text' },
  { key: 'owner_id', label: 'בטיפול', type: 'owner' },
  { key: 'email', label: 'מייל', type: 'text' },
  { key: 'phone1', label: 'טלפון 1', type: 'phone' },
  { key: 'phone2', label: 'טלפון 2', type: 'phone' },
  { key: 'proposed_price', label: 'מחיר שהוצע', type: 'number' },
  { key: 'deposit_amount', label: 'מקדמה', type: 'number' },
  { key: 'id_number', label: 'ת"ז', type: 'text' },
  { key: 'address', label: 'כתובת', type: 'text' },
  { key: 'stage', label: 'שלב', type: 'text' },
  { key: 'sale_status', label: 'סטאטוס מכירה', type: 'status' },
  { key: 'next_action', label: 'פעולה הבאה', type: 'text' },
  { key: 'team', label: 'צוות', type: 'text' },
  { key: 'hear_about_us', label: 'איך שמעו עלינו', type: 'text' },
  { key: 'referrer', label: 'מי המליץ', type: 'text' },
  { key: 'came_to_see_event', label: 'באו לראות באירוע', type: 'text' },
  { key: 'seen_at_date', label: 'הגיעו בתאריך', type: 'date' },
  { key: 'seen_at_place', label: 'מקום שראו', type: 'text' },
  { key: 'first_contact_date', label: 'תאריך התקשרות', type: 'date' },
  { key: 'close_date', label: 'תאריך סגירה', type: 'date' },
  { key: 'lost_reason', label: 'למה לא?', type: 'text' },
  { key: 'lost_competitor', label: 'מתחרה שזכה', type: 'text' },
  { key: 'package_type', label: 'סוג חבילה', type: 'text' },
  { key: 'date_status', label: 'סטטוס תאריך', type: 'text' },
  { key: 'contract_link', label: 'קישור לחוזה', type: 'link' },
  { key: 'source_ref', label: 'מזהה חיצוני (Item ID)', type: 'text' },
  { key: 'creation_log', label: 'Creation Log', type: 'text' },
  { key: 'last_updated_log', label: 'Last Updated', type: 'text' },
  { key: 'notes', label: 'הערות (יתווספו כעדכון)', type: 'notes' },
];

// aliases → target key, for auto-mapping columns by their header name
const norm = (s) => String(s || '').trim().toLowerCase().replace(/[?:.]/g, '').replace(/\s+/g, ' ');
const ALIASES = {
  name: 'name', 'שם': 'name', 'item name': 'name', 'שם מלא': 'name', 'שם האירוע': 'name',
  contact: 'contact_name', 'איש קשר': 'contact_name', 'contact name': 'contact_name',
  'שם איש קשר': 'contact_name',
  'שם חתן': 'groom_name', 'שם החתן': 'groom_name', 'groom': 'groom_name', 'groom name': 'groom_name',
  'שם כלה': 'bride_name', 'שם הכלה': 'bride_name', 'bride': 'bride_name', 'bride name': 'bride_name',
  'קרבה': 'relation', relation: 'relation', 'קרבה לאירוע': 'relation',
  'סוג אירוע': 'event_type', 'event type': 'event_type',
  'event date': 'event_date', 'תאריך אירוע': 'event_date', 'תאריך האירוע': 'event_date', date: 'event_date',
  'event location': 'event_location', 'מיקום האירוע': 'event_location', 'מיקום': 'event_location', location: 'event_location',
  'מקום האירוע': 'event_location',
  'בטיפול': 'owner_id', owner: 'owner_id', 'assigned to': 'owner_id',
  email: 'email', 'מייל': 'email', 'אימייל': 'email', mail: 'email',
  'טלפון 1': 'phone1', 'טלפון': 'phone1', phone: 'phone1', 'phone 1': 'phone1', 'טלפון1': 'phone1',
  'טלפון 2': 'phone2', 'phone 2': 'phone2', 'טלפון2': 'phone2',
  'מחיר שהוצע': 'proposed_price', 'proposed price': 'proposed_price', price: 'proposed_price', 'מחיר': 'proposed_price',
  'מקדמה': 'deposit_amount', deposit: 'deposit_amount', 'מקדמה לשריון': 'deposit_amount',
  'ת"ז': 'id_number', 'תז': 'id_number', 'ת״ז': 'id_number', 'תעודת זהות': 'id_number',
  'תז המזמין': 'id_number', 'ת"ז המזמין': 'id_number', 'id number': 'id_number',
  'כתובת': 'address', address: 'address', 'כתובת המזמין': 'address',
  'שלב': 'stage', stage: 'stage',
  'סטאטוס מכירה': 'sale_status', 'סטטוס מכירה': 'sale_status', 'sale status': 'sale_status', status: 'sale_status',
  'פעולה הבאה': 'next_action', 'next action': 'next_action',
  'צוות': 'team', team: 'team',
  'איך שמעו עלינו': 'hear_about_us', "how'd you hear about us": 'hear_about_us', 'how did you hear about us': 'hear_about_us', 'איך שמעתם עלינו': 'hear_about_us',
  'מי המליץ': 'referrer', referrer: 'referrer', 'who referred': 'referrer',
  'באו לראות באירוע': 'came_to_see_event',
  'הגיעו בתאריך': 'seen_at_date',
  'מקום שראו': 'seen_at_place', 'באיזה מקום ראו': 'seen_at_place',
  'תאריך התקשרות': 'first_contact_date',
  'תאריך סגירה': 'close_date', 'close date': 'close_date',
  'למה לא': 'lost_reason',
  'מתחרה שזכה': 'lost_competitor',
  'סוג חבילה': 'package_type',
  'סטטוס תאריך': 'date_status',
  'item id': 'source_ref', 'item id (auto generated)': 'source_ref',
  'חוזה': 'contract_link', 'קישור לחוזה': 'contract_link', contract: 'contract_link', 'contract link': 'contract_link',
  'creation log': 'creation_log', 'יומן יצירה': 'creation_log',
  'last updated': 'last_updated_log', 'עודכן לאחרונה': 'last_updated_log',
  'הערות': 'notes', notes: 'notes', 'הערות לחוזה': 'notes',
};

function autoMap(columns, targets) {
  const used = new Set();
  const mapping = {};
  for (const col of columns) {
    const key = ALIASES[norm(col)];
    if (key && targets.some(t => t.key === key) && !used.has(key)) {
      mapping[col] = key;
      used.add(key);
    }
  }
  return mapping;
}

// ---- value coercion helpers ----
const ymd = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

// A date in a spreadsheet is a CALENDAR DAY — "6 June 2026" — not an instant.
// Sending it through toISOString() reinterprets it as one, and every wedding in
// the file moved a day earlier: SheetJS hands the cell over as a Date at local
// midnight, and local midnight in Israel is 21:00 the previous day in UTC.
// 1 January became 31 December of the year before.
//
// So read the calendar fields directly and never convert. Which set to read
// depends on how the Date was built, and there is a reliable tell: a date
// parsed from an ISO string sits at exactly 00:00 UTC, while one built in local
// time (SheetJS, `new Date('6/6/2026')`) does not.
function dayOf(d) {
  const utcMidnight = d.getUTCHours() === 0 && d.getUTCMinutes() === 0
    && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;
  return utcMidnight
    ? ymd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())
    : ymd(d.getFullYear(), d.getMonth() + 1, d.getDate());
}

function toDateStr(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date && !isNaN(v)) return dayOf(v);
  const s = String(v).trim();
  // already ISO-ish — take the digits as written; they are already a day
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  // typed as text, the Israeli way round: day first — 21/12/2026, 21.12.26
  const dmy = s.match(/^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2}|\d{4})$/);
  if (dmy) {
    const [, d, m, y] = dmy.map(Number);
    const year = y < 100 ? 2000 + y : y;
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) return ymd(year, m, d);
  }
  const d = new Date(s);
  return isNaN(d) ? null : dayOf(d);
}
function toPhone(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return String(Math.round(v));
  return String(v).trim();
}
function toNumber(v) {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/[^\d.-]/g, ''));
  return isNaN(n) ? null : n;
}
// Monday's file/link columns often export as "label.jpg, https://…" or hold
// several links at once. Keep the first real URL when there is one, otherwise
// keep the raw text so nothing the band typed by hand is silently dropped.
function toLink(v) {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  const m = s.match(/https?:\/\/\S+/);
  return m ? m[0] : s;
}
function toStatus(v) {
  const s = norm(v);
  if (['win', 'won', 'זכייה', 'נסגר', 'סגור'].includes(s)) return 'win';
  if (['lost', 'lose', 'הפסד', 'אבוד'].includes(s)) return 'lost';
  return 'open';
}
const closest = (val, options) => {
  const s = norm(val);
  return options.find(o => norm(o) === s) || options.find(o => norm(o).includes(s) || s.includes(norm(o))) || null;
};

// map a raw source value to a normalized lead value for a target key
function coerce(key, raw, profileByName) {
  const target = LEAD_TARGETS.find(t => t.key === key);
  if (!target) return undefined;
  switch (target.type) {
    case 'date': return toDateStr(raw);
    case 'phone': return toPhone(raw);
    case 'number': return toNumber(raw);
    case 'status': return toStatus(raw);
    case 'link': return toLink(raw);
    case 'owner': {
      const p = profileByName(raw);
      return p ? p.id : undefined; // unknown owner → leave unset (keep raw name in team if desired)
    }
    default: {
      const s = raw == null ? '' : String(raw).trim();
      if (s === '') return null;
      if (key === 'relation') return closest(s, RELATIONS) || s;
      if (key === 'event_type') return closest(s, EVENT_TYPES) || s;
      if (key === 'hear_about_us') return closest(s, HEAR) || s;
      return s;
    }
  }
}

// Excel stores a date as a serial day number (46377 = 21/12/2026). Letting
// SheetJS turn it into a JS Date is where days went missing: it anchors the
// count at local midnight on 30/12/1899, and Israel's clock offset in 1899
// (local mean time, +2:20:40) is not today's — so on an Israel-time machine
// 21/12/2026 came out as 20/12 at 23:59:20. The day number is already the
// answer; turn it into yyyy-mm-dd arithmetically, with no clock involved.
function excelDays(ws, date1904) {
  for (const [addr, c] of Object.entries(ws)) {
    if (addr[0] === '!' || !c || c.t !== 'n' || !c.z || !XLSX.SSF.is_date(c.z)) continue;
    const p = XLSX.SSF.parse_date_code(c.v, { date1904 });
    if (!p || !p.y) continue;
    c.t = 's';
    c.v = ymd(p.y, p.m, p.d);
    delete c.w;
  }
}

// ---- parse an uploaded workbook into columns + rows ----
router.post('/parse', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'לא התקבל קובץ' });
  let wb;
  try {
    // no cellDates, and raw text for CSV: see excelDays below
    wb = XLSX.read(req.file.buffer, { type: 'buffer', raw: true, cellNF: true });
  } catch {
    return res.status(400).json({ error: 'קובץ לא תקין — יש להעלות קובץ Excel או CSV' });
  }
  const sheetName = wb.SheetNames[0];
  const ws = wb.Sheets[sheetName];
  excelDays(ws, !!wb.Workbook?.WBProps?.date1904);
  const matrix = XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: false, defval: '' });
  if (!matrix.length) return res.status(400).json({ error: 'הגיליון ריק' });

  // first non-empty row = headers; dedupe blank/duplicate header names
  const rawHeaders = matrix[0].map((h, i) => (String(h).trim() || `עמודה ${i + 1}`));
  const seen = {};
  const columns = rawHeaders.map(h => {
    if (seen[h]) { seen[h]++; return `${h} (${seen[h]})`; }
    seen[h] = 1; return h;
  });
  // Flatten date cells to yyyy-mm-dd HERE, before anything else sees them.
  // These rows go to the browser and come back, and JSON has no date type — a
  // Date is serialised as a UTC instant, so a day sent from a UTC+3 machine
  // arrives as the previous evening and every later reader gets it wrong. A day
  // stays a day if it travels as one.
  const cell = (v) => {
    if (v === undefined) return '';
    return v instanceof Date && !isNaN(v) ? dayOf(v) : v;
  };
  const rows = matrix.slice(1).map(r => {
    const o = {};
    columns.forEach((c, i) => { o[c] = cell(r[i]); });
    return o;
  }).filter(o => Object.values(o).some(v => v !== '' && v != null));

  res.json({
    sheet_names: wb.SheetNames,
    columns,
    rows,
    total: rows.length,
    suggested_mapping: autoMap(columns, LEAD_TARGETS),
  });
});

router.get('/fields', async (req, res) => {
  const profiles = await db.list('profiles', {});
  res.json({
    targets: LEAD_TARGETS,
    team: profiles.map(p => ({ id: p.id, name: p.full_name || p.email })),
  });
});

// ---- commit mapped rows as leads ----
// body: { rows, mapping: {sourceCol: targetKey}, match_strategy: 'add'|'skip'|'update',
//         match_field: 'name'|'source_ref', default_sale_status: 'open'|'win'|'lost' }
// default_sale_status comes from the pipeline the user was viewing when they hit
// import, so a WON export lands in WIN and a LOST export in LOST. A mapped
// "סטאטוס מכירה" column still wins over it, per row.
router.post('/leads', async (req, res) => {
  const { rows = [], mapping = {}, match_strategy = 'add', match_field = 'name' } = req.body || {};
  const defaultStatus = ['open', 'win', 'lost'].includes(req.body?.default_sale_status)
    ? req.body.default_sale_status : 'open';
  if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'אין שורות לייבוא' });
  if (!Object.values(mapping).includes('name')) return res.status(400).json({ error: 'חובה למפות עמודה לשדה "שם"' });

  const profiles = await db.list('profiles', {});
  const profileByName = (raw) => {
    const s = norm(raw);
    if (!s) return null;
    return profiles.find(p => norm(p.full_name) === s || norm(p.email) === s || norm(p.email).split('@')[0] === s) || null;
  };
  // Only fetch the existing board when we actually have to compare against it.
  // "add" never looks at it, and pulling thousands of full rows for every chunk
  // of a large import is pure waste.
  const existing = match_strategy === 'add'
    ? []
    : await db.list('leads', { columns: `id,${match_field}` });
  const byMatch = new Map();
  for (const l of existing) {
    const s = norm(l[match_field]);
    if (s && !byMatch.has(s)) byMatch.set(s, l); // first wins, as find() did
  }
  const findMatch = (val) => byMatch.get(norm(val)) || null;

  let created = 0, updated = 0, skipped = 0, failed = 0;
  const errors = []; // up to 20 concrete reasons, so failures are never a silent count
  const fail = (i, name, reason) => {
    failed++;
    if (errors.length < 20) errors.push({ row: i + 1, ...(name ? { name } : {}), reason });
  };

  // Pass 1: map and classify every row without touching the database.
  const toInsert = []; // { i, data, notes }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const data = {};
    let notes = null;
    for (const [col, key] of Object.entries(mapping)) {
      if (!key) continue;
      const val = coerce(key, row[col], profileByName);
      if (val === undefined) continue;
      if (key === 'notes') { notes = row[col]; continue; }
      data[key] = val;
    }
    if (!data.name) { fail(i, null, 'שדה "שם" ריק אחרי המיפוי'); continue; }

    const match = (match_strategy !== 'add') ? findMatch(data[match_field]) : null;
    if (match && match_strategy === 'skip') { skipped++; continue; }

    if (match && match_strategy === 'update') {
      try {
        const lead = await db.update('leads', match.id, { ...data, updated_at: new Date().toISOString() });
        updated++;
        if (notes && String(notes).trim()) await addNote(lead.id, notes, req.user.id);
      } catch (e) { fail(i, data.name, e.message || 'שגיאה לא ידועה'); }
      continue;
    }
    toInsert.push({ i, data, notes });
  }

  // Pass 2: insert the new leads in batches. One round trip per batch instead
  // of one per row is the difference between seconds and minutes — the old
  // version ran long enough that the request timed out mid-import.
  const build = ({ data }) => ({
    sale_status: defaultStatus, source: 'import', stage: 'לקוח חדש ידני',
    next_action: 'עוד פרטים', event_type: 'חתונה',
    ...data,
    created_by: req.user.id,
  });
  const notesToAdd = [];
  // Matches the driver's own batch size, so a chunk this size is one round trip
  // rather than being split twice. It also bounds the retry cost: when a batch
  // is rejected we re-send it row by row to find the culprit.
  const BATCH = 500;
  for (let s = 0; s < toInsert.length; s += BATCH) {
    const slice = toInsert.slice(s, s + BATCH);
    try {
      const saved = await db.insertMany('leads', slice.map(build));
      created += saved.length;
      // insert() returns rows in the order they were sent, so this pairs up
      slice.forEach((item, k) => {
        if (item.notes && String(item.notes).trim() && saved[k]) {
          notesToAdd.push({ lead_id: saved[k].id, notes: item.notes });
        }
      });
    } catch {
      // One bad row rejects the whole batch, and a batch-level error cannot say
      // WHICH row. Retry the batch one at a time so the report names the row
      // that actually failed rather than blaming 200 good ones.
      for (const item of slice) {
        try {
          const lead = await db.insert('leads', build(item));
          created++;
          if (item.notes && String(item.notes).trim()) notesToAdd.push({ lead_id: lead.id, notes: item.notes });
        } catch (e) {
          fail(item.i, item.data.name, e.message || 'שגיאה לא ידועה');
        }
      }
    }
  }

  if (notesToAdd.length) {
    const bodies = notesToAdd.map(n => ({
      lead_id: n.lead_id, author_id: req.user.id, kind: 'system',
      body: `📥 יובא מאקסל: ${String(n.notes).trim()}`,
    }));
    try { await db.insertMany('lead_updates', bodies); } catch { /* notes are not worth failing the import */ }
  }

  res.json({ created, updated, skipped, failed, total: rows.length, errors });
  // one event per chunk, so the other browsers offer a refresh rather than
  // re-downloading the board 17 times during a large import
  if (created || updated) {
    try {
      broadcast('lead', 'bulk', {
        count: created + updated, reason: 'import',
        by: req.user?.id, by_name: req.user?.full_name || req.user?.email || '',
      });
    } catch { /* never fail an import over the feed */ }
  }
});

async function addNote(leadId, notes, authorId) {
  await db.insert('lead_updates', {
    lead_id: leadId, author_id: authorId, kind: 'system',
    body: `📥 יובא מאקסל: ${String(notes).trim()}`,
  });
}

// ---- import a Monday "Updates" export into lead update threads ----
// body: { rows, mapping: { match:'colName', content:'colName', author?:'colName', date?:'colName' },
//         match_field: 'name'|'source_ref' }
router.post('/updates', async (req, res) => {
  const { rows = [], mapping = {}, match_field = 'name' } = req.body || {};
  if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'אין שורות לייבוא' });
  if (!mapping.match || !mapping.content) return res.status(400).json({ error: 'יש למפות עמודת זיהוי ליד ועמודת תוכן העדכון' });

  // Why this was so much slower than importing leads, which had already been
  // fixed: it did everything one row at a time.
  //   - ONE INSERT PER UPDATE — 2,266 updates were 2,266 sequential round trips
  //     to the database. Leads go in batches of 500: 5 round trips.
  //   - a linear search of every lead for every update — 2,266 × 5,000+ string
  //     normalisations just to find each row's lead.
  //   - every column of every lead fetched, when only the id and the one field
  //     being matched on are needed.
  // Now: lookups are built once as Maps, and inserts go in batches — with the
  // same row-by-row retry as leads, so a bad row is still named precisely.
  const profiles = await db.list('profiles', {});
  const profileBy = new Map();
  for (const p of profiles) {
    if (p.full_name) profileBy.set(norm(p.full_name), p);
    const handle = p.email ? norm(p.email).split('@')[0] : '';
    if (handle && !profileBy.has(handle)) profileBy.set(handle, p);   // a name match wins
  }
  const field = match_field === 'source_ref' ? 'source_ref' : 'name';
  const leadBy = new Map();
  for (const l of await db.list('leads', { columns: `id,${field}` })) {
    const k = norm(l[field]);
    // first one wins — the same rule the old linear find() applied
    if (k && !leadBy.has(k)) leadBy.set(k, l);
  }

  let imported = 0, unmatched = 0, empty = 0, failed = 0;
  const missing = new Set();
  const errors = [];
  const pending = [];            // { i, rec }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const content = String(row[mapping.content] ?? '').trim();
    if (!content) { empty++; continue; }
    const lead = leadBy.get(norm(row[mapping.match]));
    if (!lead) { unmatched++; missing.add(String(row[mapping.match] ?? '').trim()); continue; }
    const author = mapping.author ? profileBy.get(norm(row[mapping.author])) : null;
    const createdAt = mapping.date ? toDateStr(row[mapping.date]) : null;
    pending.push({ i, rec: {
      lead_id: lead.id,
      author_id: author ? author.id : null,
      kind: 'note',
      body: content,
      ...(createdAt ? { created_at: new Date(createdAt).toISOString() } : {}),
    } });
  }

  const BATCH = 500;
  for (let s = 0; s < pending.length; s += BATCH) {
    const slice = pending.slice(s, s + BATCH);
    try {
      imported += (await db.insertMany('lead_updates', slice.map(p => p.rec))).length;
    } catch {
      // a batch-level error cannot say WHICH row — find it one by one
      for (const { i, rec } of slice) {
        try { await db.insert('lead_updates', rec); imported++; }
        catch (e) {
          failed++;
          if (errors.length < 20) errors.push({ row: i + 1, reason: e.message || 'שגיאה לא ידועה' });
        }
      }
    }
  }
  res.json({ imported, unmatched, empty, failed, total: rows.length, missing: [...missing].slice(0, 20), errors });
});

module.exports = router;
// exported for the date-handling tests: a spreadsheet date surviving as the
// same calendar day is not something to verify by importing and eyeballing
module.exports.__toDateStr = toDateStr;
module.exports.__dayOf = dayOf;
module.exports.__excelDays = excelDays;
