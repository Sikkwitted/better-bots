import { TEAM_TEMPLATES } from './team-templates.js';
import { CRON_PRESETS, describeCron } from './workflow-copy.js';

/**
 * "What do you want done?" One box, or one of five ready-made desks. The host
 * draws up a team, the person reads it, and Start builds it. Every string that
 * came from a model is set as text, never as markup.
 */
export function createStartPanel({ panel, api, face, onVisibility, onStarted, onBuildOne, onConnect }) {
  const doc = panel.ownerDocument;
  const node = (tag, cls, text) => { const n = doc.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
  const button = (cls, text, onclick) => { const n = node('button', cls, text); n.type = 'button'; n.onclick = onclick; return n; };
  const timezone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };
  let template = null;
  let draft = '';
  let busy = false;
  // Leaving, or asking for something else, makes an answer still on its way stale.
  let request = 0;
  let dismissed = false;
  let models = [];
  let model = '';

  function showError(box, error) {
    box.replaceChildren(node('span', null, error.message));
    if (error.code === 'no_provider') box.append(button('ghost', 'Connect a provider', onConnect));
  }

  function renderAsk(error = null) {
    const title = node('h1', null, template ? template.ask : 'What do you want done?'); title.id = 'start-title';
    const form = node('form', 'start-form');
    const input = node('textarea'); input.id = 'start-request'; input.rows = 2; input.required = true;
    input.setAttribute('aria-labelledby', 'start-title');
    input.placeholder = template ? template.example : 'Watch for used 3080 deals and tell me each morning';
    input.value = draft;
    const go = node('button', 'primary', 'Plan it'); go.type = 'submit';
    const failure = node('p', 'start-error'); failure.setAttribute('role', 'alert');
    if (error) showError(failure, error);
    const sync = () => { draft = input.value; go.disabled = busy || !draft.trim(); };
    input.oninput = sync;
    input.onkeydown = (event) => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); if (!go.disabled) form.requestSubmit(); } };
    form.append(input, go);
    const which = node('label', 'start-when'); which.append(node('span', null, 'AI model'));
    if (models.length) {
      const choice = node('select'); choice.id = 'start-model';
      models.forEach((m, i) => { const o = node('option', null, m.label); o.value = String(i); choice.append(o); });
      choice.value = model; choice.onchange = () => { model = choice.value; };
      which.append(choice);
    }
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (busy || !draft.trim()) return;
      const mine = ++request;
      busy = true; sync(); input.disabled = true; failure.replaceChildren();
      go.textContent = 'Planning…';
      try {
        const plan = await api('POST', '/api/teams/plan', { request: draft.trim(), timezone: timezone(), ...(models[model] ? { model: models[model].id, model_provider: models[model].provider } : {}), ...(template ? { template_id: template.id } : {}) });
        busy = false;
        if (mine === request) renderPlan(plan);
      } catch (err) {
        busy = false;
        if (mine === request) renderAsk(err);
      }
    };
    const parts = [title, form, ...(models.length ? [which] : []), failure];
    if (template) parts.push(button('ghost', 'Back', () => { template = null; draft = ''; renderAsk(); }));
    else {
      const list = node('div', 'start-templates');
      for (const item of TEAM_TEMPLATES) {
        const card = button('start-template', null, () => { template = item; draft = ''; renderAsk(); });
        card.append(node('strong', null, item.title), node('span', null, item.blurb));
        list.append(card);
      }
      parts.push(node('p', 'start-or', 'Or start from a ready-made desk'), list, button('start-link', 'Build a single bot yourself', () => { close(true); onBuildOne(); }));
    }
    const body = node('div', 'start-body'); body.append(...parts);
    panel.replaceChildren(body);
    sync(); input.focus();
  }

  function renderPlan(plan) {
    const title = node('h1', null, plan.desk); title.id = 'start-title'; title.tabIndex = -1;
    const team = node('ul', 'start-team');
    for (const bot of plan.bots) {
      const row = node('li');
      const [avatar_shape, avatar_style, avatar_color] = bot.face;
      const words = node('div');
      const name = node('strong', null, bot.name); name.append(node('small', null, bot.role));
      words.append(name, node('p', null, bot.job));
      row.append(face({ name: bot.name, shape: avatar_shape, style: avatar_style, color: avatar_color }, 44), words);
      team.append(row);
    }
    const short = plan.short ? node('p', 'start-short', `You asked for ${plan.asked_for} bots. This plan has ${plan.bots.length}, counting the checker.`) : null;
    const when = node('label', 'start-when'); when.append(node('span', null, 'Runs now, then'));
    const schedule = node('select');
    const options = [{ value: '', label: 'never again (just once)' }, ...CRON_PRESETS.filter((p) => p.value !== 'custom')];
    const planned = plan.routine.cron ?? '';
    if (!options.some((o) => o.value === planned)) options.push({ value: planned, label: describeCron(planned) });
    for (const item of options) { const o = node('option', null, item.label); o.value = item.value; schedule.append(o); }
    schedule.value = planned;
    when.append(schedule);
    const failure = node('p', 'start-error'); failure.setAttribute('role', 'alert');
    const start = button('primary', 'Start', async () => {
      const mine = ++request;
      start.disabled = back.disabled = schedule.disabled = true; start.textContent = 'Starting…'; failure.replaceChildren();
      try {
        const team = await api('POST', '/api/teams/start', { plan_id: plan.id, cron: schedule.value || null });
        draft = ''; template = null;
        if (mine === request) { close(); await onStarted(team); }
      } catch (err) {
        start.disabled = back.disabled = schedule.disabled = false; start.textContent = 'Start';
        showError(failure, err);
      }
    });
    const back = button('ghost', 'Change it', () => renderAsk());
    const actions = node('div', 'start-actions'); actions.append(start, back);
    const body = node('div', 'start-body start-plan');
    body.append(title, node('p', 'start-summary', plan.summary), ...(short ? [short] : []), team, when, failure, actions);
    panel.replaceChildren(body);
    title.focus();
  }

  function close(byPerson = false) {
    if (panel.hidden) return;
    request++; busy = false; dismissed ||= byPerson;
    panel.hidden = true; panel.replaceChildren();
    onVisibility(false);
  }

  return {
    get isOpen() { return !panel.hidden; },
    get dismissed() { return dismissed; },
    open() {
      panel.hidden = false; onVisibility(true); models = []; renderAsk();
      const mine = request;
      // Only a fresh key with several models has anything to choose. The box works meanwhile.
      api('GET', '/api/teams/models').then((found) => {
        if (mine !== request || panel.hidden || panel.querySelector('.start-plan') || !found.models.length) return;
        models = found.models; model = '0'; renderAsk();
      }).catch(() => { /* Planning itself reports what is wrong. */ });
    },
    close,
  };
}
