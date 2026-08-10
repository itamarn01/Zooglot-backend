const express = require('express');
const jwt = require('jsonwebtoken');
const db = require('../db');
const config = require('../config');
const google = require('../services/google');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

// Where to send the browser once Google is done with it.
//
// A relative redirect lands back on THIS server — which serves an API and no
// pages, so the user finished the consent screen and got "Cannot GET /". The
// app lives on its own origin (Vercel), and the callback has to name it.
//
// The most reliable name is the one the browser gave us when it STARTED the
// flow: /connect is called from the app itself, so its Origin header is the
// page to come back to. FRONTEND_URL wins when it is set, but the flow no
// longer depends on an environment variable being right.
const safeOrigin = (o) => (/^https?:\/\/[^/\s]+$/.test(o || '') ? o : null);

function appBase(origin) {
  if (process.env.FRONTEND_URL) return String(process.env.FRONTEND_URL).trim().replace(/\/+$/, '');
  return safeOrigin(origin) || config.frontendUrl.replace(/\/+$/, '');
}

const backToApp = (origin, params) => `${appBase(origin)}/#tab=settings&${params}`;

// public OAuth callback (Google redirects the browser here)
router.get('/oauth/callback', async (req, res) => {
  // read outside the try: a failure still has to land somewhere useful, and
  // that means knowing which app started this
  let origin = null;
  try { origin = jwt.decode(req.query.state)?.origin || null; } catch { /* unsigned read */ }
  try {
    const { code, state } = req.query;
    // state carries the user id and the page that started the flow
    const payload = jwt.verify(state, config.jwtSecret);
    origin = payload.origin || origin;
    const tokens = await google.exchangeCode(code);
    if (!tokens.refresh_token) throw new Error('לא התקבל refresh token — נסה שוב עם prompt=consent');

    let googleEmail = null;
    if (tokens.id_token) {
      try {
        googleEmail = JSON.parse(Buffer.from(tokens.id_token.split('.')[1], 'base64').toString()).email;
      } catch { /* optional */ }
    }
    const existing = await db.getBy('calendar_links', 'user_id', payload.sub);
    if (existing) {
      await db.update('calendar_links', existing.id, {
        google_refresh_token: tokens.refresh_token, google_email: googleEmail,
      });
    } else {
      await db.insert('calendar_links', {
        user_id: payload.sub, google_refresh_token: tokens.refresh_token,
        google_email: googleEmail, calendar_id: 'primary',
      });
    }
    res.redirect(backToApp(origin, 'calendar=connected'));
  } catch (e) {
    res.redirect(backToApp(origin, `calendar=error&msg=${encodeURIComponent(e.message)}`));
  }
});

router.use(requireAuth);

router.get('/status', async (req, res) => {
  const link = await db.getBy('calendar_links', 'user_id', req.user.id);
  const links = await db.list('calendar_links', {});
  res.json({
    configured: config.google.enabled,
    connected: !!link,
    google_email: link?.google_email || null,
    calendar_id: link?.calendar_id || 'primary',
    // The exact string this server sends to Google. "redirect_uri_mismatch"
    // never says what it received, so the only way to fix it is to compare the
    // two strings — which means being able to see ours.
    redirect_uri: config.google.redirectUri,
    // events go to every connected account; worth showing, because two people
    // connecting the same shared calendar would write it twice
    connections: links.map(l => ({ google_email: l.google_email, calendar_id: l.calendar_id })),
  });
});

// The calendars this account can write to. A band usually wants one shared
// calendar (the one everybody is already subscribed to), not each member's
// personal one — so the target has to be choosable.
router.get('/calendars', async (req, res) => {
  try {
    res.json({ calendars: await google.listCalendars(req.user.id) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Choose which calendar this connection writes to. Existing events are moved:
// leaving them on the old calendar would double-book the band against itself.
router.patch('/calendar-id', async (req, res) => {
  const calendarId = (req.body?.calendar_id || '').trim();
  if (!calendarId) return res.status(400).json({ error: 'יש לבחור יומן' });
  try {
    res.json(await google.setCalendar(req.user.id, calendarId));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.get('/connect', (req, res) => {
  if (!config.google.enabled) {
    return res.status(400).json({ error: 'Google OAuth לא מוגדר — הזן GOOGLE_CLIENT_ID/SECRET ב-.env' });
  }
  // carry the calling page along, so the callback knows where to come back to
  const origin = safeOrigin(req.headers.origin)
    || safeOrigin((req.headers.referer || '').match(/^https?:\/\/[^/]+/)?.[0]);
  const state = jwt.sign({ sub: req.user.id, origin }, config.jwtSecret, { expiresIn: '15m' });
  res.json({ url: google.authUrl(state) });
});

router.delete('/disconnect', async (req, res) => {
  const link = await db.getBy('calendar_links', 'user_id', req.user.id);
  if (link) await db.remove('calendar_links', link.id);
  res.json({ ok: true });
});

// push one lead to Google Calendar
router.post('/sync/:leadId', async (req, res) => {
  try {
    const lead = await db.get('leads', req.params.leadId);
    if (!lead) return res.status(404).json({ error: 'ליד לא נמצא' });
    const result = await google.pushLead(req.user.id, lead);
    res.json({ ok: true, result });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// push all open/win leads with a date, then pull remote edits back
router.post('/sync-all', async (req, res) => {
  try {
    const leads = await db.list('leads', { filters: { sale_status: ['open', 'win'] } });
    let pushed = 0;
    for (const lead of leads) {
      if (!lead.event_date) continue;
      await google.pushLead(req.user.id, lead);
      pushed++;
    }
    const pullResult = await google.pull(req.user.id);
    res.json({ ok: true, pushed, pulled: pullResult.updated ?? 0 });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

module.exports = router;
