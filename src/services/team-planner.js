import { HostError, newId } from '../core/util.js';
import { parseCron, nextCronTime, isValidTimeZone } from '../core/cron.js';
import { templateById } from '../../web/team-templates.js';
import { ROOM_TOOLS } from './room-orchestrator.js';
import { parseJsonObject } from './memory-consolidation.js';

// One sentence in, a working team out. The model only PROPOSES: its reply is
// untrusted text that must survive cleanPlan() before anyone sees it, and nothing
// exists until the person presses Start. Start refers to a plan the host kept, so
// what runs is what was shown, and pressing twice cannot build two teams.

export const MAX_REQUEST_CHARS = 12_000;
export const MAX_WORKERS = 12;
const MAX_KEPT_PLANS = 50;
const MIN_GAP_MS = 15 * 60_000;
const PLAN_TIMEOUT_MS = 90_000;
const CHECKER = { name: 'Quinn', role: 'checker' };
const SPARE_NAMES = ['Riley', 'Sam', 'Ada', 'Theo', 'Wren', 'Milo', 'Ivy', 'Noah', 'June', 'Otis'];
const FACES = [
  ['round', 'headset', '#51FFCD'], ['oval', 'pencil', '#FEDE8D'], ['droplet', 'cap', '#FF8234'], ['blob', 'plain', '#37FF5D'],
  ['triangle', 'crown', '#F5FF32'], ['square', 'hair', '#B5B5B5'], ['round', 'monocle', '#FE3E51'], ['oval', 'cap', '#51FFCD'],
  ['droplet', 'headset', '#FEDE8D'], ['blob', 'pencil', '#FF8234'], ['triangle', 'plain', '#E1FFF3'], ['square', 'crown', '#37FF5D'],
];
const CHECKER_FACE = ['square', 'glasses', '#E1FFF3'];

const PLAN_SYSTEM = `You set up small teams of AI bots. The person says what they want done. If they say how many bots they want, or which ones, build exactly that. Otherwise design the smallest team that does it well.
Bots can search and read the public web, run commands and keep files in their own sandbox, use a browser, and remember facts.
They have no access to the person's email, accounts or private files unless the request says so.
Reply with JSON only, no prose:
{"asked_for":"how many bots the person asked for, as a number, or null if they did not say","desk":"2-3 word name","summary":"one sentence, what the person will get and when","bots":[{"name":"first name","role":"two or three words","job":"one or two sentences: what this bot does"}],"check":"what the checker must confirm before the person sees a result","routine":{"name":"short name","instructions":"what the first bot is told each run","cron":"five fields, or null if this is a one-off"}}
Rules: list 1 to ${MAX_WORKERS} bots. When the person names no number and no roles, prefer 1. Never merge or drop bots they asked for. The first bot runs the work, hands steps to the others and reports to the person. Do not list a checker; one is always added and counts towards the number they asked for, so for 10 bots list 9, unless they named every bot themselves: then list all of those except their checker. cron is in the person's own time zone; "each morning" is "0 8 * * *". Use null unless the person asked for something repeated or ongoing.`;

const squash = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const bad = (message) => new HostError('plan_unreadable', message);

/** A schedule worth paying for: valid, and no tighter than every 15 minutes. */
export function cleanSchedule(cron, timezone, now) {
  if (cron === null || cron === undefined || cron === '') return null;
  if (typeof cron !== 'string') throw new HostError('bad_cron', 'a schedule must be five cron fields or null');
  let parsed;
  try { parsed = parseCron(cron); } catch (error) { throw new HostError('bad_cron', error.message); }
  let at = now;
  let previous = null;
  let first = null;
  // Two days of runs are enough to catch a tight burst inside a sparse schedule.
  while (first === null || Date.parse(at) - Date.parse(first) < 2 * 86_400_000) {
    at = nextCronTime(parsed, at, timezone);
    if (!at) { if (first === null) throw new HostError('bad_cron', `"${cron}" never matches`); break; }
    first ??= at;
    if (previous !== null && Date.parse(at) - Date.parse(previous) < MIN_GAP_MS) throw new HostError('bad_cron', 'a team can run at most every 15 minutes');
    previous = at;
  }
  return parsed.expression;
}

/** Turn a proposal into a plan the host can build, or say exactly what is wrong with it. */
export function cleanPlan(raw, { timezone, now, takenNames = [], takenDesks = [] }) {
  if (!raw || typeof raw !== 'object') throw bad('the reply was not a JSON object');
  const rows = Array.isArray(raw.bots) ? raw.bots : [];
  if (!rows.length) throw bad('"bots" must list at least one bot');
  if (rows.length > MAX_WORKERS) throw bad(`"bots" may list at most ${MAX_WORKERS} bots`);
  const asked = Number.isSafeInteger(Number(raw.asked_for)) && Number(raw.asked_for) > 0 ? Number(raw.asked_for) : null;
  const instructions = squash(raw.routine?.instructions, 2_000);
  if (!instructions) throw bad('"routine.instructions" is missing');
  // Models answer this as an order ("Confirm that…") or as a fact; the sentences around it need a fact.
  const check = squash(raw.check, 400).replace(/^(?:please )?(?:confirm|check|verify|ensure|make sure)s?(?: that)? /i, '').replace(/[.\s]+$/, '');
  if (!check) throw bad('"check" is missing');

  const used = new Set(takenNames.map((n) => n.toLowerCase()));
  const claim = (wanted) => {
    let name = wanted;
    if (!name || used.has(name.toLowerCase())) name = SPARE_NAMES.find((n) => !used.has(n.toLowerCase())) ?? null;
    for (let i = 2; name === null; i++) if (!used.has(`${wanted || 'bot'} ${i}`.toLowerCase())) name = `${wanted || 'Bot'} ${i}`;
    used.add(name.toLowerCase());
    return name;
  };
  // The checker keeps its name whenever it is free, so claim it first.
  const checker = { name: used.has('quinn') ? null : claim(CHECKER.name), role: CHECKER.role, job: `Confirms that ${check}.`, checker: true, face: CHECKER_FACE };
  const workers = rows.map((row, i) => {
    const job = squash(row?.job, 600);
    if (!job) throw bad('every bot needs a "job"');
    return { name: claim(squash(row.name, 40)), role: squash(row.role, 60) || 'assistant', job, checker: false, face: FACES[i] };
  });
  checker.name ??= claim('');

  const base = squash(raw.desk, 40) || 'New desk';
  const desks = new Set([...takenDesks.map((d) => d.toLowerCase()), 'general', '']);
  let desk = base;
  for (let i = 2; desks.has(desk.toLowerCase()); i++) desk = `${base} ${i}`;
  const total = workers.length + 1;
  return {
    asked_for: asked, short: asked !== null && total < asked,
    desk, summary: squash(raw.summary, 240), check, timezone, bots: [...workers, checker],
    routine: { name: squash(raw.routine?.name, 60) || desk, instructions, cron: cleanSchedule(raw.routine?.cron, timezone, now) },
  };
}

const workerPrompt = (bot, plan, { first, checker, roomId, mates }) => [
  `You are ${bot.name}, ${bot.role} on the ${plan.desk} desk. ${bot.job}`,
  'Use your tools rather than describing them. Never claim something you did not see. If a source or tool fails, say which one and what you did instead.',
  'Do enough to answer well, then stop. A few good sources beat dozens, and every step costs the person money. Note in your answer what you did not cover.',
  first && mates.length
    ? `Your team, in order:\n${mates.map((m) => `- ${m.name} (${m.id}), ${m.role}: ${m.job}`).join('\n')}\nGive each step to the bot whose job it is with SendToAgent, with everything it needs; do not do their jobs yourself. Steps that do not depend on each other go out together. Answers arrive on a later turn, so end your turn after sending. Skip a bot only when this request has nothing for it, and say so.`
    : null,
  first
    ? `You run this desk's work and report to the person. Before you report, have it checked: send your finished draft, with its links or file names, to the checker room (target_id ${roomId}). ${checker.name} answers on a later turn, so end your turn after sending. If the verdict is PASS, give the person the final result. If it is SENT BACK, fix what was named and send it once more. After a second SENT BACK, report anyway and say plainly what was not confirmed.`
    : `Help when a teammate on this desk asks, and reply to the bot that asked.`,
  'Write short, plain answers: the result first, then the evidence.',
].filter(Boolean).join('\n\n');

const checkerPrompt = (bot, plan) => [
  `You are ${bot.name}, the checker on the ${plan.desk} desk. Nothing reaches the person until you have looked at it.`,
  `Confirm that ${plan.check}. Open the links and files that matter and look for yourself; do not take the draft's word for it.`,
  'Start your answer with PASS or SENT BACK. After SENT BACK, list exactly what is wrong and how to fix it. Send work back for errors that would mislead the person, not for style. If a source will not open for you, that alone is no reason to send it back: pass the rest and name what you could not confirm.',
].join('\n\n');

export class TeamPlanner {
  /** `defaults()` gives new bots their tools; `catalog` lists the models a person can choose. */
  constructor({ host, defaults = () => ({}), catalog = null }) {
    Object.assign(this, { host, defaults, catalog });
    this.plans = new Map();
  }

  /** The model the person already relies on, so a new team works if their bots do. */
  #model() {
    const agents = this.host.registry.list();
    const main = agents.find((a) => a.profile.lead && a.profile.model) ?? agents.find((a) => a.profile.model);
    return main ? { model: main.profile.model, model_provider: main.profile.model_provider ?? null } : {};
  }

  /**
   * A fresh API key often offers several models and names no default. The host never
   * guesses what to spend, so the person picks; `suggested` only fills in the control.
   * An empty list means there is nothing to choose.
   */
  async modelChoices() {
    const { adapter } = this.host;
    if (this.#model().model || adapter.model || !this.catalog) return { models: [], suggested: null };
    const all = (await this.catalog.list({})).models.filter((m) => !m.stale);
    const own = all.filter((m) => m.provider === adapter.fallback);
    // The router settles these two by itself.
    if (own.length === 1 || own.some((m) => m.is_default)) return { models: [], suggested: null };
    const models = [...own, ...all.filter((m) => m.provider !== adapter.fallback)].map(({ id, provider, label }) => ({ id, provider, label: label || id }));
    return { models, suggested: models[0] ?? null };
  }

  #context(timezone) {
    return {
      timezone, now: this.host.clock.iso(),
      takenNames: this.host.registry.list().map((a) => a.profile.name),
      takenDesks: this.host.listDesks().map((d) => d.name),
    };
  }

  async #ask(request, timezone, chosen) {
    const { model, model_provider: provider } = chosen;
    const messages = [{ role: 'user', content: `What I want done: ${request}\n\nMy time zone: ${timezone}` }];
    let problem;
    let spare = null;
    // One correction: models that wrap or trim the JSON almost always fix it when told.
    for (let attempt = 0; attempt < 2; attempt++) {
      let text = '';
      const signal = AbortSignal.timeout(PLAN_TIMEOUT_MS);
      try {
        for await (const event of this.host.adapter.stream(messages, [], { system: PLAN_SYSTEM, model: model ?? undefined, provider: provider ?? undefined, signal, reasoning_effort: 'low' })) {
          if (event.type === 'text' && event.text) text += event.text;
        }
      } catch (error) {
        this.host.audit.record('team.plan_failed', { error: error.message });
        throw new HostError('plan_failed', signal.aborted ? 'The AI took too long to answer. Try again.' : `The AI could not be reached: ${error.message}`);
      }
      if (signal.aborted) throw new HostError('plan_failed', 'The AI took too long to answer. Try again.');
      try {
        const plan = cleanPlan(parseJsonObject(text), this.#context(timezone));
        // Fewer bots than asked for gets one correction; after that the plan says so itself.
        if (!plan.short || attempt > 0 || plan.bots.length > MAX_WORKERS) return plan;
        spare = plan;
        throw bad(`the person asked for ${plan.asked_for} bots and this makes ${plan.bots.length} with the checker; list ${Math.min(plan.asked_for - 1, MAX_WORKERS)}`);
      } catch (error) {
        if (!(error instanceof HostError)) throw error;
        problem = error;
        messages.push({ role: 'assistant', content: text || '(empty)' }, { role: 'user', content: `That could not be used: ${error.message}. Reply again with only the corrected JSON.` });
      }
    }
    if (spare) return spare;
    this.host.audit.record('team.plan_failed', { error: problem.message });
    throw new HostError('plan_unreadable', 'The AI did not come back with a usable team. Try saying it another way, or pick a ready-made desk.');
  }

  /** Propose a team. Creates nothing. */
  async propose({ request, template_id = null, timezone = 'UTC', model = null, model_provider = null }) {
    if (!isValidTimeZone(timezone)) throw new HostError('bad_timezone', `unknown time zone ${timezone}`);
    const text = typeof request === 'string' ? request.trim() : '';
    if (!text) throw new HostError('empty_request', 'Say what you want done.');
    if (text.length > MAX_REQUEST_CHARS) throw new HostError('request_too_long', `Keep it under ${MAX_REQUEST_CHARS} characters.`);
    const chosen = model ? { model, model_provider } : this.#model();
    // Caught here, a missing choice is a question; caught at the first run, it is a dead team.
    if (!chosen.model && (await this.modelChoices()).models.length) throw new HostError('model_needed', 'Choose which AI model this team should use.');
    let plan;
    if (template_id) {
      const t = templateById(template_id);
      if (!t) throw new HostError('unknown_template', 'That ready-made desk does not exist.');
      plan = cleanPlan({ desk: t.title, summary: t.blurb, bots: t.bots, check: t.check, routine: { name: t.title, instructions: t.routine(text), cron: t.schedule } }, this.#context(timezone));
    } else plan = await this.#ask(text, timezone, chosen);
    const kept = { id: newId('plan'), request: text, ...plan };
    this.plans.set(kept.id, { plan: kept, chosen, started: null });
    while (this.plans.size > MAX_KEPT_PLANS) this.plans.delete(this.plans.keys().next().value);
    this.host.audit.record('team.proposed', { plan_id: kept.id, desk: kept.desk, bots: kept.bots.length, template_id });
    return kept;
  }

  /** Build the team that was shown. `cron` is the one thing a person may change on the way. */
  start({ plan_id, cron }) {
    const entry = this.plans.get(plan_id);
    if (!entry) throw new HostError('plan_expired', 'This plan is no longer available. Make it again.');
    if (entry.started) return { ...entry.started, already_started: true };
    const { host } = this;
    // Names may have been taken since the plan was drawn up.
    const context = this.#context(entry.plan.timezone);
    const workers = entry.plan.bots.filter((b) => !b.checker);
    const plan = cleanPlan({ ...entry.plan, bots: workers, routine: { ...entry.plan.routine, ...(cron === undefined ? {} : { cron }) } }, context);
    const checker = plan.bots.find((b) => b.checker);
    const made = { agents: [], room: null, automation: null };
    try {
      const base = { ...this.defaults(), ...entry.chosen, desk: plan.desk };
      const create = (bot, extra = {}) => {
        const [avatar_shape, avatar_style, avatar_color] = bot.face;
        const agent = host.registry.create({ profile: { ...base, name: bot.name, role: bot.role, description: '', avatar_shape, avatar_style, avatar_color, ...extra } });
        made.agents.push(agent.id);
        return agent;
      };
      const team = plan.bots.filter((b) => !b.checker).map((bot, i) => ({ bot, agent: create(bot, { lead: i === 0 }) }));
      const check = create(checker);
      made.room = host.createRoom({ member_ids: [check.id], purpose: `${plan.desk} check`, memory: 'room', wake_for: [team[0].agent.id], tools: ROOM_TOOLS }).id;
      host.registry.updateProfile(check.id, { description: checkerPrompt(checker, plan) });
      team.forEach(({ bot, agent }, i) => host.registry.updateProfile(agent.id, { description: workerPrompt(bot, plan, { first: i === 0, checker, roomId: made.room, mates: i === 0 ? team.slice(1).map((t) => ({ ...t.bot, id: t.agent.id })) : [] }) }));
      host.updateDesk({ name: plan.desk, goal: entry.plan.request.slice(0, 4000) });
      const lead = team[0].agent.id;
      if (plan.routine.cron) {
        made.automation = host.scheduleAutomation({ agent_id: lead, name: plan.routine.name, text: plan.routine.instructions, cron: plan.routine.cron, timezone: plan.timezone }).id;
      }
      // The first run starts now, so the person sees it work before the first morning.
      const run = host.userRequest({ agent_id: lead, text: plan.routine.instructions, title: plan.routine.name });
      entry.started = { desk: plan.desk, lead_id: lead, agent_ids: made.agents, room_id: made.room, automation_id: made.automation, run_id: run.id };
    } catch (error) {
      this.#undo(made);
      host.audit.record('team.start_failed', { plan_id, error: error.message });
      throw error;
    }
    host.audit.record('team.started', { plan_id, ...entry.started });
    return entry.started;
  }

  /** Half a team is worse than none: remove whatever was made. */
  #undo({ agents, room, automation }) {
    const attempt = (fn) => { try { fn(); } catch (error) { this.host.audit.record('team.undo_failed', { error: error.message }); } };
    if (automation) attempt(() => this.host.cancelAutomation(automation));
    if (room) attempt(() => this.host.rooms.delete(room, { confirm: true, actor: 'user' }));
    for (const id of agents) attempt(() => this.host.registry.delete(id, { confirm: true, actor: 'user' }));
  }
}
