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
    scope: 'https://www.googleapis.com/auth/calendar.events openid email',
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

// Google's event palette, by id. Grey for a date that is only being held, green
// once it is actually booked — so a glance at the month says how much of it is
// real. Nothing else in the event carries that; a colour does it without being
// read.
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

// push a single lead to the connected calendar of `userId`
async function pushLead(userId, lead) {
  if (!config.google.enabled) return { mock: true, note: 'Google OAuth not configured' };
  const link = await db.getBy('calendar_links', 'user_id', userId);
  if (!link) throw new Error('Google Calendar is not connected for this user');
  if (!lead.event_date) throw new Error('Lead has no event_date to sync');

  const token = await accessToken(link.google_refresh_token);
  // scoped to THIS calendar: each connected team member gets their own event
  // row for the same lead, and patching one must not target another's id
  const existing = (await db.list('calendar_events', {
    filters: { lead_id: lead.id, calendar_id: link.calendar_id },
  }))[0];
  const body = JSON.stringify(leadToEvent(lead));
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  let rsp;
  if (existing) {
    rsp = await fetch(`${CAL}/calendars/${encodeURIComponent(link.calendar_id)}/events/${existing.google_event_id}`, {
      method: 'PATCH', headers, body,
    });
  } else {
    rsp = await fetch(`${CAL}/calendars/${encodeURIComponent(link.calendar_id)}/events`, {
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
      calendar_id: link.calendar_id, last_synced_at: new Date().toISOString(),
    });
  }
  return ev;
}

// Calendars this connection may write to. `reader` calendars are filtered out:
// offering one only produces a permission error at the first event.
async function listCalendars(userId) {
  const link = await db.getBy('calendar_links', 'user_id', userId);
  if (!link) throw new Error('היומן אינו מחובר');
  const token = await accessToken(link.google_refresh_token);
  const rsp = await fetch(`${CAL}/users/me/calendarList?minAccessRole=writer&maxResults=250`,
    { headers: { Authorization: `Bearer ${token}` } });
  if (!rsp.ok) throw new Error(`calendar list failed: ${await rsp.text()}`);
  const data = await rsp.json();
  return (data.items || []).map(c => ({
    id: c.id,
    summary: c.summaryOverride || c.summary,
    primary: !!c.primary,
    access: c.accessRole,
    selected: c.id === link.calendar_id,
  }));
}

// Point this connection at a different calendar, taking the events with it.
// Left behind, the old calendar keeps showing dates the band no longer has
// there — and the CRM would stop being able to update them.
async function setCalendar(userId, calendarId) {
  const link = await db.getBy('calendar_links', 'user_id', userId);
  if (!link) throw new Error('היומן אינו מחובר');
  if (link.calendar_id === calendarId) return { calendar_id: calendarId, moved: 0 };

  const token = await accessToken(link.google_refresh_token);
  const stale = await db.list('calendar_events', { filters: { calendar_id: link.calendar_id } });
  for (const m of stale) {
    try { await dropEvent(m, token); }
    catch (e) { console.warn(`[calendar] could not clear ${m.google_event_id}: ${e.message}`); }
  }
  await db.update('calendar_links', link.id, { calendar_id: calendarId });

  // re-create them on the new calendar, so the switch is complete rather than
  // something the user has to remember to follow with a manual sync
  const leads = await db.list('leads', { filters: { sale_status: ['open', 'win'] } });
  let moved = 0;
  for (const lead of leads) {
    if (!lead.event_date) continue;
    try { await pushLead(userId, lead); moved++; }
    catch (e) { console.warn(`[calendar] move failed for lead ${lead.id}: ${e.message}`); }
  }
  return { calendar_id: calendarId, moved };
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
      const mapping = (await db.list('calendar_events', {
        filters: { lead_id: lead.id, calendar_id: link.calendar_id },
      }))[0];
      if (!mapping) continue;
      await dropEvent(mapping, await accessToken(link.google_refresh_token));
      removed++;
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
  listCalendars, setCalendar,
};
