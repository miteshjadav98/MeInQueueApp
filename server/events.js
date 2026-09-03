'use strict';

/** Server-sent-events fan-out, one channel per organisation slug. */
const channels = new Map();

function subscribe(slug, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');

  const set = channels.get(slug) || new Set();
  set.add(res);
  channels.set(slug, set);

  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { /* closed */ }
  }, 25000);

  const cleanup = () => {
    clearInterval(heartbeat);
    const current = channels.get(slug);
    if (current) {
      current.delete(res);
      if (current.size === 0) channels.delete(slug);
    }
  };
  res.on('close', cleanup);
  res.on('error', cleanup);
}

/**
 * Nudge every listener of an org. The payload is deliberately tiny — clients
 * refetch the view they are allowed to see, so nothing private rides the wire.
 */
function publish(slug, reason = 'update') {
  const set = channels.get(slug);
  if (!set) return;
  const frame = `event: update\ndata: ${JSON.stringify({ reason, at: Date.now() })}\n\n`;
  for (const res of set) {
    try { res.write(frame); } catch { set.delete(res); }
  }
}

const listenerCount = (slug) => (channels.get(slug)?.size || 0);

module.exports = { subscribe, publish, listenerCount };
