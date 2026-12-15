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
 *   { type: 'split', index, title, pages: [{ title }], active, group }
 *   { type: 'collapsed_group' }
 * `group` numbers the expanded group an entry sits in, or is null. Groups carry
 * no name in the accessibility tree, and a collapsed one hides its members.
 */
function interpretSidebar(items) {
  const [newTab, ...rest] = items;
  if (newTab?.role !== 'AXUnknown' || newTab.childCount !== 1) {
    throw structureError('"+ New Tab" first', 0, newTab);
  }
  const left = newTab.frame.x;
  let groupCount = 0;
  let openGroup = null;

  return rest.flatMap((item, offset) => {
    const index = offset + 1;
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
    return item.actions.includes('Separate Tabs')
      ? [{ type: 'split', ...entry, pages: item.texts.map((text) => ({ title: text })) }]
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

/**
 * Adds `tabId` to every entry the extension has a tab for, and `url` to split
 * pages. Split views have no Copy Link, so their pages match by title, and only
 * against tabs no other entry claimed.
 */
function matchTabs(entries, tabs) {
  const unclaimed = [...tabs];
  const claim = (matches) => {
    const at = unclaimed.findIndex(matches);
    return at < 0 ? null : unclaimed.splice(at, 1)[0];
  };
  const withTabs = entries.map((entry) => {
    if (entry.type !== 'tab' || !entry.url) return entry;
    const wanted = comparableUrl(entry.url);
    return { ...entry, tabId: claim((tab) => comparableUrl(tab.url) === wanted)?.id ?? null };
  });
  return withTabs.map((entry) => entry.type !== 'split' ? entry : {
    ...entry,
    pages: entry.pages.map((page) => {
      const tab = claim(({ title, url }) => url && title === page.title);
      return { ...page, url: tab?.url ?? null, tabId: tab?.id ?? null };
    }),
  });
}

/** True while some split page's URL is still unknown. */
const missesUrls = (entry) => entry.type === 'split' && entry.pages.some((page) => !page.url);

const SPLIT_LOAD_TIMEOUT_MS = 10000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Profile names and window titles can differ in invisible emoji joiners. */
const plain = (text) => text.replace(/[‍️]/g, '');

/** The window showing a profile; its title reads "<profile>: <page>". */
async function profileWindow(profileName, helper) {
  const windows = (await helper({ op: 'read' })).windows;
  const match = windows.find(({ title }) => plain(title).startsWith(`${plain(profileName)}:`));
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
 * Lists one profile's sidebar. `listTabs` returns the extension's tabs.
 *
 * An unopened split view gives up its URLs only once it is open, so each one is
 * opened briefly and the user's own tab is brought back afterwards.
 */
async function listSidebar(profileName, listTabs, helper = ask) {
  const { title: window } = await profileWindow(profileName, helper);
  const { items, clipboardRestored } = await helper({ op: 'links', window });
  const raw = interpretSidebar(items);
  let entries = matchTabs(raw, await listTabs());

  const unopened = entries.filter(missesUrls);
  const original = raw.find((entry) => entry.active);
  const warnings = clipboardRestored ? [] : ['The clipboard could not be restored exactly.'];
  if (unopened.length > 0 && !original) {
    warnings.push('Split views were left unopened because no sidebar tab is active to return to. Ask the user to click one.');
  } else if (unopened.length > 0) {
    try {
      for (const split of unopened) {
        await openItem(profileName, split.index, items.length, helper);
        const deadline = Date.now() + SPLIT_LOAD_TIMEOUT_MS;
        do {
          await sleep(250);
          entries = matchTabs(raw, await listTabs());
        } while (missesUrls(entries.find(({ index }) => index === split.index)) && Date.now() < deadline);
      }
    } finally {
      await openItem(profileName, original.index, items.length, helper);
    }
  }
  return { entries, warnings };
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

  let number = 0;
  const lines = entries.map((entry) => {
    if (entry.type === 'collapsed_group') return '▸ [collapsed group, contents hidden]';
    const indent = entry.group ? '   ' : '';
    const tags = [entry.group && `group ${entry.group}`, entry.active && 'active'].filter(Boolean);
    const suffix = tags.length ? ` [${tags.join(', ')}]` : '';
    number += 1;
    if (entry.type === 'split') {
      const pages = entry.pages.map((page) => `${indent}   - ${page.title}\n${indent}     ${link(page.url)} (${state(page.tabId)})`);
      return [`${indent}${number}. Split view${suffix}`, ...pages].join('\n');
    }
    if (entry.type === 'chat') return `${indent}${number}. ${entry.title}${suffix}\n${indent}   Dia chat, no URL`;
    return `${indent}${number}. ${entry.title}${suffix}\n${indent}   ${link(entry.url)} (${state(entry.tabId)})`;
  });

  return [
    ...warnings.map((warning) => `⚠️ ${warning}`),
    ...(collapsed.length
      ? [`⚠️ ${collapsed.length} collapsed group(s). Their tabs are missing below; ask the user to expand them, then list again:`, ...collapsed]
      : []),
    `${number} sidebar item(s), in order:`,
    '',
    ...lines,
  ].join('\n');
}

const SIDEBAR_LIST_TOOL = {
  name: 'sidebar_list',
  description:
    "List everything in a Dia profile's sidebar as the user sees it, in order: tabs, Dia chats, split views and groups, including dormant items that tab_list can't see. Pinned buttons and bookmarks are left out. The profile's window must be open in Dia. An unopened split view is opened briefly to get its URLs, then the user's tab is brought back. Collapsed groups hide their tabs: ask the user to expand them.",
  inputSchema: { type: 'object', properties: {} },
};

module.exports = {
  readSidebars, interpretSidebar, matchTabs, listSidebar, formatSidebar,
  SIDEBAR_LIST_TOOL, SUPPORT_DIR, HELPER_APP, HELPER_PATH, SOCKET_PATH,
};
