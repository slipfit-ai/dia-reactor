// The sidebar client against a stand-in helper: the real one needs macOS, Dia
// and an Accessibility grant, none of which CI has.
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { readSidebars, interpretSidebar, listSidebar, formatSidebar } = require('./sidebar.js');
const { readSidebarItem, formatReading } = require('./sidebar-read.js');
const { makeAsserter } = require('./test-helpers.js');

const { assert, state } = makeAsserter();

/** Serves `reply` to one client and resolves with what readSidebars made of it. */
async function readFrom(reply) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dia-reactor-'));
  const socketPath = path.join(dir, 's.sock');
  let received = '';
  const helper = net.createServer((client) => {
    client.on('data', (chunk) => {
      received += chunk;
      if (received.endsWith('\n')) client.end(`${JSON.stringify(reply)}\n`);
    });
  });
  await new Promise((resolve) => helper.listen(socketPath, resolve));
  try {
    const windows = await readSidebars(socketPath);
    return { windows, received };
  } catch (error) {
    return { error: error.message, received };
  } finally {
    helper.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

(async () => {
  console.log('Sidebar helper client');
  const windows = [{ title: 'SlipFit AI: Café', sidebarFound: true, items: [] }];
  const ok = await readFrom({ ok: true, windows });
  assert('sends one read request', ok.received === '{"op":"read"}\n');
  assert('returns the windows', JSON.stringify(ok.windows) === JSON.stringify(windows));

  const denied = await readFrom({ ok: false, error: 'not_trusted' });
  assert('names the setting when permission is missing', /Accessibility/.test(denied.error), denied.error);

  const missing = await readSidebars('/nonexistent/s.sock').catch((error) => error.message);
  assert('says how to install a missing helper', /install-sidebar/.test(missing), missing);

  console.log('Sidebar listing');
  const box = (x, y, height = 43) => ({ x, y, width: 240, height });
  const tab = (title, url, x, y, extra = {}) => ({
    role: 'AXRadioButton', title, texts: [title], url, selected: false, childCount: 2, actions: ['Copy Link', 'Chat With This Tab'], frame: box(x, y), ...extra,
  });
  const group = (y, height) => ({ role: 'AXUnknown', title: '', texts: [], actions: [], childCount: 0, frame: box(264, y, height) });
  const items = [
    { role: 'AXUnknown', title: '', texts: [], actions: [], childCount: 1, frame: box(264, 124) },
    tab('First', 'https://a.test/', 264, 165, { selected: true }),
    group(206, 43),
    group(250, 120),
    tab('Member', 'https://b.test/?x=1', 280, 290),
    tab('Pair', undefined, 264, 400, { childCount: 4, actions: ['Separate Tabs', 'Chat With These Tabs'] }),
    tab('A chat', undefined, 264, 441, { actions: ['Delete Chat…'] }),
  ];

  // A stand-in Dia: pressing the split loads its two tabs, beside a chat pane.
  const tabs = [
    { id: 1, title: 'First', url: 'https://a.test/' },
    { id: 2, title: 'Member', url: 'https://b.test/?utm_source=x&x=1' },
  ];
  const pressed = [];
  const helper = async ({ op, index }) => {
    if (op === 'links') return { items, clipboardRestored: true };
    if (op === 'read') {
      const active = pressed.at(-1) ?? 1;
      return { windows: [{ title: 'Work: First', items: items.map((item, i) => ({ ...item, selected: i === active })) }] };
    }
    if (op === 'page') return { pages: [{ title: 'Left' }, { title: 'Dia chat' }, { title: 'Right' }] };
    pressed.push(index);
    if (index === 5) tabs.push({ id: 3, title: 'Left', url: 'https://l.test/' }, { id: 4, title: 'Right', url: 'https://r.test/' });
    return { ok: true };
  };
  const listing = await listSidebar('Work', async () => tabs, helper);
  const [first, collapsed, member, split] = listing.entries;
  assert('keeps order and types', listing.entries.map((e) => e.type).join() === 'tab,collapsed_group,tab,split,chat');
  assert('marks the active tab', first.active && !member.active);
  assert('puts only the indented tab in the group', member.group === 1 && first.group === null && split.group === null && collapsed.group === undefined);
  assert('matches a tab despite its tracking parameters', member.tabId === 2);
  assert('gets both URLs of an unopened split view', split.pages.map((p) => p.url).join() === 'https://l.test/,https://r.test/');
  assert('lists the chat pane of a split view', /a Dia chat, no URL/.test(formatSidebar(listing)) && split.complete);
  assert('returns to the original tab', pressed.join() === '5,1', pressed.join());
  assert('says where the collapsed group is', /below "First", above "Member"/.test(formatSidebar(listing)));

  const recents = { role: 'AXUnknown', title: '', texts: ['Recents'], actions: [], childCount: 2, frame: box(265, 90, 34) };
  const shifted = interpretSidebar([recents, ...items]);
  assert('skips a "Recents" header, keeping helper indexes', shifted.length === 5 && shifted[0].index === 2);

  let broken = '';
  try { interpretSidebar([items[0], { ...items[1], role: 'AXRow' }]); } catch (error) { broken = error.message; }
  assert('fails loudly when the structure changes', /Expected a tab or a group.*AXRow/.test(broken), broken);

  const wrong = await listSidebar('Play', async () => tabs, helper).catch((error) => error.message);
  assert('names the windows it found when the profile is missing', /Work: First/.test(wrong), wrong);

  console.log('Sidebar reading');
  // Pressing selects an item; only a page's own side panel shows a chat.
  let active = 1;
  const readable = [...items];
  readable[4] = { ...items[4], actions: ['Copy Link'] }; // no "Chat With…": a chat sits beside it
  const chat = { title: 'Dia chat', texts: [
    { role: 'AXStaticText', text: 'Why?' }, { role: 'AXButton', text: 'Copy query' },
    { role: 'AXStaticText', text: 'A ' }, { role: 'AXStaticText', text: 'good' }, { role: 'AXStaticText', text: ' reason.' },
  ] };
  const dia = async ({ op, index }) => {
    if (op === 'links') return { items: readable, clipboardRestored: true };
    if (op === 'press') { active = index; return {}; }
    if (op === 'page' && active === 5) return { pages: [{ title: 'Left', texts: [] }, chat, { title: 'Right', texts: [] }] };
    if (op === 'page') return { pages: [{ title: 'Page', texts: [] }, ...(active === 1 ? [] : [chat])] };
    // While a page loads, the window title is the profile's name alone.
    return { windows: [{ title: active === 1 ? 'Work: First' : 'Work', items: readable.map((item, i) => ({ ...item, selected: i === active })) }] };
  };
  const loaded = async () => tabs.map((t) => ({ ...t, status: 'complete' }));
  const pageText = async (id) => ({ title: `Tab ${id}`, url: 'https://b.test/', text: 'Body', char_count: 4, truncation: ['cut'] });
  const read = (item, title) => readSidebarItem('Work', { item, title }, { listTabs: loaded, pageText, helper: dia });

  const page = formatReading(await read(2, 'Member'));
  assert('reads the page and its side-panel chat', page.includes('Body') && page.includes('not part of the page'));
  assert('puts cut-offs first', page.startsWith('⚠️') && page.includes('- cut'));
  assert('joins chat fragments into sentences', page.includes('A good reason.'));
  assert('comes back to the original tab', active === 1);
  const both = await read(3, 'Pair');
  assert('reads every pane of a split view', both.sections.length === 3 && both.warnings.length === 0);
  const chatOnly = await read(4, 'A chat');
  assert('reads a Dia chat', chatOnly.sections[0].text.includes('A good reason.'));
  const stale = await read(2, 'Something else').catch((error) => error.message);
  assert('refuses when the sidebar has shifted', /run sidebar_list again/.test(stale), stale);

  process.exit(state.failures ? 1 : 0);
})();
