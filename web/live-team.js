const SCREEN_EVERY_MS = 3_000;
const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export const VERDICT_WORDS = { pass: 'Pass', sent_back: 'Sent back', unclear: 'Unclear' };

const TOOL_WORDS = {
  WebReadPublic: ['Reading', 'Reading the web'], SandboxReadFile: ['Reading', 'Reading a file'], SandboxReadPDF: ['Reading', 'Reading a PDF'], LocalReadFile: ['Reading', 'Reading a file'],
  SandboxWriteFile: ['Writing', 'Writing a file'], SandboxUpdateJson: ['Updating', 'Updating a file'], LocalWriteFile: ['Writing', 'Writing a file'],
  OpenScreen: [null, 'Opening the desktop'], UseScreen: ['Browsing', 'Using the desktop'], SandboxRunCommand: [null, 'Running a command'],
  SendToAgent: [null, 'Handing work over'], Remember: [null, 'Making a note'], Recall: [null, 'Checking its notes'], AssembleResult: [null, 'Putting the answer together'],
};

/** One plain line for what a bot is doing right now. */
export function doingText(member, nameOf) {
  const other = member.with ? nameOf(member.with) : null;
  switch (member.state) {
    case 'approval': return 'Needs your OK';
    case 'paused': return 'Desk paused';
    case 'queued': return 'About to start';
    case 'waiting': return other ? `Waiting for ${other}` : 'Waiting for the check';
    case 'idle': return 'Free';
    default: {
      const [verb, plain] = TOOL_WORDS[member.tool] ?? [null, member.tool ? 'Using a tool' : null];
      const now = member.phase === 'typing' ? 'Writing it up' : verb && member.subject ? `${verb} ${member.subject}` : plain;
      if (member.state === 'checking') return now ? `Checking: ${now[0].toLowerCase()}${now.slice(1)}` : other ? `Checking ${other}’s work` : 'Checking the work';
      return now ?? 'Thinking';
    }
  }
}

/** Every desk as a place: characters, their screens, papers changing hands, the checker's stamp. */
export function createLivePanel({ panel, api, face, getAgent, onVisibility, onOpenAgent, onNewTeam }) {
  const doc = panel.ownerDocument;
  const node = (tag, cls, text) => { const n = doc.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
  const nameOf = (id) => getAgent(id)?.name ?? 'A bot';
  const calm = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  let teams = new Map();
  let body = null;
  let request = 0;
  let timer = null;

  function makeStation(id) {
    const root = node('li', 'station');
    const button = node('button'); button.type = 'button'; button.onclick = () => onOpenAgent(id);
    const scene = node('span', 'station-scene');
    const bot = node('span', 'station-bot');
    const monitor = node('span', 'station-monitor');
    const image = node('img'); image.alt = ''; image.hidden = true;
    const glass = node('span', 'station-glass');
    monitor.append(image, glass);
    const stamp = node('span', 'stamp'); stamp.hidden = true;
    scene.append(bot, monitor, node('span', 'station-desk'), stamp);
    const name = node('strong'), role = node('span', 'station-role'), doing = node('span', 'station-doing');
    button.append(scene, name, role, doing); root.append(button);
    return { root, bot, monitor, image, glass, stamp, name, role, doing, avatar: null };
  }

  function drawStation(station, member) {
    const agent = getAgent(member.id);
    // The host knows a checker is at work even when the roster has not caught up.
    const active = ['working', 'checking'].includes(member.state);
    station.avatar = face({ ...agent, active_run: active ? { phase: member.phase === 'typing' ? 'typing' : 'thinking' } : null }, 104, station.avatar);
    if (station.avatar.parentNode !== station.bot) station.bot.replaceChildren(station.avatar);
    station.root.className = `station is-${member.state}`;
    station.name.textContent = agent?.name ?? 'Bot';
    station.role.textContent = agent?.role ?? '';
    station.doing.textContent = doingText(member, nameOf);
    station.glass.textContent = active ? member.subject : '';
    station.live = member.screen;
    if (!member.screen) station.image.hidden = true;
    station.monitor.classList.toggle('is-on', active || member.screen);
  }

  function drawStamp(team, verdict, animate) {
    for (const [id, station] of team.stations) {
      const mine = verdict?.by === id;
      if (!mine) { station.stamp.hidden = true; station.stampId = null; continue; }
      if (station.stampId === verdict.id) continue;
      station.stampId = verdict.id;
      station.stamp.className = `stamp is-${verdict.result}`;
      station.stamp.textContent = VERDICT_WORDS[verdict.result];
      station.stamp.title = verdict.note;
      station.stamp.hidden = false;
      if (animate && !calm()) station.stamp.animate([{ transform: 'rotate(-9deg) scale(2.4)', opacity: 0 }, { transform: 'rotate(-9deg) scale(.94)', opacity: 1, offset: .7 }, { transform: 'rotate(-9deg) scale(1)', opacity: 1 }], { duration: 380, easing: 'cubic-bezier(.3,0,.2,1)' });
    }
  }

  /** A sheet of paper slides from one desk to the next. */
  async function fly(team, handoff) {
    const from = team.stations.get(handoff.from), to = team.stations.get(handoff.to);
    if (!from || !to || panel.hidden || calm() || doc.hidden) return;
    const home = team.stage.getBoundingClientRect();
    const spot = (station) => { const r = station.monitor.getBoundingClientRect(); return [r.left - home.left + r.width / 2 - 26, r.top - home.top + r.height / 2 - 32]; };
    const [x1, y1] = spot(from), [x2, y2] = spot(to);
    const paper = node('span', `paper${handoff.verdict ? ` is-${handoff.verdict}` : ''}`, handoff.verdict ? VERDICT_WORDS[handoff.verdict] : '');
    paper.setAttribute('aria-hidden', 'true');
    team.stage.append(paper);
    const at = (x, y, turn, scale) => `translate(${x}px, ${y}px) rotate(${turn}deg) scale(${scale})`;
    try {
      await paper.animate([
        { transform: at(x1, y1, 0, .5), opacity: 0 },
        { transform: at(x1, y1 - 14, -4, 1), opacity: 1, offset: .18 },
        { transform: at((x1 + x2) / 2, Math.min(y1, y2) - 44, 5, 1.08), opacity: 1, offset: .5 },
        { transform: at(x2, y2 - 14, 0, 1), opacity: 1, offset: .84 },
        { transform: at(x2, y2, 0, .5), opacity: 0 },
      ], { duration: 1500, easing: 'ease-in-out' }).finished;
    } catch { /* the view closed mid-flight */ } finally { paper.remove(); }
  }

  function makeTeam(name) {
    const root = node('section', 'live-team');
    const head = node('header');
    const status = node('span', 'live-status');
    head.append(node('h2', null, name || 'General'), status);
    const stage = node('div', 'live-stage');
    const list = node('ul', 'stations');
    stage.append(list);
    const log = node('ul', 'live-log');
    root.append(head, stage, log);
    return { root, status, stage, list, log, stations: new Map(), seen: null, flights: Promise.resolve() };
  }

  function drawTeam(team, data) {
    const ids = data.members.map((m) => m.id);
    for (const [id, station] of team.stations) if (!ids.includes(id)) { station.root.remove(); team.stations.delete(id); }
    for (const [index, member] of data.members.entries()) {
      if (!team.stations.has(member.id)) team.stations.set(member.id, makeStation(member.id));
      const station = team.stations.get(member.id);
      drawStation(station, member);
      if (team.list.children[index] !== station.root) team.list.insertBefore(station.root, team.list.children[index] ?? null);
    }
    team.status.textContent = !data.enabled ? 'Paused' : data.busy ? 'Working' : 'All free';
    team.root.classList.toggle('is-busy', data.busy);
    // What had already happened when the view opened is history, not a performance.
    const first = team.seen === null;
    const fresh = first ? [] : data.handoffs.filter((h) => !team.seen.has(h.id));
    team.seen = new Set(data.handoffs.map((h) => h.id));
    drawStamp(team, data.verdict, !first);
    for (const handoff of fresh) team.flights = team.flights.then(() => fly(team, handoff));
    team.log.replaceChildren(...data.handoffs.slice(-3).reverse().map((h) => {
      const row = node('li');
      const words = node('span', 'live-log-text');
      words.append(node('strong', null, `${nameOf(h.from)} → ${nameOf(h.to)}`));
      if (h.verdict) words.append(node('em', `is-${h.verdict}`, VERDICT_WORDS[h.verdict]));
      words.append(` ${h.text}`);
      row.append(words, node('time', null, time(h.at)));
      return row;
    }));
  }

  function render(live) {
    if (!body) {
      body = node('div', 'live-body');
      const title = node('h1', null, 'Your team, live'); title.id = 'live-title';
      body.append(title);
      panel.replaceChildren(body);
      // Whoever is busy comes first. The order then holds, so nothing jumps while you watch.
      live.teams.sort((a, b) => Number(b.busy) - Number(a.busy));
    }
    const names = new Set(live.teams.map((t) => t.desk));
    for (const [name, team] of teams) if (!names.has(name)) { team.root.remove(); teams.delete(name); }
    for (const data of live.teams) {
      if (!teams.has(data.desk)) { const team = makeTeam(data.desk); teams.set(data.desk, team); body.append(team.root); }
      drawTeam(teams.get(data.desk), data);
    }
    body.querySelector('.live-empty')?.remove();
    if (!live.teams.length) {
      const empty = node('div', 'live-empty');
      const start = node('button', 'primary', 'New team'); start.type = 'button'; start.onclick = onNewTeam;
      empty.append(node('p', null, 'Nobody is here yet. Start a team and watch it work.'), start);
      body.append(empty);
    }
  }

  function screens() {
    if (doc.hidden) return;
    for (const team of teams.values()) for (const [id, station] of team.stations) {
      if (!station.live || station.loading) continue;
      // Load out of sight, then swap, so the picture never blinks.
      const next = new Image();
      station.loading = true;
      next.onload = () => { station.loading = false; if (!station.live) return; station.image.src = next.src; station.image.hidden = false; };
      next.onerror = () => { station.loading = false; station.image.hidden = true; };
      next.src = `/api/live/screen?agent_id=${encodeURIComponent(id)}&t=${Date.now()}`;
    }
  }

  async function load() {
    const mine = ++request;
    const live = await api('GET', '/api/live');
    if (mine !== request || panel.hidden) return;
    render(live);
  }

  return {
    get isOpen() { return !panel.hidden; },
    async open(desk = null) {
      if (panel.hidden) { panel.hidden = false; onVisibility(true); timer = setInterval(screens, SCREEN_EVERY_MS); }
      await load();
      screens();
      if (desk !== null) teams.get(desk)?.root.scrollIntoView({ block: 'start' });
    },
    refresh() { return panel.hidden ? Promise.resolve() : load(); },
    close() {
      if (panel.hidden) return;
      request++; clearInterval(timer); teams = new Map(); body = null;
      panel.hidden = true; panel.replaceChildren(); onVisibility(false);
    },
  };
}
