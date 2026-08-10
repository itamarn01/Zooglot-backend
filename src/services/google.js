// Google Calendar integration via raw REST (no heavy googleapis dependency).
// Two-way sync: leads with an event_date are pushed as calendar events, and
// pull() reads changes made in Google Calendar back onto the lead.
const config = require('../config');
const db = require('../db');

const OAUTH = 'https://oauth2.googleapis.com/token';
const CAL = 'https://www.googleapis.com/calendar/v3';

function authUrl(state) {
  const p = new URLSearchParams({
    client_id: config.google.clientId,
    redirect_uri: config.google.redirectUri,
    response_type: 'code',
    access_type: 'offline',
    prompt: 'consent',
    // `calendar`, not `calendar.events`: the app creates and owns two calendars
    // of its own (see CALENDARS), and events-only cannot list or create one —
    // it answers calendarList and calendars.insert with 403 insufficient scope.
    scope: 'https://www.googleapis.com/auth/calendar openid email',
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
}

async function exchangeCode(code) {
  const rsp = await fetch(OAUTH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: config.google.clientId,
      client_secret: config.google.clientSecret,
      redirect_uri: config.google.redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  if (!rsp.ok) throw new Error(`google token exchange failed: ${await rsp.text()}`);
  return rsp.json(); // { access_token, refresh_token, id_token, ... }
}

async function accessToken(refreshToken) {
  const rsp = await fetch(OAUTH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      refresh_token: refreshToken,
      client_id: config.google.clientId,
      client_secret: config.google.clientSecret,
      grant_type: 'refresh_token',
    }),
  });
  if (!rsp.ok) throw new Error(`google token refresh failed: ${await rsp.text()}`);
  return (await rsp.json()).access_token;
}

// TWO calendars, not one board with two colours.
//
// A single calendar can only be shown or hidden as a whole. Held dates and
// booked ones are read for different reasons — one is "can we take this?", the
// other "what are we playing?" — and the band wants to hand them out
// separately: everyone sees both, and each person decides who else gets which.
// That is a property of a calendar, not of an event, so each pipeline gets its
// own calendar that the app creates and owns.
//
// Looked up by name rather than stored: no schema change, and deleting one in
// Google simply causes it to be re-created rather than breaking the sync.
const CALENDARS = {
  open: 'KOLOT · לידים',
  win: 'KOLOT · סגורים (WON)',
};

// Google's event palette, by id. The colours stay: inside a merged view — the
// week, the phone's "all calendars" list — they are what still tells a held
// date from a booked one.
const COLOR = { open: '8', win: '10' };   // 8 = Graphite, 10 = Basil

// Which leads belong on the calendar at all. A lost lead's date is not a date
// the band is holding, and neither is a lead without one.
const belongsOnCalendar = (lead) =>
  !!lead?.event_date && (lead.sale_status === 'open' || lead.sale_status === 'win');

function leadToEvent(lead) {
  return {
    summary: `KOLOT · ${lead.name}`,
    description: [
      lead.contact_name && `איש קשר: ${lead.contact_name}`,
      lead.phone1 && `טלפון: ${lead.phone1}`,
      lead.event_location && `מיקום: ${lead.event_location}`,
      `סטטוס: ${lead.sale_status}`,
      `zooglot-lead:${lead.id}`,
    ].filter(Boolean).join('\n'),
    location: lead.event_location || undefined,
    colorId: COLOR[lead.sale_status] || COLOR.open,
    start: { date: lead.event_date },
    end: { date: lead.event_date },
  };
}

// Find the app's calendar by name, creating it the first time. Cached per
// connection: this runs on every lead write and the answer never changes.
const calCache = new Map();

async function ensureCalendar(link, token, summary) {
  const key = `${link.id}:${summary}`;
  if (calCache.has(key)) return calCache.get(key);

  const list = await fetch(`${CAL}/users/me/calendarList?minAccessRole=owner&maxResults=250`,
    { headers: { Authorization: `Bearer ${token}` } });
  if (!list.ok) {
    const err = new Error(`calendar list failed: ${await list.text()}`);
    err.scope = list.status === 403;   // the old events-only consent
    throw err;
  }
  const items = (await list.json()).items || [];
  let id = items.find(c => (c.summaryOverride || c.summary) === summary)?.id;

  if (!id) {
    const made = await fetch(`${CAL}/calendars`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ summary, timeZone: 'Asia/Jerusalem' }),
    });
    if (!made.ok) {
      const err = new Error(`calendar create failed: ${await made.text()}`);
      err.scope = made.status === 403;
      throw err;
    }
    id = (await made.json()).id;
    console.log(`[calendar] created "${summary}" (${id})`);
  }
  calCache.set(key, id);
  return id;
}

// Which of the two this lead belongs on. Falls back to the connection's own
// calendar if the account has not re-consented to the wider scope yet — an
// upgrade must not stop the sync that was already working.
async function calendarFor(link, token, lead) {
  const name = CALENDARS[lead.sale_status];
  if (!name) return link.calendar_id || 'primary';
  try {
    return await ensureCalendar(link, token, name);
  } catch (e) {
    if (!e.scope) throw e;
    console.warn('[calendar] falling back to the primary calendar — reconnect for the wider scope');
    return link.calendar_id || 'primary';
  }
}

// push a single lead to the connected calendar of `userId`
async function pushLead(userId, lead) {
  if (!config.google.enabled) return { mock: true, note: 'Google OAuth not configured' };
  const link = await db.getBy('calendar_links', 'user_id', userId);
  if (!link) throw new Error('Google Calendar is not connected for this user');
  if (!lead.event_date) throw new Error('Lead has no event_date to sync');

  const token = await accessToken(link.google_refresh_token);
  const calendarId = await calendarFor(link, token, lead);

  // Any event this connection already holds for the lead — on either calendar.
  const mine = new Set([calendarId, link.calendar_id || 'primary',
    ...[...calCache.entries()].filter(([k]) => k.startsWith(`${link.id}:`)).map(([, v]) => v)]);
  const rows = await db.list('calendar_events', { filters: { lead_id: lead.id } });
  let existing = rows.find(r => r.calendar_id === calendarId);

  // Won: it has to LEAVE the leads calendar, not appear on both. Take the old
  // one down first, so a failure halfway leaves one event rather than two.
  for (const stale of rows.filter(r => r.calendar_id !== calendarId && mine.has(r.calendar_id))) {
    try { await dropEvent(stale, token); }
    catch (e) { console.warn(`[calendar] could not move ${stale.google_event_id}: ${e.message}`); }
  }

  const body = JSON.stringify(leadToEvent(lead));
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  let rsp;
  if (existing) {
    rsp = await fetch(`${CAL}/calendars/${encodeURIComponent(calendarId)}/events/${existing.google_event_id}`, {
      method: 'PATCH', headers, body,
    });
  } else {
    rsp = await fetch(`${CAL}/calendars/${encodeURIComponent(calendarId)}/events`, {
      method: 'POST', headers, body,
    });
  }
  // The event was deleted in Google — our id is a tombstone. Drop the mapping
  // and create a fresh event instead of failing forever on a dead id.
  if (existing && (rsp.status === 404 || rsp.status === 410)) {
    await db.remove('calendar_events', existing.id);
    return pushLead(userId, lead);
  }
  if (!rsp.ok) throw new Error(`calendar push failed: ${await rsp.text()}`);
  const ev = await rsp.json();
  if (existing) {
    await db.update('calendar_events', existing.id, { last_synced_at: new Date().toISOString() });
  } else {
    await db.insert('calendar_events', {
      lead_id: lead.id, google_event_id: ev.id,
      calendar_id: calendarId, last_synced_at: new Date().toISOString(),
    });
  }
  return ev;
}

// The two calendars this connection owns, for the settings screen: their ids
// are what gets pasted into Google's "share with specific people".
async function appCalendars(userId) {
  const link = await db.getBy('calendar_links', 'user_id', userId);
  if (!link) throw new Error('היומן אינו מחובר');
  const token = await accessToken(link.google_refresh_token);
  const out = [];
  for (const [status, summary] of Object.entries(CALENDARS)) {
    try {
      out.push({ status, summary, id: await ensureCalendar(link, token, summary) });
    } catch (e) {
      out.push({ status, summary, id: null, error: e.scope ? 'scope' : e.message });
    }
  }
  return out;
}

// Remove a lead's event from one calendar (and forget the mapping).
async function dropEvent(mapping, token) {
  const rsp = await fetch(
    `${CAL}/calendars/${encodeURIComponent(mapping.calendar_id)}/events/${mapping.google_event_id}`,
    { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
  // 404/410 means it is already gone — that is the outcome we wanted
  if (!rsp.ok && rsp.status !== 404 && rsp.status !== 410) {
    throw new Error(`calendar delete failed: ${await rsp.text()}`);
  }
  await db.remove('calendar_events', mapping.id);
}

// Bring the calendar into line with one lead, on every calendar the team has
// connected. Called after any edit that a calendar can see, so renaming a
// couple or moving a date does not need a manual "sync" — the whole point of
// having the calendar is that it is already right when you look at it.
//
// Booked or held leads with a date are pushed; anything else (lost, or the date
// removed) has its event deleted, because a stale event is worse than none.
async function syncLead(lead) {
  if (!config.google.enabled || !lead) return { skipped: true };
  const links = await db.list('calendar_links', {});
  if (!links.length) return { skipped: true };

  const keep = belongsOnCalendar(lead);
  let pushed = 0, removed = 0;
  for (const link of links) {
    try {
      if (keep) { await pushLead(link.user_id, lead); pushed++; continue; }
      // it no longer belongs on ANY of them — the event may be sitting on the
      // leads calendar, the won one, or the account's own from before the split
      const mappings = await db.list('calendar_events', { filters: { lead_id: lead.id } });
      if (!mappings.length) continue;
      const token = await accessToken(link.google_refresh_token);
      for (const m of mappings) { await dropEvent(m, token); removed++; }
    } catch (e) {
      // one team member's expired token must not stop the others
      console.warn(`[calendar] sync failed for user ${link.user_id}: ${e.message}`);
    }
  }
  return { pushed, removed };
}

// A lead is being deleted: take its events with it. Runs BEFORE the row goes,
// because the mapping rows cascade away with it and we would lose the ids.
async function removeLead(leadId) {
  if (!config.google.enabled) return { removed: 0 };
  const mappings = await db.list('calendar_events', { filters: { lead_id: leadId } });
  if (!mappings.length) return { removed: 0 };
  const links = await db.list('calendar_links', {});
  const tokens = new Map();
  let removed = 0;
  for (const m of mappings) {
    try {
      const link = links.find(l => l.calendar_id === m.calendar_id) || links[0];
      if (!link) break;
      if (!tokens.has(link.id)) tokens.set(link.id, await accessToken(link.google_refresh_token));
      await dropEvent(m, tokens.get(link.id));
      removed++;
    } catch (e) {
      console.warn(`[calendar] delete failed for lead ${leadId}: ${e.message}`);
    }
  }
  return { removed };
}

// pull changes from Google back to leads (date/location edited in calendar)
async function pull(userId) {
  if (!config.google.enabled) return { mock: true, updated: 0 };
  const link = await db.getBy('calendar_links', 'user_id', userId);
  if (!link) throw new Error('Google Calendar is not connected for this user');
  const token = await accessToken(link.google_refresh_token);

  let updated = 0;
  const mappings = await db.list('calendar_events', {});
  for (const m of mappings) {
    const rsp = await fetch(
      `${CAL}/calendars/${encodeURIComponent(m.calendar_id)}/events/${m.google_event_id}`,
      { headers: { Authorization: `Bearer ${token}` } });
    if (!rsp.ok) continue;
    const ev = await rsp.json();
    if (ev.status === 'cancelled') continue;
    const lead = await db.get('leads', m.lead_id);
    if (!lead) continue;
    const newDate = ev.start?.date || (ev.start?.dateTime || '').slice(0, 10);
    const patch = {};
    if (newDate && newDate !== lead.event_date) patch.event_date = newDate;
    if (ev.location && ev.location !== lead.event_location) patch.event_location = ev.location;
    if (Object.keys(patch).length) {
      await db.update('leads', lead.id, patch);
      updated++;
    }
    await db.update('calendar_events', m.id, { last_synced_at: new Date().toISOString() });
  }
  return { updated };
}

module.exports = {
  authUrl, exchangeCode, pushLead, pull, syncLead, removeLead, belongsOnCalendar,
  appCalendars, CALENDARS,
};
