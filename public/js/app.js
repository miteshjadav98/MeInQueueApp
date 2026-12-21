/* Shared helpers for every MeInQueue page. No framework, no build step. */

export const store = {
  get token() { return localStorage.getItem('mq.staff.token') || ''; },
  set token(value) { value ? localStorage.setItem('mq.staff.token', value) : localStorage.removeItem('mq.staff.token'); },
  get slug() { return localStorage.getItem('mq.staff.slug') || ''; },
  set slug(value) { value ? localStorage.setItem('mq.staff.slug', value) : localStorage.removeItem('mq.staff.slug'); },
  rememberTicket(code, orgSlug, orgName) {
    const list = store.tickets().filter((t) => t.code !== code);
    list.unshift({ code, orgSlug, orgName, at: Date.now() });
    localStorage.setItem('mq.tickets', JSON.stringify(list.slice(0, 8)));
  },
  tickets() {
    try { return JSON.parse(localStorage.getItem('mq.tickets') || '[]'); } catch { return []; }
  },
};

export class ApiError extends Error {
  constructor(message, status, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

async function request(method, path, body) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (store.token) headers.Authorization = `Bearer ${store.token}`;

  const res = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const payload = text ? JSON.parse(text) : {};
  if (!res.ok) throw new ApiError(payload.error || `Request failed (${res.status})`, res.status, payload.details);
  return payload;
}

export const api = {
  get: (path) => request('GET', path),
  post: (path, body = {}) => request('POST', path, body),
  patch: (path, body = {}) => request('PATCH', path, body),
};

/* ------------------------------------------------------------------- DOM */

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'html') node.innerHTML = value;
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, '');
    else if (value !== false && value != null) node.setAttribute(key, value);
  }
  for (const child of [].concat(children)) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export function notice(target, message, kind = 'error') {
  if (!target) return;
  target.textContent = message || '';
  target.className = `notice ${kind}`;
  target.hidden = !message;
}

/* ------------------------------------------------------------ formatting */

export function waitLabel(minutes) {
  if (minutes == null) return '—';
  if (minutes <= 0) return 'Now';
  minutes = Math.ceil(minutes);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} hr ${rest} min` : `${hours} hr`;
}

export function clockLabel(timestamp, timezone) {
  if (!timestamp) return '—';
  return new Intl.DateTimeFormat(undefined, {
    hour: '2-digit', minute: '2-digit', timeZone: timezone,
  }).format(new Date(timestamp));
}

export const STATUS_LABEL = {
  waiting: 'Waiting',
  called: 'Called — head over',
  serving: 'Being served',
  done: 'Finished',
  cancelled: 'Cancelled',
  no_show: 'Missed',
};

export const STATUS_TONE = {
  waiting: 'accent', called: 'warn', serving: 'good',
  done: '', cancelled: 'bad', no_show: 'bad',
};

/* ---------------------------------------------------------------- live-ness */

/**
 * Subscribes to an org's event stream and calls `onUpdate` whenever anything
 * changes. Falls back to polling if the stream drops, so the page is never
 * silently stale.
 */
export function live(slug, onUpdate, { pollMs = 20000 } = {}) {
  let source = null;
  let closed = false;
  let retry = 1000;

  const poll = setInterval(onUpdate, pollMs);

  const connect = () => {
    if (closed) return;
    source = new EventSource(`/api/orgs/${encodeURIComponent(slug)}/stream`);
    source.addEventListener('open', () => {
      retry = 1000;
      document.dispatchEvent(new CustomEvent('mq:live', { detail: { connected: true } }));
    });
    source.addEventListener('update', () => onUpdate());
    source.addEventListener('error', () => {
      document.dispatchEvent(new CustomEvent('mq:live', { detail: { connected: false } }));
      source.close();
      if (closed) return;
      retry = Math.min(retry * 2, 30000);
      setTimeout(connect, retry);
    });
  };
  connect();

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') onUpdate();
  });

  return () => { closed = true; clearInterval(poll); source && source.close(); };
}

/** Marks the little "live" dot in a page header. */
export function bindLiveDot(dot) {
  if (!dot) return;
  document.addEventListener('mq:live', (event) => {
    dot.classList.toggle('stale', !event.detail.connected);
    dot.title = event.detail.connected ? 'Live updates on' : 'Reconnecting…';
  });
}

/* ------------------------------------------------------------------ misc */

export function siteHeader(active = '') {
  const link = (href, label) => el('a', { href, 'aria-current': active === label ? 'page' : false, text: label });
  return el('header', { class: 'site' }, [
    el('a', { class: 'brand', href: '/' }, [el('span', { class: 'mark', text: 'Q' }), 'MeInQueue']),
    el('nav', {}, [link('/', 'Home'), link('/new', 'For business'), link('/staff', 'Staff')]),
  ]);
}

export function mountHeader(active) {
  const slot = $('#site-header');
  if (slot) slot.replaceWith(siteHeader(active));
}

export function slugFromPath(index = 2) {
  return decodeURIComponent(location.pathname.split('/').filter(Boolean)[index - 1] || '');
}

/** Browser notification + a short beep when it is nearly the customer's turn. */
export const alerts = {
  async enable() {
    if (!('Notification' in window)) return false;
    if (Notification.permission === 'granted') return true;
    if (Notification.permission === 'denied') return false;
    return (await Notification.requestPermission()) === 'granted';
  },
  fire(title, body) {
    try {
      if ('Notification' in window && Notification.permission === 'granted') {
        new Notification(title, { body, tag: 'meinqueue' });
      }
    } catch { /* notifications are a nicety, never a hard failure */ }
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain); gain.connect(ctx.destination);
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.001, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.2, ctx.currentTime + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.5);
      osc.start(); osc.stop(ctx.currentTime + 0.5);
    } catch { /* audio blocked before a user gesture — fine */ }
  },
};
