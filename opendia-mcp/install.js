// Installs or removes dia-reactor's macOS launchd agents: the shared server, and
// the sidebar helper that holds the Accessibility permission (sidebar-helper/).
//
// The server agent runs the server.js that ran `install`, with the node binary that ran
// it unless `--node=<path>` names a stable one (Homebrew's execPath is a
// versioned Cellar path that the next upgrade deletes). So an installer only has
// to invoke this command with the runtime it ships: nothing here depends on a
// repo checkout or on the system's node.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { SUPPORT_DIR, HELPER_APP, HELPER_PATH, SOCKET_PATH } = require('./sidebar.js');

const LOG_DIR = path.join(os.homedir(), 'Library', 'Logs', 'dia-reactor');

/** Names one launchd agent and the files that belong to it. */
function agent(label, logName) {
  return {
    label,
    plistPath: path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`),
    logPath: path.join(LOG_DIR, logName),
  };
}

const SERVER = agent('ai.slipfit.dia-reactor', 'server.log');
const SIDEBAR = agent('ai.slipfit.dia-reactor.sidebar', 'sidebar.log');
const HELPER_SOURCE = path.join(__dirname, 'sidebar-helper');
const DOMAIN = `gui/${process.getuid?.()}`;

/** XML-escapes a value for a plist <string>. */
function xml(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Builds the launchd definition that keeps `programArgs` running as this agent. */
function plist({ label, logPath }, programArgs) {
  const argsXml = programArgs
    .map((arg) => `    <string>${xml(arg)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xml(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(logPath)}</string>
</dict>
</plist>
`;
}

/** True while launchd still knows the agent. */
function isLoaded({ label }) {
  try {
    execFileSync('launchctl', ['print', `${DOMAIN}/${label}`], { stdio: 'ignore' });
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
function bootout(target) {
  if (!isLoaded(target)) return;
  execFileSync('launchctl', ['bootout', `${DOMAIN}/${target.label}`], { stdio: 'ignore' });
  const deadline = Date.now() + 10000;
  while (isLoaded(target)) {
    if (Date.now() > deadline) throw new Error(`launchd did not unload ${target.label} within 10s`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
}

/** Writes the agent's definition and starts it, replacing a running copy. */
function bootstrap(target, programArgs) {
  fs.mkdirSync(path.dirname(target.plistPath), { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.writeFileSync(target.plistPath, plist(target, programArgs));
  bootout(target);
  execFileSync('launchctl', ['bootstrap', DOMAIN, target.plistPath], { stdio: 'inherit' });
}

/** Stops the agent and deletes its definition; the log stays. */
function remove(target) {
  bootout(target);
  fs.rmSync(target.plistPath, { force: true });
  console.error(`✅ launchd agent ${target.label} removed (log kept at ${target.logPath})`);
}

function install(serverPath, nodePath) {
  if (!fs.existsSync(nodePath)) throw new Error(`node not found at ${nodePath}`);
  bootstrap(SERVER, [nodePath, serverPath, '--sse-only']);
  console.error(`✅ dia-reactor installed as launchd agent ${SERVER.label}`);
  console.error(`   node:   ${nodePath}`);
  console.error(`   server: ${serverPath}`);
  console.error(`   log:    ${SERVER.logPath}`);
}

/**
 * Compiles the sidebar helper and starts it. It's packaged as an app so that
 * System Settings shows its name and icon. Separate from `install` because a
 * rebuilt binary is expected to need its Accessibility permission again, which
 * a routine server reinstall shouldn't cost.
 */
function installSidebar() {
  const run = (command, ...args) => execFileSync(command, args, { stdio: 'inherit' });
  // Built beside the live app and swapped in, so a failed build changes nothing.
  const staged = path.join(SUPPORT_DIR, 'build', path.basename(HELPER_APP));
  const contents = path.join(staged, 'Contents');
  fs.mkdirSync(SUPPORT_DIR, { recursive: true, mode: 0o700 });
  fs.rmSync(path.dirname(staged), { recursive: true, force: true });
  fs.mkdirSync(path.join(contents, 'MacOS'), { recursive: true });
  fs.mkdirSync(path.join(contents, 'Resources'));
  fs.copyFileSync(path.join(HELPER_SOURCE, 'Info.plist'), path.join(contents, 'Info.plist'));
  fs.copyFileSync(path.join(HELPER_SOURCE, 'AppIcon.icns'), path.join(contents, 'Resources', 'AppIcon.icns'));
  run('xcrun', 'swiftc', '-O', path.join(HELPER_SOURCE, 'main.swift'),
    '-o', path.join(contents, 'MacOS', path.basename(HELPER_PATH)));
  run('codesign', '--force', '--sign', '-', staged);

  fs.rmSync(HELPER_APP, { recursive: true, force: true });
  fs.renameSync(staged, HELPER_APP);
  fs.rmSync(path.dirname(staged), { recursive: true });
  bootstrap(SIDEBAR, [HELPER_PATH, SOCKET_PATH]);
  console.error(`✅ Sidebar helper installed as launchd agent ${SIDEBAR.label}`);
  console.error(`   helper: ${HELPER_APP}`);
  console.error(`   log:    ${SIDEBAR.logPath}`);
  console.error('👉 Turn on dia-reactor-sidebar in System Settings → Privacy & Security → Accessibility.');
  console.error('   If it was already on from an earlier build, remove it with − and add it again.');
}

function uninstallSidebar() {
  remove(SIDEBAR);
  fs.rmSync(HELPER_APP, { recursive: true, force: true });
  fs.rmSync(SOCKET_PATH, { force: true });
}

const COMMANDS = {
  install,
  uninstall: () => remove(SERVER),
  'install-sidebar': installSidebar,
  'uninstall-sidebar': uninstallSidebar,
};

/** Runs one of COMMANDS; exits the process with its status. */
function run(command, serverPath, nodePath = process.execPath) {
  if (process.platform !== 'darwin') {
    console.error(`❌ ${command} supports macOS only`);
    process.exit(1);
  }
  try {
    COMMANDS[command](serverPath, nodePath);
    process.exit(0);
  } catch (error) {
    console.error(`❌ ${command} failed: ${error.message}`);
    process.exit(1);
  }
}

module.exports = { run };
