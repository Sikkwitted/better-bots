// Ready-made desks for days when you have no idea what to ask. Shared by the page
// (which lists them) and the host (which builds the plan), and written out in full,
// so choosing one needs no AI call to set up.

const DAILY = '0 8 * * *';

export const TEAM_TEMPLATES = [
  {
    id: 'deal-watch', title: 'Deal watch', blurb: 'Finds good prices and tells you each morning.',
    ask: 'What are you shopping for?', example: 'a used RTX 3080 under $300', schedule: DAILY,
    bots: [{ name: 'Riley', role: 'deal finder', job: 'Search current public listings, open each promising one, and record its price, condition, seller and link.' }],
    check: 'every link opens, the price matches the listing, and nothing is sold, off-budget or an obvious scam',
    routine: (topic) => `Look for current listings for: ${topic}. Report the best few with price, condition and link, best first. If nothing good turned up, say so in one line.`,
  },
  {
    id: 'morning-brief', title: 'Morning brief', blurb: 'What changed overnight, in under a minute.',
    ask: 'What do you want to keep up with?', example: 'Linux gaming and local AI models', schedule: DAILY,
    bots: [{ name: 'Wren', role: 'briefer', job: 'Find what is new since yesterday from named sources and cut it down to what matters.' }],
    check: 'every item is from the last day or so, has a source link, and is not a repeat',
    routine: (topic) => `Write a brief on what is new since yesterday about: ${topic}. At most five bullets, each with a source link. Leave out anything that has not changed.`,
  },
  {
    id: 'page-watch', title: 'Page watch', blurb: 'Watches a web page and speaks up when it changes.',
    ask: 'Which page, and what matters on it?', example: 'example.com/careers, new remote jobs', schedule: DAILY,
    bots: [{ name: 'Theo', role: 'page watcher', job: 'Read the page, compare it with your saved notes from last time, and save fresh notes for next time.' }],
    check: 'the change is really on the page now and was not already reported',
    routine: (topic) => `Check this page: ${topic}. Compare it with what you saved last time, then save what you see now. Report only what changed. On the first run, describe what is there today.`,
  },
  {
    id: 'research', title: 'Research desk', blurb: 'One question, a sourced answer, checked before you see it.',
    ask: 'What do you want to know?', example: 'which budget standing desks hold up after a year', schedule: null,
    bots: [
      { name: 'Ada', role: 'lead researcher', job: 'Answer the question from good sources and write one clear conclusion.' },
      { name: 'Milo', role: 'second opinion', job: 'When Ada asks, look for evidence against the current answer and report what you find, with sources.' },
    ],
    check: 'each claim is backed by the source it cites, and what is uncertain is said plainly',
    routine: (topic) => `Answer this question: ${topic}. Lead with the conclusion, then the evidence with links, then what is still uncertain.`,
  },
  {
    id: 'write-up', title: 'Writing desk', blurb: 'Turns rough notes into something you can send.',
    ask: 'What do you need written?', example: 'a short post announcing my open source app', schedule: null,
    bots: [{ name: 'Sam', role: 'writer', job: 'Write a clean first draft in plain language and save it as a file.' }],
    check: 'it does what was asked, invents no facts, and has no filler',
    routine: (topic) => `Write this: ${topic}. Save the finished draft as a Markdown file and show it in your reply. List anything you had to assume.`,
  },
];

export const templateById = (id) => TEAM_TEMPLATES.find((t) => t.id === id) ?? null;
