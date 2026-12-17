// Reads Dia's sidebar as the user sees it.
//
// The raw elements come from the sidebar helper (sidebar-helper/main.swift), the
// small launchd agent that holds the macOS Accessibility permission. This file
// gives them meaning: tabs, split views, groups. If a Dia update changes the
// sidebar's structure, reading fails with what was expected instead of guessing.

const net = require('net');
const os = require('os');
const path = require('path');

const SUPPORT_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'dia-reactor');
const HELPER_APP = path.join(SUPPORT_DIR, 'dia-reactor-sidebar.app');
const HELPER_PATH = path.join(HELPER_APP, 'Contents', 'MacOS', 'dia-reactor-sidebar');
const SOCKET_PATH = path.join(SUPPORT_DIR, 'sidebar.sock');
const TIMEOUT_MS = 15000;

// What the person at the keyboard has to do about each failure.
const ERROR_MESSAGES = {
  not_trusted:
    'dia-reactor-sidebar is not allowed to read Dia. Turn it on in System Settings → Privacy & Security → Accessibility.',
  dia_not_running: 'Dia is not running.',
  ax_error: 'macOS could not read the Dia window.',
  window_not_found: 'The Dia window changed while it was being read. Try again.',
  sidebar_not_found: "Dia's sidebar is not showing. Open it and try again.",
  item_moved: 'The sidebar changed while it was being read. Try again.',
  clipboard_concealed:
    'The clipboard holds a password, so it was left alone. Reading links goes through the clipboard: copy something else, or wait for the password to clear, then try again.',
};

/** Sends one request line to the helper and resolves with its parsed reply. */
function request(message, socketPath) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const chunks = [];
    socket.setTimeout(TIMEOUT_MS, () =>
      socket.destroy(new Error(`The sidebar helper did not answer within ${TIMEOUT_MS / 1000}s.`)));
    socket.on('connect', () => socket.write(`${JSON.stringify(message)}\n`));
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(new Error(`The sidebar helper sent an unreadable reply: ${error.message}`));
      }
    });
    socket.on('error', (error) => {
      const missing = ['ENOENT', 'ECONNREFUSED'].includes(error.code);
      reject(missing
        ? new Error('The sidebar helper is not running. Install it with: node server.js install-sidebar')
        : error);
    });
  });
}

/** Runs one helper operation; throws with a fix when it fails. */
async function ask(message, socketPath = SOCKET_PATH) {
  const reply = await request(message, socketPath);
  if (!reply.ok) {
    const detail = reply.code === undefined ? '' : ` (code ${reply.code})`;
    throw new Error(`${ERROR_MESSAGES[reply.error] ?? `Sidebar helper error: ${reply.error}`}${detail}`);
  }
  return reply;
}

/** Reads the raw sidebar elements of every Dia window macOS reports. */
async function readSidebars(socketPath) {
  return (await ask({ op: 'read' }, socketPath)).windows;
}

const GROUP_INDENT = 16;
const COLLAPSED_GROUP_HEIGHT = 43;

function structureError(expected, index, item) {
  return new Error(
    `Dia's sidebar no longer looks as expected, probably after a Dia update. Expected ${expected}; ` +
    `item ${index} is ${JSON.stringify({ role: item?.role, title: item?.title, frame: item?.frame })}.`
  );
}

/**
 * Turns raw elements into sidebar entries, in order:
 *   { type: 'tab', index, title, url, active, group }
 *   { type: 'chat', index, title, active, group }
 *   { type: 'split', index, title, active, group }
 *   { type: 'collapsed_group' }
 * Tabs and splits also get `sideChat`: a Dia chat is open beside the page.
 * `group` numbers the expanded group an entry sits in, or is null. Groups carry
 * no name in the accessibility tree, and a collapsed one hides its members.
 */
function interpretSidebar(items) {
  // Dia sometimes shows a "Recents" header above "+ New Tab".
  const start = items.findIndex((item) => item.role === 'AXUnknown' && item.childCount === 1);
  if (start < 0) throw structureError('a "+ New Tab" button', 0, items[0]);
  const newTab = items[start];
  const left = newTab.frame.x;
  let groupCount = 0;
  let openGroup = null;

  return items.slice(start + 1).flatMap((item, offset) => {
    const index = start + 1 + offset;
    const { role, title, frame } = item;

    if (role === 'AXUnknown' && frame?.x === left) {
      if (frame.height <= COLLAPSED_GROUP_HEIGHT) return [{ type: 'collapsed_group' }];
      openGroup = { number: ++groupCount, bottom: frame.y + frame.height };
      return [];
    }
    if (role !== 'AXRadioButton') throw structureError('a tab or a group', index, item);

    const indented = frame.x === left + GROUP_INDENT;
    if (!indented && frame.x !== left) throw structureError(`a tab at x=${left} or x=${left + GROUP_INDENT}`, index, item);
    if (indented && !(openGroup && frame.y < openGroup.bottom)) {
      throw structureError('an indented tab to sit inside a group', index, item);
    }
    const entry = { index, title, active: item.selected === true, group: indented ? openGroup.number : null };
    // A Dia chat has no link; its own menu command is what tells it from a tab.
    if (item.actions.includes('Delete Chat…')) return [{ type: 'chat', ...entry }];
    // Dia withdraws its "Chat With…" command while the page already has a chat beside it.
    entry.sideChat = !item.actions.some((action) => action.startsWith('Chat With'));
    return item.actions.includes('Separate Tabs')
      ? [{ type: 'split', ...entry }]
      : [{ type: 'tab', ...entry, url: item.url ?? null }];
  });
}

/** Copy Link drops tracking parameters that the tab itself still carries. */
function comparableUrl(url) {
  try {
    const parsed = new URL(url);
    [...parsed.searchParams.keys()]
      .filter((key) => key.startsWith('utm_'))
      .forEach((key) => parsed.searchParams.delete(key));
    return parsed.href;
  } catch {
    return url;
  }
}

/** Adds `tabId` to every tab entry the extension has a tab for. */
function matchTabs(entries, tabs) {
  const unclaimed = [...tabs];
  return entries.map((entry) => {
    if (entry.type !== 'tab' || !entry.url) return entry;
    const wanted = comparableUrl(entry.url);
    const at = unclaimed.findIndex((tab) => comparableUrl(tab.url) === wanted);
    return { ...entry, tabId: at < 0 ? null : unclaimed.splice(at, 1)[0].id };
  });
}

/** The accessibility title of every Dia chat, whatever the chat is called. */
const CHAT_TITLE = 'Dia chat';
const SPLIT_LOAD_TIMEOUT_MS = 10000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Profile names and window titles can differ in invisible emoji joiners. */
const plain = (text) => text.replace(/[‍️]/g, '');

/** The window showing a profile; its title reads "<profile>: <page>", or just the profile while a page loads. */
async function profileWindow(profileName, helper) {
  const windows = (await helper({ op: 'read' })).windows;
  const name = plain(profileName);
  const match = windows.find(({ title }) => plain(title) === name || plain(title).startsWith(`${name}:`));
  if (!match) {
    const open = windows.map(({ title }) => title).join(', ') || 'none';
    throw new Error(
      `No Dia window is showing the ${profileName} profile (windows found: ${open}). ` +
      'Ask the user to bring that profile up in Dia. A window on another Space is only visible if it was the last one used.'
    );
  }
  return match;
}

/**
 * Opens the item at `index` of a sidebar that had `count` items when listed.
 * Titles may change as pages load, so the count is what shows it hasn't shifted.
 * macOS reports an error even when the press works, so check the result.
 */
async function openItem(profileName, index, count, helper) {
  const current = async () => {
    const { title, items } = await profileWindow(profileName, helper);
    if (items.length !== count) throw new Error(ERROR_MESSAGES.item_moved);
    return { window: title, item: items[index] };
  };
  const { window, item } = await current();
  await helper({ op: 'press', window, index, title: item.title });
  for (let attempt = 0; attempt < 20; attempt++) {
    if ((await current()).item.selected) return;
    await sleep(100);
  }
  throw new Error(`Dia did not open "${item.title}".`);
}

/**
 * The panes of the split view that is open now: { pages: [{ title, url, tabId }],
 * hasChat, complete }. The sidebar gives a split view one name and no links, so
 * its pages are matched by title to tabs that no other entry claims. `taken`
 * holds tab IDs of other split views. A pane can also be a Dia chat.
 */
async function splitPanes(profileName, split, entries, listTabs, helper, taken = new Set()) {
  const deadline = Date.now() + SPLIT_LOAD_TIMEOUT_MS;
  let previous = '';
  for (;;) {
    const { title: window, items } = await profileWindow(profileName, helper);
    const shown = (await helper({ op: 'page', window })).pages;
    const tabs = await listTabs();
    const claimed = new Set([...taken, ...matchTabs(entries, tabs).map(({ tabId }) => tabId)]);
    const free = tabs.filter((tab) => tab.url && !claimed.has(tab.id));
    const pages = shown.filter(({ title }) => title !== CHAT_TITLE).map(({ title }) => {
      const at = free.findIndex((tab) => tab.title === title);
      const tab = at < 0 ? null : free.splice(at, 1)[0];
      return { title, url: tab?.url ?? null, tabId: tab?.id ?? null };
    });

    // The sidebar item has one child per pane, plus one. Right after opening, the
    // window can still show the last page, so two reads in a row must agree.
    const complete = shown.length >= items[split.index].childCount - 1 && pages.every(({ tabId }) => tabId);
    const current = JSON.stringify(pages);
    if ((complete && current === previous) || Date.now() > deadline) {
      return { pages, hasChat: pages.length < shown.length, complete };
    }
    previous = current;
    await sleep(250);
  }
}

/**
 * Lists one profile's sidebar. `listTabs` returns the extension's tabs.
 *
 * A split view shows its pages only while it is open, so each one is opened
 * briefly and the user's own tab is brought back afterwards.
 */
async function listSidebar(profileName, listTabs, helper = ask) {
  const { title: window } = await profileWindow(profileName, helper);
  const { items, clipboardRestored } = await helper({ op: 'links', window });
  const raw = interpretSidebar(items);
  const splits = raw.filter((entry) => entry.type === 'split');
  const original = raw.find((entry) => entry.active);
  const warnings = clipboardRestored ? [] : ['The clipboard could not be restored exactly.'];
  const panes = new Map();

  if (splits.length > 0 && !original) {
    warnings.push('Split views were left unopened because no sidebar tab is active to return to. Ask the user to click one.');
  } else if (splits.length > 0) {
    const taken = new Set();
    try {
      for (const split of splits) {
        await openItem(profileName, split.index, items.length, helper);
        const found = await splitPanes(profileName, split, raw, listTabs, helper, taken);
        found.pages.forEach(({ tabId }) => tabId && taken.add(tabId));
        panes.set(split.index, found);
      }
    } finally {
      await openItem(profileName, original.index, items.length, helper);
    }
  }

  // Dia may rename a split view once it has been opened.
  const { items: now } = splits.length ? await profileWindow(profileName, helper) : { items };
  const entries = matchTabs(raw, await listTabs()).map((entry) => entry.type !== 'split' ? entry : {
    ...entry, title: now[entry.index]?.title ?? entry.title, ...(panes.get(entry.index) ?? { pages: [], hasChat: false, complete: false }),
  });
  return { entries, warnings };
}

/** Adds the number the agent sees and uses to name an item; collapsed groups get none. */
function numberEntries(entries) {
  let number = 0;
  return entries.map((entry) => entry.type === 'collapsed_group' ? entry : { ...entry, number: ++number });
}

/** Renders listSidebar's result for the agent. */
function formatSidebar({ entries, warnings }) {
  const names = (entry) => entry ? `"${entry.title}"` : null;
  const collapsed = entries.flatMap((entry, at) => {
    if (entry.type !== 'collapsed_group') return [];
    const before = names(entries.slice(0, at).findLast((e) => e.type !== 'collapsed_group'));
    const after = names(entries.slice(at + 1).find((e) => e.type !== 'collapsed_group'));
    return [`   - ${[before && `below ${before}`, after && `above ${after}`].filter(Boolean).join(', ') || 'the only item'}`];
  });
  const state = (tabId) => tabId ? `tab_id ${tabId}` : 'dormant, no tab_id until opened';
  const link = (url) => url ?? 'URL not available';

  const lines = numberEntries(entries).map((entry) => {
    const { number } = entry;
    if (entry.type === 'collapsed_group') return '▸ [collapsed group, contents hidden]';
    const indent = entry.group ? '   ' : '';
    const tags = [entry.group && `group ${entry.group}`, entry.active && 'active', entry.sideChat && 'side-panel chat'].filter(Boolean);
    const suffix = tags.length ? ` [${tags.join(', ')}]` : '';
    if (entry.type === 'split') {
      const pages = entry.pages.map((page) => `${indent}   - ${page.title}\n${indent}     ${link(page.url)} (${state(page.tabId)})`);
      if (entry.hasChat) pages.push(`${indent}   - a Dia chat, no URL`);
      if (!entry.complete) pages.push(`${indent}   - some pages of this split view could not be identified`);
      return [`${indent}${number}. ${entry.title}${suffix} (split view)`, ...pages].join('\n');
    }
    if (entry.type === 'chat') return `${indent}${number}. ${entry.title}${suffix}\n${indent}   Dia chat, no URL`;
    return `${indent}${number}. ${entry.title}${suffix}\n${indent}   ${link(entry.url)} (${state(entry.tabId)})`;
  });

  return [
    ...warnings.map((warning) => `⚠️ ${warning}`),
    ...(collapsed.length
      ? [`⚠️ ${collapsed.length} collapsed group(s). Their tabs are missing below; ask the user to expand them, then list again:`, ...collapsed]
      : []),
    `${entries.length - collapsed.length} sidebar item(s), in order:`,
    '',
    ...lines,
  ].join('\n');
}

const SIDEBAR_LIST_TOOL = {
  name: 'sidebar_list',
  description:
    "List everything in a Dia profile's sidebar as the user sees it, in order: tabs, Dia chats, split views and groups, including dormant items that tab_list can't see. Pinned buttons and bookmarks are left out. The profile's window must be open in Dia. Split views are opened briefly to see their pages, then the user's tab is brought back. Collapsed groups hide their tabs: tell the user where they are, ask them to expand them, then list again. Until then, the list is incomplete. Item numbers and tab IDs change as the sidebar changes, so refer to items by title or URL in anything you write down, and list again if the sidebar may have changed.",
  inputSchema: { type: 'object', properties: {} },
};

module.exports = {
  ask, readSidebars, profileWindow, openItem, interpretSidebar, matchTabs, splitPanes, numberEntries, listSidebar, formatSidebar, sleep,
  CHAT_TITLE, SIDEBAR_LIST_TOOL, SUPPORT_DIR, HELPER_APP, HELPER_PATH, SOCKET_PATH,
};
