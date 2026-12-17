// Reads one sidebar item in full, whatever it is: a tab, a dormant item, a split
// view, a Dia chat or a PDF. The item is opened in the user's window, because
// dormant items don't exist until opened and pages only load lazy content in
// front; the tab the user was on comes back afterwards.

const { ask, interpretSidebar, matchTabs, numberEntries, openItem, profileWindow, sleep, splitPanes, CHAT_TITLE } = require('./sidebar.js');
const { readPdf, NeedsUserError } = require('./pdf.js');

const LOAD_TIMEOUT_MS = 20000;
const SIDE_CHAT_TIMEOUT_MS = 4000;

/** Finds the item by its sidebar_list number, refusing if the sidebar has shifted. */
function findEntry(entries, number, title) {
  const entry = numberEntries(entries).find((candidate) => candidate.number === number);
  const wanted = title?.trim();
  if (!entry || !wanted || !entry.title.startsWith(wanted)) {
    throw new Error(
      `Sidebar item ${number} is not "${title}"` +
      `${entry ? ` but "${entry.title}"` : ''}. The sidebar may have changed: run sidebar_list again.`
    );
  }
  return entry;
}

/**
 * Waits until the opened entry has its tabs and they've finished loading.
 * A redirect can give a page another URL than its sidebar link, so for a dormant
 * tab the one that wasn't there before counts too.
 */
async function waitForTabs(profileName, entry, entries, tabsBefore, listTabs, helper) {
  const split = entry.type === 'split' ? await splitPanes(profileName, entry, entries, listTabs, helper) : null;
  const splitIds = split?.pages.map((page) => page.tabId).filter(Boolean);
  const known = new Set(tabsBefore.map((tab) => tab.id));
  const isWebPage = (tab) => /^(https?|file):/.test(tab.url ?? '');
  const deadline = Date.now() + LOAD_TIMEOUT_MS;
  for (;;) {
    const tabs = await listTabs();
    const ids = splitIds ?? [matchTabs(entries, tabs).find(({ index }) => index === entry.index).tabId];
    const opened = tabs.filter((tab) => !known.has(tab.id) && isWebPage(tab));
    const found = ids.every(Boolean)
      ? ids.map((id) => tabs.find((tab) => tab.id === id)).filter(Boolean)
      : opened.length === 1 ? opened : [];
    const timedOut = Date.now() > deadline;
    if ((split || found.length) && (timedOut || found.every((tab) => tab.status === 'complete'))) {
      return { tabs: found, stillLoading: found.some((tab) => tab.status !== 'complete'), split };
    }
    if (timedOut) throw new Error(`"${entry.title}" opened, but the extension never saw its tab.`);
    await sleep(300);
  }
}

/**
 * Rebuilds readable text from accessibility fragments. Bold and links split a
 * sentence into pieces that keep their own spaces, so pieces join when the
 * spacing or punctuation says they belong together.
 */
function chatText(fragments) {
  let text = '';
  let heading = null;
  for (const { role, text: piece } of fragments) {
    if (role === 'AXHeading') {
      text += `\n\n## ${piece}\n`;
      heading = piece;
    } else if (role === 'AXListMarker') {
      text += `\n${piece}`;
    } else if (role === 'AXButton' && piece === 'Copy query') {
      text += '\n[end of the user\'s message]\n';
    } else if (role === 'AXStaticText' && piece !== heading) {
      const joins = !text || /\s$/.test(text) || /^[\s.,;:!?)\]’”]/.test(piece);
      text += joins ? piece : `\n${piece}`;
    }
    if (role === 'AXStaticText') heading = null;
  }
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

/** Dia chats in the window: the open chat, or one in the page's side panel. */
async function readChats(profileName, helper) {
  const { title: window } = await profileWindow(profileName, helper);
  const { pages } = await helper({ op: 'page', window });
  return pages.filter(({ title }) => title === CHAT_TITLE).map(({ texts }) => chatText(texts));
}

/** Reads the open chat once two reads in a row agree, so it isn't cut off mid-load. */
async function readOpenChat(profileName, helper) {
  const deadline = Date.now() + LOAD_TIMEOUT_MS;
  let previous = '';
  while (Date.now() < deadline) {
    const [text = ''] = await readChats(profileName, helper).catch(() => []);
    if (text && text === previous) return text;
    previous = text;
    await sleep(400);
  }
  throw new Error('The Dia chat did not finish loading.');
}

/** The chat beside a page; empty when Dia doesn't draw it in time. */
async function readSideChats(profileName, helper) {
  const deadline = Date.now() + SIDE_CHAT_TIMEOUT_MS;
  for (;;) {
    const chats = (await readChats(profileName, helper)).filter(Boolean);
    if (chats.length || Date.now() > deadline) return chats;
    await sleep(400);
  }
}

/** Dia's own pages, such as notes, are closed to extensions but not to accessibility. */
async function readDiaPage(profileName, tab, helper) {
  const { title: window } = await profileWindow(profileName, helper);
  const { pages } = await helper({ op: 'page', window });
  const text = chatText(pages.find(({ title }) => title === tab.title)?.texts ?? []);
  if (!text) throw new Error(`"${tab.title}" is one of Dia's own pages and its text could not be read.`);
  return { title: tab.title, url: tab.url, text, notices: [], kind: "Dia's own page, such as a note" };
}

/** Reads one loaded tab: page text, or the PDF behind it. */
async function readTab(tab, pageText, pdfOptions) {
  if (tab.url.startsWith('file:')) {
    const local = decodeURIComponent(new URL(tab.url).pathname);
    return { title: tab.title, url: tab.url, text: '', notices: [`This is a local file. Read it directly: ${local}`] };
  }
  const looksLikePdf = /\.pdf$/i.test(new URL(tab.url).pathname);
  // PDFs show the extension an empty page, whatever their URL looks like.
  const page = looksLikePdf ? null : await pageText(tab.id);
  if (page?.char_count > 0) {
    return { title: page.title, url: page.url, text: page.text, notices: page.truncation ?? [] };
  }

  const pdf = await readPdf(tab.url, pdfOptions);
  if (pdf.text === null) {
    throw new NeedsUserError(
      `"${tab.title || tab.url}" shows no text to the extension, and downloading it didn't give a PDF (${pdf.reason}). ` +
      'If it is a PDF behind a login, ask the user for a local download.'
    );
  }
  return { title: tab.title, url: tab.url, text: pdf.text, notices: pdf.truncation, pages: pdf.pages };
}

/**
 * Reads sidebar item `item`. `listTabs` returns the extension's tabs and
 * `pageText` reads one by ID. Returns { sections, warnings }.
 */
async function readSidebarItem(profileName, { item, title, ...pdfOptions }, { listTabs, pageText, helper = ask }) {
  const { title: window } = await profileWindow(profileName, helper);
  const { items } = await helper({ op: 'links', window });
  const entries = interpretSidebar(items);
  const entry = findEntry(entries, item, title);
  const original = entries.find(({ active }) => active);
  if (!original) {
    throw new NeedsUserError('No sidebar tab is active, so there would be none to return to. Ask the user to click one.');
  }

  const tabsBefore = await listTabs();
  const warnings = [];
  const sections = [];
  if (!entry.active) await openItem(profileName, entry.index, items.length, helper);
  try {
    if (entry.type === 'chat') {
      sections.push({ title: entry.title, text: await readOpenChat(profileName, helper), notices: [], kind: 'Dia chat' });
    } else {
      const { tabs, stillLoading, split } = await waitForTabs(profileName, entry, entries, tabsBefore, listTabs, helper);
      if (split && !split.complete) warnings.push('Some pages of this split view could not be identified and were not read.');
      if (stillLoading) warnings.push(`The page was still loading after ${LOAD_TIMEOUT_MS / 1000}s; some content may be missing.`);
      for (const tab of tabs) {
        // One unreadable half of a split view shouldn't cost the other half.
        const reading = tab.url.startsWith('chrome-extension:')
          ? readDiaPage(profileName, tab, helper)
          : readTab(tab, pageText, pdfOptions);
        sections.push(await reading.catch((error) => {
          if (!split) throw error;
          return { title: tab.title, url: tab.url, text: '', notices: [error.message] };
        }));
      }
      const hasChat = entry.sideChat || split?.hasChat;
      const chats = hasChat ? await readSideChats(profileName, helper) : [];
      if (hasChat && !chats.length) {
        warnings.push(
          'This page has a Dia chat beside it, but Dia is not showing its text, which happens while its window is out of view. ' +
          'Ask the user to bring Dia to the front on this page, then read it again.'
        );
      }
      sections.push(...chats.map((text) => ({
        title: split ? 'Dia chat in this split view' : 'Side-panel Dia chat about this page', text, notices: [], kind: 'Dia chat, not part of the page',
      })));
    }
  } finally {
    if (!entry.active) await returnTo(profileName, original.index, entry.index, items.length, helper);
  }
  return { sections, warnings };
}

/** Goes back to the user's item, unless they have moved on themselves meanwhile. */
async function returnTo(profileName, index, openedIndex, count, helper) {
  const { items } = await profileWindow(profileName, helper);
  if (items[openedIndex]?.selected) await openItem(profileName, index, count, helper);
}

/** Renders readSidebarItem's result. Cut-offs go first so they can't be missed. */
function formatReading({ sections, warnings }) {
  const notices = [...warnings, ...sections.flatMap((section) => section.notices)];
  const body = sections.map(({ title, url, text, kind, pages }) => [
    `📖 ${title || '(untitled)'}`,
    url && `🌐 ${url}`,
    [kind, pages && `PDF, ${pages} pages`, `${text.length} characters`].filter(Boolean).join(' · '),
    '',
    text,
  ].filter((line) => line !== undefined).join('\n'));
  return [
    ...(notices.length ? [['⚠️ Not everything is here:', ...notices.map((notice) => `- ${notice}`)].join('\n')] : []),
    ...body,
  ].join('\n\n');
}

const SIDEBAR_READ_TOOL = {
  name: 'sidebar_read',
  description:
    "Read one sidebar item in full: a tab, a dormant item, a split view (all its pages), a Dia chat or a PDF. Run sidebar_list first and pass the item's number and title. The item is opened in the user's window while it is read, then the user's tab is brought back. A Dia chat in a page's side panel is included, labeled as separate. Read items one at a time. \"Not everything is here\" at the top lists what is missing: fetch the rest where the notice says how (a long PDF continues with pdf_first_page), otherwise tell the user what wasn't read. If chat text is missing, ask the user to bring Dia to the front on that page, then read it again. A result starting with \"Needs the user\" (a password-protected or login-gated PDF) is a known limit: ask the user for the password or a local copy, don't try to work around it.",
  inputSchema: {
    type: 'object',
    properties: {
      item: { type: 'number', description: 'Item number from sidebar_list' },
      title: { type: 'string', description: "The item's title from sidebar_list, or its beginning" },
      pdf_max_pages: { type: 'number', default: 70, description: 'Most PDF pages to return' },
      pdf_first_page: { type: 'number', default: 1, description: 'PDF page to start from, to continue a long one' },
    },
    required: ['item', 'title'],
  },
};

module.exports = { readSidebarItem, formatReading, returnTo, chatText, SIDEBAR_READ_TOOL };
