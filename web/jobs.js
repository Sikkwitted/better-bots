import { describeSchedule } from './workflow-copy.js';

// Routines are scheduled prompts in the host, never OS cron or a run-now action. This
// lists and removes them; they are made in the one form on the Desks screen.
function nextRun(job) {
  if (job.enabled === false) return 'Disabled';
  if (job.fired) return 'None — one-shot already fired';
  if (!Number.isFinite(Date.parse(job.due_at))) return 'Unavailable — invalid start';
  const timezone = job.timezone || 'UTC';
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: timezone, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(job.due_at)) + ` (${timezone})`;
  } catch { return String(job.due_at); }
}

export function createJobsPanel({ panel, api, getAgents, onVisibilityChange = () => {}, onNew = () => {}, confirm = (text) => window.confirm(text) }) {
  const doc = panel.ownerDocument;
  const $ = (id) => panel.querySelector(`#${id}`);
  const el = (tag, className, text) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };
  const list = $('jobs-list');
  let agents = getAgents();
  let items = [];
  let cancellations = [];
  let filter = null;
  let opener = null;
  let revision = 0;
  let loaded = false;
  const cards = new Map();
  const removing = new Set();

  function error(id, message = '') {
    $(id).textContent = message;
    $(id).hidden = !message;
  }
  function status(message) {
    const stopped = cancellations.reduce((n, c) => n + c.cancelled_runs.length, 0);
    const stopping = cancellations.reduce((n, c) => n + c.stopping_runs.length, 0);
    const uncertain = cancellations.reduce((n, c) => n + c.reconciliation_required.length, 0);
    $('jobs-status').textContent = message + (cancellations.length ? ` Cancellation: ${stopped} runs cancelled; ${stopping} still stopping; ${uncertain} actions need reconciliation.` : '');
  }
  function render() {
    $('jobs-heading').textContent = filter ? `Routines · ${agents.find((a) => a.id === filter)?.name || `Unavailable bot (${filter})`}` : 'All routines';
    $('jobs-new').disabled = !agents.length;
    const focused = doc.activeElement;
    const hadListFocus = list.contains(focused);
    const visible = items.filter((job) => !filter || job.agent_id === filter);
    const nodes = visible.map((job) => {
      const agent = agents.find((a) => a.id === job.agent_id);
      let card = cards.get(job.id);
      if (!card) {
        const node = el('article', 'job-card');
        const remove = el('button', 'ghost deny', 'Remove');
        remove.type = 'button';
        card = { node, remove };
        cards.set(job.id, card);
      }
      const { node, remove } = card;
      remove.disabled = removing.has(job.id);
      remove.textContent = remove.disabled ? 'Removing…' : 'Remove';
      remove.setAttribute('aria-label', `Remove ${job.name || 'unnamed routine'}`);
      remove.onclick = () => removeJob(job, remove);
      const head = el('div', 'job-card-header');
      head.append(el('h3', null, job.name || 'Unnamed routine'));
      const states = el('div');
      if (!agent) states.append(el('span', 'job-state is-unavailable', 'Unavailable bot'));
      states.append(el('span', `job-state${job.fired ? ' is-fired' : ''}`, job.fired ? 'Fired one-shot' : 'Scheduled'));
      head.append(states);
      const meta = el('dl', 'job-meta');
      const entries = [
        ['Schedule', describeSchedule(job)],
        ['Time zone', job.timezone || 'UTC'],
        ['Next run', nextRun(job)],
        ['Dispatch count', String(job.fires ?? 0)],
      ];
      for (const [label, value] of entries) meta.append(el('dt', null, label), el('dd', null, value));
      const actions = el('div', 'job-actions');
      actions.append(remove);
      node.replaceChildren(head, el('p', 'job-agent', agent?.name || `Unavailable bot (${job.agent_id})`), el('p', 'job-prompt', job.text ?? ''), meta, actions);
      return node;
    });
    list.replaceChildren(...(nodes.length ? nodes : [el('p', 'jobs-empty', loaded ? (filter ? 'No routines for this bot.' : 'No routines yet.') : 'Loading routines…')]));
    for (const id of cards.keys()) if (!items.some((job) => job.id === id)) cards.delete(id);
    // Reusing the remove control preserves its identity; reparenting may still
    // blur it in browsers.
    if (hadListFocus && !panel.hidden) (list.contains(focused) ? focused : $('jobs-new').disabled ? $('jobs-close') : $('jobs-new')).focus();
  }

  async function refresh({ removed = false } = {}) {
    const request = ++revision;
    const notice = removed ? 'Routine cancelled. ' : '';
    status(`${notice}Loading routines…`);
    error('jobs-error');
    list.setAttribute('aria-busy', 'true');
    try {
      const data = await api('GET', '/api/automations');
      if (request !== revision) return;
      if (!Array.isArray(data.automations)) throw new Error('Invalid routines response. Try Refresh.');
      items = data.automations;
      cancellations = data.automation_cancellations ?? [];
      agents = getAgents();
      loaded = true;
      render();
      status(`${notice}${items.filter((job) => !filter || job.agent_id === filter).length} routines`);
    } catch (err) {
      if (request === revision) { error('jobs-error', `Could not load routines: ${err.message}. Use Refresh to retry.`); status(`${notice}Routines could not be refreshed.`); }
    } finally {
      if (request === revision) list.setAttribute('aria-busy', 'false');
    }
  }

  // A state request captures revision before its GET. Reject snapshots started
  // before a more recent Jobs GET, mutation, close, or accepted state snapshot.
  function update(data, expectedRevision = revision) {
    if (expectedRevision !== revision) return false;
    revision += 1;
    agents = data.agents ?? getAgents();
    items = data.automations ?? [];
    cancellations = data.automation_cancellations ?? [];
    loaded = true;
    list.setAttribute('aria-busy', 'false');
    error('jobs-error');
    render();
    status(`${items.filter((job) => !filter || job.agent_id === filter).length} routines`);
    return true;
  }

  async function removeJob(job, button) {
    if (removing.has(job.id)) return;
    if (!confirm(`Remove “${job.name || 'Unnamed routine'}”? This stops future scheduling and cancels queued and active work from this routine. Actions already performed are preserved.`)) return;
    removing.add(job.id);
    revision += 1;
    list.setAttribute('aria-busy', 'false');
    status('Removing routine…');
    const restoreFocus = doc.activeElement === button;
    button.disabled = true;
    button.textContent = 'Removing…';
    error('jobs-error');
    try {
      const result = await api('DELETE', '/api/automations', { automation_id: job.id });
      if (result?.cancellation) cancellations = [...cancellations.filter((c) => c.automation_id !== job.id), result.cancellation];
      revision += 1;
      list.setAttribute('aria-busy', 'false');
      items = items.filter((item) => item.id !== job.id);
      render();
      // Every completed mutation reconciles independently: overlapping DELETE
      // acknowledgements can invalidate both the SSE snapshot and its retry.
      await refresh({ removed: true });
    } catch (err) {
      error('jobs-error', `Could not remove routine: ${err.message}`);
      status('Routine could not be removed.');
    } finally {
      removing.delete(job.id);
      button.disabled = false;
      button.textContent = 'Remove';
      if (restoreFocus && !panel.hidden && doc.activeElement === doc.body) {
        (list.contains(button) ? button : $('jobs-new').disabled ? $('jobs-close') : $('jobs-new')).focus();
      }
    }
  }

  function close(returnFocus = true) {
    if (panel.hidden) return;
    revision += 1;
    panel.hidden = true;
    onVisibilityChange(false, filter, returnFocus);
    if (returnFocus && opener?.isConnected && !opener.disabled) opener.focus();
  }
  async function open(agentId = null, trigger = null) {
    filter = agentId;
    opener = trigger;
    agents = getAgents();
    panel.hidden = false;
    onVisibilityChange(true, filter);
    render();
    $('jobs-close').focus();
    return refresh();
  }
  $('jobs-new').onclick = () => { if (agents.length) onNew(filter); };
  $('jobs-refresh').onclick = () => refresh();
  $('jobs-close').onclick = () => close();
  panel.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.preventDefault(); close(); } });
  return { open, close, refresh, update, get revision() { return revision; }, get items() { return items; } };
}
