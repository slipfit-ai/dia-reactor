// Installs or removes the shared server as a macOS launchd agent.
//
// The agent runs the server.js that ran `install`, with the node binary that ran
// it unless `--node=<path>` names a stable one (Homebrew's execPath is a
// versioned Cellar path that the next upgrade deletes). So an installer only has
// to invoke this command with the runtime it ships: nothing here depends on a
// repo checkout or on the system's node.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const LABEL = 'ai.slipfit.dia-reactor';
const PLIST_PATH = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const LOG_DIR = path.join(os.homedir(), 'Library', 'Logs', 'dia-reactor');
const LOG_PATH = path.join(LOG_DIR, 'server.log');
const DOMAIN = `gui/${process.getuid?.()}`;

/** XML-escapes a value for a plist <string>. */
function xml(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Builds the launchd agent definition for the given node binary and server script. */
function plist(nodePath, serverPath) {
  const argsXml = [nodePath, serverPath, '--sse-only']
    .map((arg) => `    <string>${xml(arg)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xml(LOG_PATH)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(LOG_PATH)}</string>
</dict>
</plist>
`;
}

/** True while launchd still knows the agent. */
function isLoaded() {
  try {
    execFileSync('launchctl', ['print', `${DOMAIN}/${LABEL}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Unloads the agent if launchd has it; a missing agent is not an error.
 * bootout returns before the unload finishes, and a bootstrap in that window
 * fails with "5: Input/output error", so wait until launchd lets go.
 */
function bootout() {
  if (!isLoaded()) return;
  execFileSync('launchctl', ['bootout', `${DOMAIN}/${LABEL}`], { stdio: 'ignore' });
  const deadline = Date.now() + 10000;
  while (isLoaded()) {
    if (Date.now() > deadline) throw new Error(`launchd did not unload ${LABEL} within 10s`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
}

function install(serverPath, nodePath) {
  if (!fs.existsSync(nodePath)) throw new Error(`node not found at ${nodePath}`);
  fs.mkdirSync(path.dirname(PLIST_PATH), { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.writeFileSync(PLIST_PATH, plist(nodePath, serverPath));
  bootout();
  execFileSync('launchctl', ['bootstrap', DOMAIN, PLIST_PATH], { stdio: 'inherit' });
  console.error(`✅ dia-reactor installed as launchd agent ${LABEL}`);
  console.error(`   node:   ${nodePath}`);
  console.error(`   server: ${serverPath}`);
  console.error(`   log:    ${LOG_PATH}`);
}

function uninstall() {
  bootout();
  fs.rmSync(PLIST_PATH, { force: true });
  console.error(`✅ dia-reactor launchd agent ${LABEL} removed (log kept at ${LOG_PATH})`);
}

/** Runs `install` or `uninstall`; exits the process with its status. */
function run(command, serverPath, nodePath = process.execPath) {
  if (process.platform !== 'darwin') {
    console.error(`❌ ${command} supports macOS only`);
    process.exit(1);
  }
  try {
    if (command === 'install') install(serverPath, nodePath);
    else uninstall();
    process.exit(0);
  } catch (error) {
    console.error(`❌ ${command} failed: ${error.message}`);
    process.exit(1);
  }
}

module.exports = { run };
