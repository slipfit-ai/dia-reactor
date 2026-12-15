// The sidebar client against a stand-in helper: the real one needs macOS, Dia
// and an Accessibility grant, none of which CI has.
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { readSidebars } = require('./sidebar.js');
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

  process.exit(state.failures ? 1 : 0);
})();
