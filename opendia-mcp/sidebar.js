// Client for the sidebar helper (sidebar-helper/main.swift), the small launchd
// agent that holds the macOS Accessibility permission for Dia's sidebar.

const net = require('net');
const os = require('os');
const path = require('path');

const SUPPORT_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'dia-reactor');
const HELPER_PATH = path.join(SUPPORT_DIR, 'dia-reactor-sidebar');
const SOCKET_PATH = path.join(SUPPORT_DIR, 'sidebar.sock');
const TIMEOUT_MS = 15000;

// What the person at the keyboard has to do about each failure.
const ERROR_MESSAGES = {
  not_trusted:
    'dia-reactor-sidebar is not allowed to read Dia. Turn it on in System Settings → Privacy & Security → Accessibility.',
  dia_not_running: 'Dia is not running.',
  ax_error: 'macOS could not read the Dia window.',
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

/** Reads the raw sidebar elements of every Dia window; throws with a fix when it can't. */
async function readSidebars(socketPath = SOCKET_PATH) {
  const reply = await request({ op: 'read' }, socketPath);
  if (!reply.ok) {
    const detail = reply.code === undefined ? '' : ` (code ${reply.code})`;
    throw new Error(`${ERROR_MESSAGES[reply.error] ?? `Sidebar helper error: ${reply.error}`}${detail}`);
  }
  return reply.windows;
}

module.exports = { readSidebars, SUPPORT_DIR, HELPER_PATH, SOCKET_PATH };
