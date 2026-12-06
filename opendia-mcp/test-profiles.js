// Multi-profile tests: two fake extensions, one per browser profile, connect to
// the real server at once. Covers that both stay connected, that tab_list
// merges them, and that each call is routed to the right profile.
const http = require('http');
const WebSocket = require('ws');
const { sleep, makeAsserter, startServer } = require('./test-helpers');

const WS_PORT = 45557;
const HTTP_PORT = 45558;

const { assert, state } = makeAsserter();

const TOOLS = ['tab_list', 'tab_switch', 'get_selected_text'].map((name) => ({
  name, description: 'x', inputSchema: { type: 'object', properties: { tab_id: { type: 'number' } } },
}));

// A fake extension for one profile, owning the given tabs. `calls` records
// every tool call it receives, as { method, params }.
async function fakeProfile(wsPort, instanceId, tabs) {
  const ws = new WebSocket(`ws://127.0.0.1:${wsPort}`);
  const calls = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data);
    if (!msg.method) return;
    calls.push({ method: msg.method, params: msg.params });
    const result = msg.method === 'tab_list'
      ? { success: true, count: tabs.length, tabs, summary: { active_tab: tabs[0].id } }
      : { success: true, tab_id: msg.params.tab_id, text: 'selected', hasSelection: true };
    ws.send(JSON.stringify({ id: msg.id, result }));
  });
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  ws.send(JSON.stringify({ type: 'register', tools: TOOLS, instanceId }));
  await sleep(300);
  return { ws, calls };
}

const getJson = (port, path) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path }, (res) => {
    let body = '';
    res.on('data', (c) => { body += c; });
    res.on('end', () => resolve(JSON.parse(body)));
  }).on('error', reject);
});

async function run() {
  const { proc: srv, wsPort, httpPort } = await startServer({ wsPort: WS_PORT, httpPort: HTTP_PORT });

  const frames = [];
  let buf = '';
  srv.stdout.on('data', (c) => {
    buf += c.toString();
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const l of lines) {
      try { frames.push(JSON.parse(l)); } catch { /* non-JSON */ }
    }
  });
  let nextId = 1;
  const request = async (method, params) => {
    const id = nextId++;
    srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    for (let i = 0; i < 40 && !frames.some((f) => f.id === id); i++) await sleep(50);
    return frames.find((f) => f.id === id)?.result;
  };
  const callText = async (name, args) =>
    (await request('tools/call', { name, arguments: args }))?.content?.[0]?.text ?? '';

  try {
    await request('initialize', { clientInfo: { name: 'test' } });

    const a = await fakeProfile(wsPort, 'instance-aaaa', [{ id: 101, title: 'Alpha tab', url: 'https://a.test' }]);
    const b = await fakeProfile(wsPort, 'instance-bbbb', [{ id: 202, title: 'Beta tab', url: 'https://b.test' }]);

    // --- both profiles stay connected ---
    const health = await getJson(httpPort, '/health');
    assert('two profiles connected at once', health.profiles?.length === 2, JSON.stringify(health.profiles));
    assert('first profile kept its socket', a.ws.readyState === WebSocket.OPEN);
    assert('unnamed profiles fall back to a short ID',
      health.profiles.map((p) => p.name).join() === 'profile aaaa,profile bbbb', JSON.stringify(health.profiles));

    const listed = (await request('tools/list'))?.tools ?? [];
    assert('every tool accepts a profile argument', listed.every((t) => t.inputSchema.properties.profile));

    // --- tab_list merges every profile ---
    const tabs = await callText('tab_list', {});
    assert('tab_list shows both profiles\' tabs, grouped',
      tabs.includes('## profile aaaa') && tabs.includes('Alpha tab') &&
      tabs.includes('## profile bbbb') && tabs.includes('Beta tab'), tabs.slice(0, 200));

    // --- a tab ID goes to the profile that owns it ---
    await callText('tab_switch', { tab_id: 202 });
    assert('tab_id call routed to the owning profile',
      b.calls.some((c) => c.method === 'tab_switch') && !a.calls.some((c) => c.method === 'tab_switch'));

    // --- no tab: the last-focused profile ---
    a.ws.send(JSON.stringify({ type: 'focus' }));
    await sleep(100);
    await callText('get_selected_text', {});
    assert('no-tab call goes to the focused profile (A)', a.calls.some((c) => c.method === 'get_selected_text'));
    b.ws.send(JSON.stringify({ type: 'focus' }));
    await sleep(100);
    const fromB = await callText('get_selected_text', {});
    assert('focus moves with the user (B)', b.calls.some((c) => c.method === 'get_selected_text'));
    assert('result names the profile used', fromB.startsWith('🧭 Profile: profile bbbb'), fromB.slice(0, 40));

    // --- an explicit profile wins, and isn't forwarded ---
    await callText('get_selected_text', { profile: 'AAAA' });
    const last = a.calls[a.calls.length - 1];
    assert('profile argument picks the profile', last.method === 'get_selected_text' && a.calls.length === 3,
      JSON.stringify(a.calls.map((c) => c.method)));
    assert('profile argument is not passed to the extension', !('profile' in last.params));
    const unknown = await callText('get_selected_text', { profile: 'nope' });
    assert('unknown profile is a clear error', unknown.includes('No connected Dia profile matches "nope"'), unknown);

    // --- a reconnect replaces only its own profile's socket ---
    const a2 = await fakeProfile(wsPort, 'instance-aaaa', [{ id: 101, title: 'Alpha tab', url: 'https://a.test' }]);
    await sleep(300);
    assert('same profile reconnecting closes its old socket', a.ws.readyState === WebSocket.CLOSED);
    assert('other profile untouched', b.ws.readyState === WebSocket.OPEN);
    assert('still two profiles', (await getJson(httpPort, '/health')).profiles.length === 2);

    // --- one profile leaving leaves the other working ---
    a2.ws.close();
    await sleep(400);
    const onlyB = await callText('tab_list', {});
    assert('remaining profile still serves calls', onlyB.includes('Beta tab') && !onlyB.includes('##'), onlyB.slice(0, 80));
    b.ws.close();
  } finally {
    srv.kill();
    await sleep(200);
  }
}

run()
  .then(() => {
    console.log(state.failures === 0 ? '\n✅ Multi-profile tests passed' : `\n❌ ${state.failures} failure(s)`);
    process.exit(state.failures === 0 ? 0 : 1);
  })
  .catch((e) => {
    console.error('❌ Harness error:', e.message);
    process.exit(1);
  });
