// WhatsApp integration via Baileys (https://github.com/WhiskeySockets/Baileys).
// Baileys talks to WhatsApp over a plain WebSocket — no Chromium/Puppeteer — so
// it runs on Railway where the OpenWA/headless-Chrome approach failed to launch.
//
// Flow: connect() opens a socket and emits a QR (as a data-URL image) that the
// band phone scans (WhatsApp → Linked devices). Auth is persisted in the DB, so
// the link survives redeploys and reconnects automatically at boot. Incoming
// messages become / attach to leads; the thread is viewable per lead.
const config = require('../config');
const db = require('../db');
const { todayISO } = require('../lib/dates');
const { phoneKey } = require('../lib/phone');

let sock = null;
let baileys = null;
let reconnectTimer = null;
// live pairing state surfaced to the Settings screen
let state = { qr: null, connected: false, me: null, starting: false, error: null };

const SESSION_ID = config.whatsapp.sessionId || 'kolot';

// ---- resend support ----
// When the recipient's phone cannot decrypt a message (typically the first
// message to someone with no session yet), it sends a retry receipt and Baileys
// re-encrypts the ORIGINAL message — which it asks us for through getMessage().
// Without it Baileys logs "message not available" and the recipient is left
// with "Waiting for this message" for good. Keep what we send (and fall back to
// the stored thread) so every retry can be answered.
const SENT = new Map(); // wa message id -> proto message
const SENT_MAX = 1000;
function rememberSent(sent) {
  const id = sent?.key?.id;
  if (!id || !sent.message) return;
  SENT.set(id, sent.message);
  while (SENT.size > SENT_MAX) SENT.delete(SENT.keys().next().value);
}
async function getMessageForRetry(key) {
  const hit = SENT.get(key?.id);
  if (hit) return hit;
  try {
    const row = key?.id ? await db.getBy('whatsapp_messages', 'wa_message_id', key.id) : null;
    // undefined (not an empty object) on a miss: an empty envelope would be
    // relayed and burn one of the recipient's limited retries
    return row?.body ? { conversation: row.body } : undefined;
  } catch {
    return undefined;
  }
}

function isInstalled() {
  try { require.resolve('@whiskeysockets/baileys'); return true; }
  catch { return false; }
}

async function loadBaileys() {
  if (!baileys) baileys = await import('@whiskeysockets/baileys');
  return baileys;
}

// ---- DB-backed auth store (survives Railway's ephemeral filesystem) ----
//
// Egress matters here more than anywhere else in the app. Baileys updates its
// keys on almost every message (group traffic included), and the whole auth
// state lives in ONE text blob that only grows. Saving used to read the full
// row back before each write and then have the update return it again, so
// every key change downloaded the blob twice — that alone was enough to push
// the Supabase org past the free plan's egress. Now:
//   - the row id is remembered after the first lookup (which asks for the id only)
//   - the update does not return the row
//   - saves are coalesced, so a burst of key changes is one write
const SAVE_DEBOUNCE_MS = 1500;
let sessionRowId = null;
let pendingBlob = null;   // () => string, built lazily at write time
let saveTimer = null;
let saving = null;        // promise of the write in flight

async function loadSessionRow() {
  const rows = await db.list('whatsapp_sessions', { filters: { session_id: SESSION_ID }, limit: 1 });
  const row = rows[0] || null;
  sessionRowId = row?.id || null;
  return row;
}
async function sessionRowIdOrNull() {
  if (sessionRowId) return sessionRowId;
  const rows = await db.list('whatsapp_sessions', {
    columns: 'id', filters: { session_id: SESSION_ID }, limit: 1,
  });
  sessionRowId = rows[0]?.id || null;
  return sessionRowId;
}
async function writeSessionBlob(blob) {
  const id = await sessionRowIdOrNull();
  if (id) {
    await db.update('whatsapp_sessions', id, { data: blob, updated_at: new Date().toISOString() },
      { returning: false });
  } else {
    const row = await db.insert('whatsapp_sessions', { session_id: SESSION_ID, data: blob });
    sessionRowId = row?.id || null;
  }
}
async function flushSession() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (saving) await saving.catch(() => {});
  if (!pendingBlob) return;
  const build = pendingBlob;
  pendingBlob = null;
  saving = writeSessionBlob(build())
    .catch(e => {
      console.warn('[whatsapp] session save failed:', e.message);
      if (!pendingBlob) pendingBlob = build; // retry on the next save
    })
    .finally(() => { saving = null; });
  await saving;
}
function scheduleSessionSave(build) {
  pendingBlob = build;
  if (!saveTimer) saveTimer = setTimeout(() => { flushSession(); }, SAVE_DEBOUNCE_MS);
}
async function clearSession() {
  clearTimeout(saveTimer);
  saveTimer = null;
  pendingBlob = null;
  if (saving) await saving.catch(() => {});
  const id = await sessionRowIdOrNull();
  if (id) await db.remove('whatsapp_sessions', id);
  sessionRowId = null;
}
// Railway sends SIGTERM on every redeploy: write any coalesced keys first, or the
// linked device can lose keys it already told WhatsApp about.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.once(sig, () => {
    flushSession().finally(() => process.kill(process.pid, sig));
  });
}

// mirrors Baileys' useMultiFileAuthState, but stores the whole state as one blob
async function useDbAuthState() {
  const { initAuthCreds, BufferJSON, proto } = baileys;
  await flushSession(); // a reconnect must not load a blob older than the keys it just had
  const row = await loadSessionRow();
  let parsed = null;
  if (row?.data) {
    try {
      const raw = typeof row.data === 'string' ? row.data : JSON.stringify(row.data);
      parsed = JSON.parse(raw, BufferJSON.reviver);
    } catch { /* corrupt — start fresh */ }
  }
  const creds = parsed?.creds || initAuthCreds();
  const keys = parsed?.keys || {};
  // Resolves at once: Baileys awaits keys.set inside its message handling, and
  // holding that up for a network round trip per key change slowed every
  // message. The write itself is coalesced by scheduleSessionSave.
  const save = async () => scheduleSessionSave(() => JSON.stringify({ creds, keys }, BufferJSON.replacer));

  return {
    saveCreds: save,
    state: {
      creds,
      keys: {
        get: (type, ids) => {
          const data = {};
          for (const id of ids) {
            let value = keys[`${type}-${id}`];
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[id] = value;
          }
          return data;
        },
        set: (data) => {
          for (const type of Object.keys(data)) {
            for (const id of Object.keys(data[type])) {
              const value = data[type][id];
              const k = `${type}-${id}`;
              if (value) keys[k] = value; else delete keys[k];
            }
          }
          return save();
        },
      },
    },
  };
}

// ---- incoming messages → leads ----
// unwrap ephemeral / view-once envelopes, then read the text out of any of the
// text-bearing message types
function extractText(msg) {
  if (!msg) return '';
  const inner = msg.ephemeralMessage?.message
    || msg.viewOnceMessage?.message
    || msg.viewOnceMessageV2?.message
    || msg.documentWithCaptionMessage?.message
    || msg;
  return inner.conversation
    || inner.extendedTextMessage?.text
    || inner.imageMessage?.caption
    || inner.videoMessage?.caption
    || inner.documentMessage?.caption
    || inner.buttonsResponseMessage?.selectedDisplayText
    || inner.listResponseMessage?.title
    || '';
}

// What a message WITHOUT text is. The media itself is deliberately not fetched
// or stored — a CRM thread is for what was said and agreed, and pulling every
// voice note and photo into it turns the record into a media library the team
// then has to manage (and pay to store). The line in the thread says something
// arrived and on which conversation; the phone still has the original.
const MEDIA_LABELS = [
  ['audioMessage', '🎤 הודעה קולית'],
  ['imageMessage', '🖼️ תמונה'],
  ['videoMessage', '🎥 סרטון'],
  ['stickerMessage', '🔖 מדבקה'],
  ['documentMessage', '📎 קובץ'],
  ['locationMessage', '📍 מיקום'],
  ['liveLocationMessage', '📍 מיקום חי'],
  ['contactMessage', '👤 איש קשר'],
  ['contactsArrayMessage', '👤 אנשי קשר'],
  ['pollCreationMessage', '📊 סקר'],
];

function describeMedia(msg) {
  if (!msg) return '';
  const inner = msg.ephemeralMessage?.message
    || msg.viewOnceMessage?.message
    || msg.viewOnceMessageV2?.message
    || msg.documentWithCaptionMessage?.message
    || msg;
  for (const [key, label] of MEDIA_LABELS) {
    if (!inner[key]) continue;
    // a voice note and an audio file are both audioMessage; only the first is ptt
    if (key === 'audioMessage' && !inner[key].ptt) return '🎵 קובץ שמע';
    return label;
  }
  return '';
}

// a phone-number JID looks like 9725...@s.whatsapp.net; a @lid is WhatsApp's
// privacy identifier and is NOT a phone number
function pnFromJid(jid) {
  if (typeof jid !== 'string' || !jid.endsWith('@s.whatsapp.net')) return null;
  const n = jid.replace(/@.*$/, '').replace(/:.*$/, '').replace(/\D/g, '');
  return n || null;
}

// resolve the sender's real phone number even when the chat is addressed by @lid
async function resolvePhone(m) {
  const key = m.key || {};
  // WhatsApp/Baileys expose the phone-number JID alongside the @lid in several places
  for (const j of [key.remoteJid, key.remoteJidAlt, key.participant, key.participantAlt, key.senderPn, key.participantPn]) {
    const n = pnFromJid(j);
    if (n) return n;
  }
  // last resort: ask the LID→PN mapping if this build has one
  const jid = key.remoteJid;
  if (jid && jid.endsWith('@lid')) {
    try {
      const pn = await sock?.signalRepository?.lidMapping?.getPNForLID?.(jid);
      const n = pnFromJid(pn);
      if (n) return n;
    } catch { /* mapping unavailable — leave the phone blank rather than a LID */ }
  }
  return null;
}

// Every lead that already holds this number, in either phone slot.
//
// A number the CRM already knows is NOT a new customer. It used to be: the
// lookup only matched leads that WhatsApp itself had created (source_ref), so a
// couple typed in by hand who then sent a message got a second, empty record —
// named after whatever they call themselves in WhatsApp.
//
// The list is ordered by how likely this is the conversation you mean: an open
// lead over a closed one, and the most recently touched first. A producer or a
// returning customer legitimately has several, which is why this returns all of
// them rather than picking one.
// The phone index is cached in memory and dropped on any write to `leads`
// (see db.onWrite). Before, every WhatsApp message — including the band's own
// messages in personal chats — re-downloaded these columns for every lead from
// Supabase, thousands of rows per message.
const PHONE_INDEX_COLUMNS = 'id,name,phone1,phone2,sale_status,updated_at,source,source_ref';
const PHONE_INDEX_TTL_MS = 10 * 60 * 1000; // safety net only; writes invalidate it
let phoneIndex = null;   // { at, rows }
let phoneIndexLoad = null;
if (typeof db.onWrite === 'function') {
  db.onWrite((name) => { if (name === 'leads') { phoneIndex = null; phoneIndexLoad = null; } });
}
async function leadPhoneRows() {
  if (phoneIndex && Date.now() - phoneIndex.at < PHONE_INDEX_TTL_MS) return phoneIndex.rows;
  if (!phoneIndexLoad) {
    const load = db.list('leads', { columns: PHONE_INDEX_COLUMNS })
      .then((rows) => {
        // a write that landed while this was loading already cleared phoneIndexLoad
        if (phoneIndexLoad === load) phoneIndex = { at: Date.now(), rows };
        return rows;
      })
      .finally(() => { if (phoneIndexLoad === load) phoneIndexLoad = null; });
    phoneIndexLoad = load;
  }
  return phoneIndexLoad;
}

async function leadsWithPhone(phone) {
  const key = phoneKey(phone);
  if (!key) return [];
  const rows = await leadPhoneRows();
  const rank = { open: 0, win: 1, lost: 2 };
  return rows
    .filter(l => phoneKey(l.phone1) === key || phoneKey(l.phone2) === key)
    .sort((a, b) => (rank[a.sale_status] ?? 3) - (rank[b.sale_status] ?? 3)
      || String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
}

// The lead a message belongs to: the thread it was already on, else any lead
// carrying that number, else nothing (the caller decides whether to create one).
async function findLead(remoteJid, phone) {
  const byThread = (await db.list('leads', { filters: { source_ref: remoteJid } }))[0];
  if (byThread) return byThread;
  return (await leadsWithPhone(phone))[0] || null;
}

async function handleIncoming(m) {
  const remoteJid = m.key?.remoteJid || '';
  if (!m.message) return;
  // accept only 1:1 personal chats — skip groups, status, broadcasts, newsletters
  if (/@(g\.us|newsletter|broadcast)$/.test(remoteJid) || remoteJid === 'status@broadcast') return;
  if (!remoteJid) return;

  // A media message with no caption used to be dropped, so the thread showed a
  // gap where the customer had actually sent something. Note that it arrived.
  const text = extractText(m.message).trim();
  const media = text ? '' : describeMedia(m.message);
  const body = text || media;
  if (!body) return;

  const waId = m.key.id || null;
  try {
    if (waId && await db.getBy('whatsapp_messages', 'wa_message_id', waId)) return; // dedupe (also our own app-sends)
  } catch { /* dedupe is best-effort */ }

  const fromMe = !!m.key.fromMe;

  // A message the band sent from their own phone → mirror it as outgoing, but
  // only onto a conversation we already track (don't spawn leads from the band's
  // own outgoing/personal chats).
  if (fromMe) {
    const lead = await findLead(remoteJid, pnFromJid(remoteJid) || remoteJid.replace(/@.*$/, ''));
    if (!lead) return;
    try {
      await db.insert('whatsapp_messages', {
        wa_chat_id: remoteJid, wa_message_id: waId,
        from_number: null, from_name: null,
        body, lead_id: lead.id, direction: 'out',
      });
      console.log(`[whatsapp] out (from phone) -> lead ${lead.id}`);
    } catch (e) { console.warn('[whatsapp] outgoing store failed:', e.message); }
    return;
  }

  // real phone if we can resolve it; never store a @lid as the phone number
  const phone = await resolvePhone(m);
  const localPhone = phone ? phone.replace(/^972/, '0') : null;
  const fromNumber = phone || remoteJid.replace(/@.*$/, '');
  const pushName = m.pushName || null;

  // Attach to an existing record before considering a new one, and NEVER touch
  // its name: the CRM's name is the one the team chose ("דנה ואיתי"), while
  // WhatsApp's is whatever the sender set on their own profile. A message is
  // not new information about who someone is.
  let lead;
  try {
    lead = await findLead(remoteJid, localPhone || fromNumber);
    if (!lead) {
      lead = await db.insert('leads', {
        name: pushName || localPhone || 'לקוח וואטסאפ',
        contact_name: pushName || null,
        phone1: localPhone, // null rather than a @lid — a real number or nothing
        stage: 'לקוח חדש ידני',
        sale_status: 'open',
        next_action: 'עוד פרטים',
        source: 'whatsapp',
        source_ref: remoteJid, // thread key (may be @s.whatsapp.net or @lid)
        first_contact_date: todayISO(),
      });
      console.log(`[whatsapp] NEW lead ${lead.id} from ${fromNumber} (${pushName || '—'})`);
    } else {
      // Fill in only what is missing. The phone lets the board group this lead
      // with the others on the same number; source_ref lets a reply go back to
      // this thread. Neither overwrites an answer the team already gave.
      const patch = {};
      if (!lead.phone1 && localPhone) patch.phone1 = localPhone;
      if (!lead.source_ref) patch.source_ref = remoteJid;
      if (Object.keys(patch).length) {
        try { Object.assign(lead, await db.update('leads', lead.id, patch)); }
        catch { /* non-critical */ }
      }
      console.log(`[whatsapp] in -> existing lead ${lead.id} (${lead.name})`);
    }
  } catch (e) {
    console.warn('[whatsapp] lead upsert failed:', e.message);
    return;
  }

  try {
    await db.insert('whatsapp_messages', {
      wa_chat_id: remoteJid, wa_message_id: waId,
      from_number: fromNumber, from_name: pushName,
      body, lead_id: lead.id, direction: 'in',
    });
  } catch (e) { console.warn('[whatsapp] message store failed:', e.message); }

  try {
    await db.insert('lead_updates', {
      lead_id: lead.id, author_id: null, kind: 'system',
      body: `📱 וואטסאפ נכנס:\n${body}`,
    });
  } catch (e) { console.warn('[whatsapp] update store failed:', e.message); }

  console.log(`[whatsapp] in from ${fromNumber} -> lead ${lead.id}`);
}

// ---- connection lifecycle ----
async function connect() {
  if (!config.whatsapp.enabled) throw new Error('וואטסאפ מושבת בשרת — יש להגדיר ENABLE_WHATSAPP=true');
  if (sock || state.starting) return status();
  if (!isInstalled()) {
    state.error = 'החבילה @whiskeysockets/baileys אינה מותקנת בשרת';
    throw new Error(state.error);
  }
  clearTimeout(reconnectTimer);
  await loadBaileys();
  const { default: makeWASocket, DisconnectReason, fetchLatestBaileysVersion } = baileys;
  const QRCode = require('qrcode');

  state = { qr: null, connected: false, me: null, starting: true, error: null };
  const { state: authState, saveCreds } = await useDbAuthState();
  let version;
  try { ({ version } = await fetchLatestBaileysVersion()); } catch { /* use bundled */ }

  sock = makeWASocket({
    version,
    auth: authState,
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    browser: ['Zooglot.DB', 'Chrome', '1.0.0'],
    logger: quietLogger(),
    getMessage: getMessageForRetry,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      try { state.qr = await QRCode.toDataURL(qr); } catch { state.qr = null; }
      state.connected = false;
    }
    if (connection === 'open') {
      state.connected = true; state.starting = false; state.qr = null; state.error = null;
      state.me = sock.user?.id ? sock.user.id.split(':')[0].split('@')[0] : null;
      console.log(`[whatsapp] connected${state.me ? ' as ' + state.me : ''}`);
    }
    if (connection === 'close') {
      state.connected = false; state.starting = false; state.qr = null;
      const code = lastDisconnect?.error?.output?.statusCode;
      sock = null;
      if (code === DisconnectReason.loggedOut) {
        await clearSession().catch(() => {});
        state.error = 'החיבור נותק (Logged out) — יש לסרוק שוב';
        console.warn('[whatsapp] logged out — session cleared');
      } else if (code === DisconnectReason.connectionReplaced) {
        // the same session was opened elsewhere; reconnecting would fight it
        state.error = 'נפתח חיבור וואטסאפ במקום אחר';
        console.warn('[whatsapp] connection replaced elsewhere');
      } else {
        // transient drop → auto-reconnect with the saved session (no re-scan)
        console.warn('[whatsapp] connection closed, reconnecting…', code || '');
        reconnectTimer = setTimeout(() => connect().catch(e => console.warn('[whatsapp] reconnect failed:', e.message)), 3000);
      }
    }
  });

  sock.ev.on('messages.upsert', async (ev) => {
    if (ev.type !== 'notify') return;
    for (const m of ev.messages) {
      try { await handleIncoming(m); }
      catch (e) { console.warn('[whatsapp] incoming error:', e.message); }
    }
  });

  return status();
}

async function disconnect() {
  clearTimeout(reconnectTimer);
  if (sock) {
    try { await sock.logout(); } catch { /* ignore */ }
    try { sock.end?.(undefined); } catch { /* ignore */ }
  }
  sock = null;
  await clearSession().catch(() => {});
  state = { qr: null, connected: false, me: null, starting: false, error: null };
  return status();
}

function status() {
  return {
    enabled: config.whatsapp.enabled,
    installed: isInstalled(),
    connected: state.connected, starting: state.starting,
    qr: state.qr, me: state.me, error: state.error,
    bandNumber: config.whatsapp.bandNumber,
  };
}

// Self-heal: if WhatsApp is enabled and a session was saved but the socket is
// not live (e.g. after a Railway restart or a silent drop), reconnect without a
// re-scan. Fire-and-forget — callers just read status() a moment later.
async function ensureLive() {
  if (!config.whatsapp.enabled || !isInstalled()) return;
  if (sock || state.starting) return;
  // id only: this runs on routine status checks, and the blob is large
  const id = await sessionRowIdOrNull().catch(() => null);
  if (!id) return; // never linked → needs a QR scan, don't auto-start
  connect().catch(e => console.warn('[whatsapp] ensureLive failed:', e.message));
}

// reconnect automatically at boot if a session was saved; otherwise wait for the
// user to link from Settings (don't spin up a socket that only yields an unscanned QR)
async function start() {
  if (!config.whatsapp.enabled) {
    console.log('[whatsapp] disabled (set ENABLE_WHATSAPP=true to activate)');
    return;
  }
  if (!isInstalled()) {
    console.warn('[whatsapp] @whiskeysockets/baileys not installed — run: npm i');
    return;
  }
  const id = await sessionRowIdOrNull().catch(() => null);
  if (id) {
    console.log('[whatsapp] restoring saved session…');
    connect().catch(e => console.warn('[whatsapp] restore failed:', e.message));
  } else {
    console.log('[whatsapp] enabled — link the band phone from Settings → WhatsApp');
  }
}

// "0501234567" / "+972501234567" / "972501234567" -> "972501234567@s.whatsapp.net"
function toJid(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) throw new Error('מספר טלפון ריק');
  const intl = digits.startsWith('972') ? digits : digits.replace(/^0/, '972');
  return `${intl}@s.whatsapp.net`;
}

const isChatId = (ref) => /@(s\.whatsapp\.net|lid)$/.test(String(ref || ''));

// A number the band has never chatted with: ask WhatsApp for the account behind
// it first, so we address the JID WhatsApp itself uses (and fail clearly when the
// number is not on WhatsApp at all, instead of sending into the void).
async function resolveJid(phoneOrJid) {
  if (isChatId(phoneOrJid)) return phoneOrJid;
  const jid = toJid(phoneOrJid);
  try {
    const [hit] = (await sock.onWhatsApp(jid)) || [];
    if (hit && !hit.exists) throw new Error('המספר אינו רשום בוואטסאפ');
    return hit?.jid || jid;
  } catch (e) {
    if (/אינו רשום/.test(e.message)) throw e;
    return jid; // lookup failed (rate limit / network) — the plain JID still works for most numbers
  }
}

async function sendToNumber(phone, text) {
  if (!sock || !state.connected) throw new Error('וואטסאפ אינו מחובר — יש לחבר מ"הגדרות"');
  const sent = await sock.sendMessage(await resolveJid(phone), { text });
  rememberSent(sent);
  return sent;
}

// send to a lead: reply straight to the stored WhatsApp chat id (works for both
// @s.whatsapp.net and @lid chats), falling back to the phone number.
// Returns { jid, id } — id lets the caller dedupe the echo Baileys emits.
// `to` overrides the lead's own chat: a lead can hold several conversations
// once other people (the groom, a parent) have been absorbed into it as
// contacts, and the reply has to go back to the thread being read.
//
// source_ref is only a chat id for leads WhatsApp itself created. For leads from
// a Zooglot form it holds the form slug, from an import a Monday item id, from
// Instagram a sender id — treating those as a phone number turned their digits
// into a random recipient. Use it only when it really is a chat id; otherwise
// fall back to the lead's phone.
async function sendToLead(lead, text, to = null) {
  if (!sock || !state.connected) throw new Error('וואטסאפ אינו מחובר — יש לחבר מ"הגדרות"');
  let target;
  if (to) target = to;
  else if (isChatId(lead.source_ref)) target = lead.source_ref;
  else target = lead.phone1;
  const jid = await resolveJid(target);
  const sent = await sock.sendMessage(jid, { text });
  rememberSent(sent);
  return { jid, id: sent?.key?.id || null };
}

// quiet pino if present, else a no-op logger Baileys accepts
function quietLogger() {
  try {
    const pino = require('pino');
    return pino({ level: 'silent' });
  } catch {
    const noop = () => {};
    const l = { level: 'silent', trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop };
    l.child = () => l;
    return l;
  }
}

const isReady = () => !!sock && state.connected;

module.exports = {
  start, connect, disconnect, status, ensureLive,
  sendToNumber, sendToLead, toJid, isReady, handleIncoming,
  _getMessageForRetry: getMessageForRetry, _rememberSent: rememberSent,
};
