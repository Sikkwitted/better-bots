import { describeSchedule } from './workflow-copy.js';

const DAY = 86_400_000;
const startOfDay = (ms) => new Date(ms).setHours(0, 0, 0, 0);
const time = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** "8:00 AM", "Tomorrow 8:00 AM", "Thu 8:00 AM", in the reader's own clock. */
export function whenText(iso, now = Date.now()) {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '';
  const days = Math.round((startOfDay(at) - startOfDay(now)) / DAY);
  if (days === 0) return time(at);
  if (days === 1) return `Tomorrow ${time(at)}`;
  if (days === -1) return `Yesterday ${time(at)}`;
  const date = new Date(at);
  return `${Math.abs(days) < 7 ? date.toLocaleDateString([], { weekday: 'short' }) : date.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time(at)}`;
}

export const greeting = (hour) => (hour < 5 ? 'Still up?' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening');

/** One sentence that says whether you need to read any further. */
export function daySummary({ finished, needs, working, next }, now = Date.now()) {
  const parts = [];
  if (needs.length) parts.push(needs.length === 1 ? '1 thing needs you' : `${needs.length} things need you`);
  const failed = finished.filter((f) => f.ok === false).length;
  if (finished.length > failed) parts.push(`${finished.length - failed} finished`);
  if (failed) parts.push(`${failed} didn’t finish`);
  if (working.length) parts.push(`${working.length} working now`);
  const first = parts.length ? `${parts.join(', ')}.` : 'All quiet.';
  return next.length ? `${first} Next run: ${whenText(next[0].due_at, now)}.` : first;
}

export const hasToday = (today) => Boolean(today && (today.finished.length || today.needs.length || today.next.length));

/** A routine keeps its own clock; name that clock when it is not the reader's. */
export function routineWhen(routine, zone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const words = describeSchedule(routine);
  if (!routine.cron) return words;
  const own = routine.timezone ?? 'UTC';
  return own === zone ? words : `${words} (${own.split('/').at(-1).replace(/_/g, ' ')} time)`;
}

/** The home screen. Reads /api/today; every action opens the place that already handles it. */
export function createTodayPanel({ panel, api, face, getAgent, describeApproval, onVisibility, onOpenAgent, onWatch, onReview, onRoutines, onOpenWork, card }) {
  const doc = panel.ownerDocument;
  const SEEN = 'better-bots-today-seen';
  const node = (tag, cls, text) => { const n = doc.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
  // What was new when the page was opened stays marked until the next visit.
  let seenBefore = null;
  let drawn = null;
  let request = 0;
  const readSeen = () => { try { return Number(localStorage.getItem(SEEN)) || 0; } catch { return 0; } };
  const markSeen = (iso) => { try { localStorage.setItem(SEEN, String(Date.parse(iso))); } catch { /* private window: everything just stays new */ } };

  function row({ agent, title, text, side, cls = '', onclick, fresh = false, below = null }) {
    const item = node('li');
    const button = node('button', `today-row ${cls}`.trim()); button.type = 'button'; button.onclick = onclick;
    const words = node('span', 'today-words');
    const head = node('strong', null, title);
    if (fresh) head.append(node('em', 'today-new', 'New'));
    words.append(head, node('span', null, text));
    button.append(face(agent, 40), words, node('span', 'today-side', side));
    item.append(button);
    if (below) item.append(below);
    return item;
  }
  function section(title, rows, footer) {
    if (!rows.length) return null;
    const box = node('section', 'today-section');
    const list = node('ul'); list.append(...rows);
    box.append(node('h2', null, title), list);
    if (footer) box.append(footer);
    return box;
  }

  function render(today) {
    const now = Date.parse(today.now);
    const name = (id) => getAgent(id)?.name ?? 'A bot';
    const needs = today.needs.map((n) => row({
      agent: getAgent(n.agent_id), cls: 'needs', side: 'Review', onclick: () => onReview(n),
      title: n.kind === 'approval' ? `${name(n.agent_id)} needs your OK` : n.kind === 'blocked' ? `${name(n.agent_id)} ${n.reason === 'other' ? 'hit a problem' : 'is stuck'}` : 'Something was interrupted',
      text: n.kind === 'approval' ? describeApproval(n, name(n.agent_id)) : n.kind === 'blocked' ? n.detail : n.memory ? 'A memory may not have been saved.' : 'A task may not have finished. Nothing was retried.',
    }));
    const working = today.working.map((id) => row({ agent: getAgent(id), title: name(id), text: 'Working on it', side: 'Watch', onclick: () => onWatch(id) }));
    const finished = today.finished.map((f) => row({
      agent: getAgent(f.agent_id), cls: f.ok ? '' : 'failed', title: f.title, fresh: Date.parse(f.at) > seenBefore,
      text: f.ok ? f.summary : `Didn’t finish: ${f.summary}`, side: whenText(f.at, now),
      // What went wrong is in the conversation; what went right is the work itself.
      onclick: () => (f.ok ? onOpenWork(f.id) : onOpenAgent(f.agent_id)), below: f.ok ? card(f) : null,
    }));
    const next = today.next.map((n) => row({
      agent: getAgent(n.agent_id), title: n.name, text: `${name(n.agent_id)} · ${routineWhen(n)}`,
      side: Date.parse(n.due_at) <= now ? 'Due now' : whenText(n.due_at, now), onclick: onRoutines,
    }));
    const more = today.more_next ? node('p', 'today-more', `and ${today.more_next} more in All routines`) : null;
    const title = node('h1', null, greeting(new Date(now).getHours())); title.id = 'today-title';
    const body = node('div', 'today-body');
    body.append(title, node('p', 'today-summary', daySummary(today, now)),
      ...[section('Needs you', needs), section('Working now', working), section('Finished', finished), section('Up next', next, more)].filter(Boolean));
    // A live refresh must not drop the keyboard's place or scroll back to the top.
    const stops = () => [...panel.querySelectorAll('button, a')];
    const held = stops().indexOf(doc.activeElement);
    const scroll = panel.scrollTop;
    panel.replaceChildren(body);
    panel.scrollTop = scroll;
    if (held >= 0) stops()[held]?.focus();
  }

  async function load() {
    const mine = ++request;
    const today = await api('GET', '/api/today');
    if (mine !== request || panel.hidden) return;
    markSeen(today.now);
    // The clock moves on every read; redraw only when what is shown would differ.
    const signature = JSON.stringify([{ ...today, now: null }, today.now.slice(0, 16), today.needs.concat(today.finished, today.next).map((x) => getAgent(x.agent_id)?.name)]);
    if (signature === drawn) return;
    drawn = signature;
    render(today);
  }

  return {
    get isOpen() { return !panel.hidden; },
    async open() {
      if (panel.hidden) { seenBefore = readSeen(); drawn = null; panel.hidden = false; onVisibility(true); }
      await load();
    },
    refresh() { return panel.hidden ? Promise.resolve() : load(); },
    close() { if (panel.hidden) return; request++; panel.hidden = true; panel.replaceChildren(); onVisibility(false); },
  };
}
