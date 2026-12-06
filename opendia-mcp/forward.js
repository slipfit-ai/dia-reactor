// stdio forwarder: lets clients that launch the server over stdio (Claude
// Desktop's .mcpb, ChatGPT Desktop) share the one running server instead of
// starting a second one, which would fight it for the ports.
//
// Each JSON-RPC line from stdin is POSTed to the shared server's HTTP endpoint,
// and its response is written back to stdout. Requests run concurrently;
// JSON-RPC ids let the client match out-of-order responses.

const readline = require('readline');

/** True when a server already answers /health on this port. */
async function isSharedServerRunning(httpPort) {
  try {
    const res = await fetch(`http://127.0.0.1:${httpPort}/health`, {
      signal: AbortSignal.timeout(1000),
    });
    return res.ok && (await res.json()).status === 'ok';
  } catch {
    return false;
  }
}

/** Sends one JSON-RPC message to the shared server; returns its response or null. */
async function post(url, message) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(message),
    });
    if (res.status === 204) return null;
    return await res.json();
  } catch (error) {
    // Notifications get no reply; requests get an error the client can show.
    if (message.id === undefined) return null;
    return {
      jsonrpc: '2.0',
      id: message.id,
      error: {
        code: -32603,
        message: `dia-reactor server unreachable at ${url}: ${error.message}. Is it running? (server.js install)`,
      },
    };
  }
}

/** Forwards stdin to the shared server until stdin closes. */
function run(httpPort) {
  const url = `http://127.0.0.1:${httpPort}/sse`;
  console.error(`🔁 Shared dia-reactor server found; forwarding stdio to ${url}`);

  const lines = readline.createInterface({ input: process.stdin });
  lines.on('line', async (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      console.error('Ignoring a line that is not JSON:', error.message);
      return;
    }
    const response = await post(url, message);
    if (response) process.stdout.write(JSON.stringify(response) + '\n');
  });
  lines.on('close', () => process.exit(0));
}

module.exports = { isSharedServerRunning, run };
