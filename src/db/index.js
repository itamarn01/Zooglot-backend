const config = require('../config');

const driver = config.mockDb ? require('./mock') : require('./supabase');

// Write hooks: lets an in-memory cache (e.g. the WhatsApp phone index) drop
// itself the moment a table it mirrors changes, instead of re-reading the whole
// table from Supabase on every lookup. Every write goes through this module, so
// wrapping the writers here covers all of them.
const listeners = new Set();
function onWrite(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function notify(name) {
  for (const fn of [...listeners]) {
    try { fn(name); } catch { /* a cache must never break a write */ }
  }
}

const WRITERS = ['insert', 'insertMany', 'update', 'remove', 'removeWhere'];
const wrapped = { ...driver, onWrite };
for (const w of WRITERS) {
  if (typeof driver[w] !== 'function') continue;
  wrapped[w] = async (name, ...args) => {
    try {
      return await driver[w].call(driver, name, ...args);
    } finally {
      notify(name);
    }
  };
}

module.exports = wrapped;
