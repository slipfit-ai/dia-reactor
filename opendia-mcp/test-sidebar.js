// The sidebar client against a stand-in helper: the real one needs macOS, Dia
// and an Accessibility grant, none of which CI has.
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { readSidebars, interpretSidebar, listSidebar, formatSidebar } = require('./sidebar.js');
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
    role: 'AXRadioButton', title, texts: [title], url, selected: false, childCount: 2, actions: ['Copy Link'], frame: box(x, y), ...extra,
  });
  const group = (y, height) => ({ role: 'AXUnknown', title: '', texts: [], actions: [], childCount: 0, frame: box(264, y, height) });
  const items = [
    { role: 'AXUnknown', title: '', texts: [], actions: [], childCount: 1, frame: box(264, 124) },
    tab('First', 'https://a.test/', 264, 165, { selected: true }),
    group(206, 43),
    group(250, 120),
    tab('Member', 'https://b.test/?x=1', 280, 290),
    tab('Left/Right', undefined, 264, 400, { texts: ['Left', 'Right'], actions: ['Separate Tabs'] }),
    tab('A chat', undefined, 264, 441, { actions: ['Delete Chat…'] }),
  ];

  // A stand-in Dia: pressing the split loads its two tabs.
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
  assert('returns to the original tab', pressed.join() === '5,1', pressed.join());
  assert('says where the collapsed group is', /below "First", above "Member"/.test(formatSidebar(listing)));

  let broken = '';
  try { interpretSidebar([items[0], { ...items[1], role: 'AXRow' }]); } catch (error) { broken = error.message; }
  assert('fails loudly when the structure changes', /Expected a tab or a group.*AXRow/.test(broken), broken);

  const wrong = await listSidebar('Play', async () => tabs, helper).catch((error) => error.message);
  assert('names the windows it found when the profile is missing', /Work: First/.test(wrong), wrong);

  process.exit(state.failures ? 1 : 0);
})();
