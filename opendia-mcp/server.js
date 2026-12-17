#!/usr/bin/env node

const WebSocket = require("ws");
const express = require("express");
const net = require('net');
const { exec } = require('child_process');

// SSE transport
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// Command line argument parsing
const args = process.argv.slice(2);

// `install`, `install-sidebar` and their uninstalls manage the launchd agents and
// exit; they never start a server.
if (/^(un)?install(-sidebar)?$/.test(args[0])) {
  const node = args.find(arg => arg.startsWith('--node='))?.slice('--node='.length);
  require('./install.js').run(args[0], __filename, node || undefined);
}
const { ask, readSidebars, profileWindow, listSidebar, formatSidebar, SIDEBAR_LIST_TOOL } = require('./sidebar.js');
const { readSidebarItem, formatReading, returnTo, SIDEBAR_READ_TOOL } = require('./sidebar-read.js');
const { NeedsUserError } = require('./pdf.js');
const SIDEBAR_TOOLS = [SIDEBAR_LIST_TOOL, SIDEBAR_READ_TOOL];
const sseOnly = args.includes('--sse-only');

// Prefix every log line with an ISO time, so the log can show when the
// extension connected and dropped (and how long it sat idle before).
for (const method of ['log', 'error', 'warn']) {
  const write = console[method].bind(console);
  console[method] = (...parts) => write(new Date().toISOString(), ...parts);
}

function usageError(message) {
  console.error(`❌ ${message}`);
  process.exit(1);
}

// Environment fallbacks for hosts that configure the server through env rather
// than argv: the Claude Desktop DXT maps its user_config settings onto these
// DIA_REACTOR_* variables. A flag on the command line always wins over the env.
//
// Unlike an empty flag, an empty variable means "not set": an optional DXT
// field the user left blank arrives as "", and some hosts pass the raw
// `${user_config.x}` placeholder through instead of substituting it.
function envValue(name) {
  const raw = process.env[name];
  if (raw === undefined) return null;
  const value = raw.trim();
  if (value === '' || /^\$\{user_config\.[^}]*\}$/.test(value)) return null;
  return value;
}

function envFlag(name) {
  const value = envValue(name);
  return value !== null && ['1', 'true', 'yes'].includes(value.toLowerCase());
}

const enableTunnel = args.includes('--tunnel') || args.includes('--auto-tunnel') ||
  envFlag('DIA_REACTOR_ENABLE_TUNNEL');

// Returns the text after `=`, or null when the flag is absent. An empty value
// (`--token=`) is a usage error, not an empty string: treating it as falsy is
// what let `--token=` disable auth outright and `--http-host=` bind 0.0.0.0.
function argValue(name) {
  const flag = args.find(arg => arg.startsWith(`${name}=`));
  if (flag === undefined) return null;
  const value = flag.slice(name.length + 1);
  if (value === '') usageError(`${name}= requires a value`);
  return value;
}

// Digits only — Number() would accept '0x1f' and parseInt() would accept '80abc'.
function parsePort(name, raw) {
  if (raw === null) return null;
  if (!/^\d+$/.test(raw) || raw < 1 || raw > 65535) {
    usageError(`${name}=${raw} is not a valid port (expected an integer 1-65535)`);
  }
  return Number(raw);
}

function portValue(name) {
  return parsePort(name, argValue(name));
}

function envPortValue(name) {
  return parsePort(name, envValue(name));
}

// `POST /sse` hands whatever it receives to handleMCPRequest, which drives the
// browser through the extension. Keep that surface on loopback by default; the
// extension reaches it at localhost and `ngrok http` connects from this machine
// too, so neither needs an off-host bind. --http-host= widens it deliberately.
const HTTP_HOST = argValue('--http-host') ?? '127.0.0.1';

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}

// Once the MCP surface is reachable beyond this machine — widened bind or an
// ngrok tunnel — loopback stops being the boundary and callers must present a
// token. Locally it stays off so existing setups keep working untouched.
const explicitToken = argValue('--token') ?? envValue('DIA_REACTOR_TOKEN');
const requiresToken = enableTunnel || !isLoopbackHost(HTTP_HOST);
const AUTH_TOKEN = requiresToken
  ? (explicitToken ?? crypto.randomBytes(24).toString('hex'))
  : null;

// Kept in step with opendia-mcp/package.json by the release checklist.
// package.json can't be required: the published package ships only server.js.
const SERVER_VERSION = '0.1.0';

// Default ports
const wsPortArg = portValue('--ws-port');
const httpPortArg = portValue('--http-port');
const portArg = portValue('--port');
const wsPortEnv = envPortValue('DIA_REACTOR_WS_PORT');
const httpPortEnv = envPortValue('DIA_REACTOR_HTTP_PORT');
const WS_PORT = wsPortArg ?? portArg ?? wsPortEnv ?? 5555;
const HTTP_PORT = httpPortArg ?? (portArg !== null ? portArg + 1 : httpPortEnv ?? 5556);
if (HTTP_PORT > 65535) {
  usageError(`--port=${portArg} leaves no room for the HTTP port (${HTTP_PORT})`);
}
if (HTTP_PORT === WS_PORT) {
  usageError(`WebSocket and HTTP ports must differ (both ${WS_PORT})`);
}

// A shared server keeps fixed ports: every client and the extension find it
// there. So a busy port is an error to report, never a reason to kill the
// owner or drift to another port.
function checkPortInUse(port, host) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(true));
    server.listen(port, host, () => server.close(() => resolve(false)));
  });
}

function portOwner(port) {
  return new Promise((resolve) => {
    exec(`lsof -nP -iTCP:${port} -sTCP:LISTEN -Fpc`, (error, stdout) => {
      const pid = stdout?.match(/^p(\d+)/m)?.[1];
      const command = stdout?.match(/^c(.+)/m)?.[1];
      resolve(error || !pid ? null : `${command} (PID ${pid})`);
    });
  });
}

async function assertPortFree(port, host, portName) {
  if (!(await checkPortInUse(port, host))) return;
  const owner = await portOwner(port);
  console.error(`❌ ${portName} port ${port} is already in use${owner ? ` by ${owner}` : ''}.`);
  console.error('   If that is another dia-reactor server, use it or stop it first.');
  console.error('   Otherwise pick other ports with --port=<n> (uses n and n+1).');
  process.exit(1);
}

// Express app setup
const app = express();

// Loopback is not a trust boundary for a browser: a page the user visits can
// reach 127.0.0.1 too. Same rule the WebSocket handshake uses — a page announces
// itself with an http(s) Origin (or "null" when sandboxed) and is refused, while
// extension service workers send an extension-scheme Origin and non-browser MCP
// clients send none.
const EXTENSION_ORIGIN = /^(chrome|moz|safari-web)-extension:\/\//;

function isAllowedOrigin(origin) {
  return !origin || EXTENSION_ORIGIN.test(origin);
}

// Never reflect `*`, or a page could read the response to a request it is
// allowed to send. Denying the origin only omits the header; the hard refusal is
// guardOrigin below, so a simple request that skips preflight is still blocked.
app.use(cors({
  origin: (origin, callback) => callback(null, isAllowedOrigin(origin)),
  allowedHeaders: ['Content-Type', 'Cache-Control', 'Authorization'],
  methods: ['GET', 'POST', 'OPTIONS']
}));

function guardOrigin(req, res, next) {
  const origin = req.headers.origin;
  if (!isAllowedOrigin(origin)) {
    console.error(`🚫 Rejected ${req.method} ${req.path} from origin ${origin}`);
    return res.status(403).json({ error: 'Forbidden' });
  }
  return next();
}

function timingSafeEqual(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function requireToken(req, res, next) {
  if (!AUTH_TOKEN) return next();

  const header = req.headers.authorization || '';
  const provided = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!provided || !timingSafeEqual(provided, AUTH_TOKEN)) {
    console.error(`🚫 Rejected ${req.method} ${req.path} — missing or bad token`);
    return res.status(401).json({ error: 'Unauthorized' });
  }
  return next();
}

app.use(guardOrigin);
app.use(express.json());

// WebSocket server for the browser extension (will be initialized after port conflict resolution)
let wss = null;
// One entry per connected browser profile, keyed by the instance ID its
// extension generates on first run: { id, ws, name, connectedAt }.
const profiles = new Map();
// The profile whose window was focused most recently. Calls that name no tab go there.
let lastFocusedProfileId = null;
// Which profile owns each tab ID, learned from tab_list and tab_create results.
const tabOwners = new Map();
let unnamedProfileCounter = 0;
let availableTools = [];

// Dia keeps each profile's extension storage under its own folder, and its
// Local State file maps those folders to profile names.
const DIA_USER_DATA = path.join(os.homedir(), "Library", "Application Support", "Dia", "User Data");

// Names a profile by finding which profile folder's extension storage holds
// its instance ID. Falls back to a short ID when Dia's files can't tell.
function resolveProfileName(instanceId, extensionId) {
  const fallback = `profile ${instanceId.slice(-4)}`;
  if (!extensionId) return fallback;
  try {
    const localState = JSON.parse(fs.readFileSync(path.join(DIA_USER_DATA, "Local State"), "utf8"));
    for (const [dir, info] of Object.entries(localState.profile?.info_cache ?? {})) {
      const storeDir = path.join(DIA_USER_DATA, dir, "Local Extension Settings", extensionId);
      if (!fs.existsSync(storeDir)) continue;
      const holdsId = fs.readdirSync(storeDir)
        .filter((file) => /\.(log|ldb)$/.test(file))
        .some((file) => fs.readFileSync(path.join(storeDir, file)).includes(instanceId));
      if (holdsId) return info.name;
    }
  } catch (error) {
    console.error(`Could not read Dia's profile names: ${error.message}`);
  }
  return fallback;
}

function newestProfile() {
  return [...profiles.values()].sort((a, b) => b.connectedAt - a.connectedAt)[0];
}

function profileNames() {
  return [...profiles.values()].map((profile) => profile.name).join(", ");
}

const PROFILE_ARG = {
  type: "string",
  description:
    'Dia profile to act in, by name (e.g. "SlipFit AI"). Omit it to use the profile that owns tab_id, or else the profile whose window was focused last.',
};

function withProfileArg(schema = { type: "object", properties: {} }) {
  return { ...schema, properties: { ...schema.properties, profile: PROFILE_ARG } };
}

// Open SSE response streams, so tools/list_changed can reach SSE clients too.
const sseClients = new Set();
// Notifications are only legal after the client has initialized, and only
// useful then: a client initializing later lists tools itself.
let clientInitialized = false;
// What the last tools/list would have returned, so a reconnecting extension
// re-registering the same tools doesn't emit a pointless notification.
let lastToolSignature = "";

function toolSignature(tools) {
  return tools.map((t) => t.name).join(",");
}

// The extension connects independently of the MCP client, so the tool list can
// change after startup. Without this the client keeps whatever the first
// tools/list returned - typically the fallback schemas - for the whole session.
function notifyToolsListChanged() {
  const signature = availableTools.length > 0 ? toolSignature(availableTools) : "";
  if (!clientInitialized || signature === lastToolSignature) {
    return;
  }
  lastToolSignature = signature;

  const notification = JSON.stringify({
    jsonrpc: "2.0",
    method: "notifications/tools/list_changed",
  });

  if (!sseOnly) {
    process.stdout.write(notification + "\n");
  }
  for (const res of sseClients) {
    res.write(`data: ${notification}\n\n`);
  }
  console.error(
    `📢 Sent tools/list_changed (${availableTools.length} tools, ${sseClients.size} SSE client(s))`
  );
}

// Tool call tracking
const pendingCalls = new Map();
// Monotonic counter so concurrent tool calls can never share a call id.
let callIdCounter = 0;

// Simple MCP protocol implementation over stdio
async function handleMCPRequest(request) {
  const { method, params, id } = request;

  // Handle notifications (no id means it's a notification)
  if (!id && method && method.startsWith("notifications/")) {
    console.error(`Received notification: ${method}`);
    return null; // No response needed for notifications
  }

  // Handle requests that don't need implementation
  if (id === undefined || id === null) {
    return null; // No response for notifications
  }

  try {
    let result;

    switch (method) {
      case "initialize":
        // RESPOND IMMEDIATELY - don't wait for extension
        console.error(
          `MCP client initializing: ${params?.clientInfo?.name || "unknown"}`
        );
        clientInitialized = true;
        // The extension may register after this point, so declare that the tool
        // list can change; without it a client has no reason to ever re-list.
        result = {
          protocolVersion: "2024-11-05",
          capabilities: {
            tools: { listChanged: true },
          },
          serverInfo: {
            name: "dia-reactor",
            version: SERVER_VERSION,
          },
          instructions:
            "Reads and drives the Dia browser, one connection per Dia profile. When the user asks about their Dia tabs or sidebar, start with sidebar_list (everything in the sidebar, including dormant items tab_list can't see), then sidebar_read for each item's full content. Pass the profile the user names. Load both tools together; their descriptions cover collapsed groups, protected PDFs and cut-off content.",
        };
        break;

      case "tools/list":
        // Debug logging
        console.error(
          `Tools/list called. Profiles connected: ${profiles.size}, Available tools: ${availableTools.length}`
        );

        // Return tools from extension if available, otherwise fallback tools
        if (profiles.size > 0 && availableTools.length > 0) {
          console.error(
            `Returning ${availableTools.length} tools from extension`
          );
          result = {
            tools: [...availableTools, ...SIDEBAR_TOOLS].map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: withProfileArg(tool.inputSchema),
            })),
          };
        } else {
          // Return basic fallback tools
          console.error("Extension not connected, returning fallback tools");
          result = {
            tools: [...getFallbackTools(), ...SIDEBAR_TOOLS],
          };
        }
        // Record what the client now believes, so notifyToolsListChanged only
        // fires when the answer would actually differ.
        lastToolSignature =
          availableTools.length > 0 ? toolSignature(availableTools) : "";
        break;

      case "tools/call":
        if (profiles.size === 0) {
          // Extension not connected - return helpful error
          result = {
            content: [
              {
                type: "text",
                text: "❌ Browser Extension not connected. Please install and activate the dia-reactor extension in Dia, then try again.\n\nSetup instructions:\n1. Go to dia://extensions/\n2. Enable Developer mode\n3. Click 'Load unpacked' and select the extension's dist/chrome folder",
              },
            ],
            isError: true,
          };
        } else {
          // Extension connected - try the tool call
          try {
            const formattedResult = await runTool(params.name, params.arguments || {});

            result = {
              content: [
                {
                  type: "text",
                  text: formattedResult,
                },
              ],
              isError: false,
            };
          } catch (error) {
            result = {
              content: [
                {
                  type: "text",
                  text: `❌ Tool execution failed: ${error.message}`,
                },
              ],
              isError: true,
            };
          }
        }
        break;

      case "resources/list":
        // Return empty resources list
        result = { resources: [] };
        break;



      default:
        throw new Error(`Unknown method: ${method}`);
    }

    return { jsonrpc: "2.0", id, result };
  } catch (error) {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32603,
        message: error.message,
      },
    };
  }
}

// Tool result formatting
function formatToolResult(toolName, result) {
  const metadata = {
    tool: toolName,
    execution_time: result.execution_time || 0,
    timestamp: new Date().toISOString(),
  };

  switch (toolName) {
    case "page_analyze":
      return formatPageAnalyzeResult(result, metadata);

    case "page_extract_content":
      return formatContentExtractionResult(result, metadata);

    case "page_text":
      return formatPageTextResult(result, metadata);

    case "element_click":
      return formatElementClickResult(result, metadata);

    case "element_fill":
      return formatElementFillResult(result, metadata);

    case "page_navigate":
      return `${result.warning ? `⚠️ ${result.warning}` : `✅ Successfully navigated to: ${
        result.url || "unknown URL"
      }`}\n\n${JSON.stringify(metadata, null, 2)}`;

    case "page_wait_for":
      return (
        `✅ Condition met: ${result.condition_type || "unknown"}\n` +
        `Wait time: ${result.wait_time || 0}ms\n\n${JSON.stringify(
          metadata,
          null,
          2
        )}`
      );

    case "get_history":
      return formatHistoryResult(result, metadata);

    case "get_selected_text":
      return formatSelectedTextResult(result, metadata);

    case "page_scroll":
      return formatScrollResult(result, metadata);

    case "get_page_links":
      return formatLinksResult(result, metadata);

    case "tab_create":
      return formatTabCreateResult(result, metadata);

    case "tab_close":
      return formatTabCloseResult(result, metadata);

    case "tab_list":
      return formatTabListResult(result, metadata);

    case "tab_switch":
      return formatTabSwitchResult(result, metadata);

    case "element_get_state":
      return formatElementStateResult(result, metadata);

    case "page_style":
      return formatPageStyleResult(result, metadata);

    default:
      // Tools without a dedicated formatter (get_bookmarks, add_bookmark)
      return JSON.stringify(result, null, 2);
  }
}

function formatPageTextResult(result, metadata) {
  // Truncation goes first so a reader can't miss that the context is partial.
  const truncated = result.truncation?.length
    ? `⚠️ Truncated — partial content:\n${result.truncation
        .map((t) => `- ${t}`)
        .join("\n")}\n\n`
    : "";
  return (
    `${truncated}📖 ${result.title || "(untitled)"}\n🌐 ${result.url}\n` +
    `${result.char_count} chars · ${result.scroll_rounds} scroll rounds · ${result.expanded ?? 0} expanded${result.foregrounded ? " · read in foreground" : ""}\n\n` +
    `${result.text}\n\n${JSON.stringify(metadata, null, 2)}`
  );
}

function formatPageAnalyzeResult(result, metadata) {
  if (result.elements && result.elements.length > 0) {
    const platformInfo = result.summary?.rich_editor_platform
      ? `\n🎯 Rich-editor platform: ${result.summary.rich_editor_platform}`
      : "";

    const summary =
      `Found ${result.elements.length} relevant elements using ${result.method}:${platformInfo}\n\n` +
      result.elements
        .map((el) => {
          // The discover phase emits type/ready/state at the top level; the
          // detailed phase emits a fingerprint and nests state under meta.
          const ready = el.ready ?? el.meta?.state?.interaction_ready;
          const disabled = el.state === "disabled" || el.meta?.state?.disabled;
          const type = el.type || el.fp || "element";
          const readyStatus = ready ? "✅ Ready" : "⚠️ Not ready";
          const stateInfo = disabled ? " (disabled)" : "";
          return `• ${el.name} (${type}) - Confidence: ${el.conf}% ${readyStatus}${stateInfo}\n  Element ID: ${el.id}`;
        })
        .join("\n\n");
    return `${summary}\n\n${JSON.stringify(metadata, null, 2)}`;
  } else {
    const intentHint = result.intent_hint || "unknown";
    const platformInfo = result.summary?.rich_editor_platform
      ? `\nPlatform: ${result.summary.rich_editor_platform}`
      : "";
    return `No relevant elements found for intent: "${intentHint}"${platformInfo}\n\n${JSON.stringify(
      metadata,
      null,
      2
    )}`;
  }
}

function formatContentExtractionResult(result, metadata) {
  // summarize:true (the default) reports extraction_method; summarize:false reports method.
  const method = result.method || result.extraction_method;
  const contentSummary = `Extracted ${result.content_type} content using ${method}:\n\n`;
  if (result.content) {
    // Check if this is full content extraction (summarize=false) or summary
    // If it's a content object with properties, show full content
    // If it's a string or small content, it's probably summarized
    let preview;
    if (typeof result.content === "string") {
      // String content - likely summarized, keep truncation
      preview = result.content.substring(0, 500) + (result.content.length > 500 ? "..." : "");
    } else if (result.content && typeof result.content === "object") {
      // Object content - check if it's full content extraction
      if (result.content.content && result.content.content.length > 1000) {
        // This looks like full content extraction - don't truncate
        preview = JSON.stringify(result.content, null, 2);
      } else {
        // Smaller content, apply truncation
        preview = JSON.stringify(result.content, null, 2).substring(0, 500);
      }
    } else {
      // Fallback
      preview = JSON.stringify(result.content, null, 2).substring(0, 500);
    }
    
    return `${contentSummary}${preview}\n\n${JSON.stringify(
      metadata,
      null,
      2
    )}`;
  } else if (result.summary) {
    const summaryText = formatContentSummary(
      result.summary,
      result.content_type
    );
    return `${contentSummary}${summaryText}\n\n${JSON.stringify(
      metadata,
      null,
      2
    )}`;
  } else {
    return `${contentSummary}No content found\n\n${JSON.stringify(
      metadata,
      null,
      2
    )}`;
  }
}

function formatContentSummary(summary, contentType) {
  switch (contentType) {
    case "article":
      return (
        `📰 Article: "${summary.title}"\n` +
        `📝 Word count: ${summary.word_count}\n` +
        `⏱️ Reading time: ${summary.reading_time} minutes\n` +
        `🖼️ Has media: ${summary.has_images || summary.has_videos}\n` +
        `Preview: ${summary.preview}`
      );

    case "search_results":
      return (
        `🔍 Search Results Summary:\n` +
        `📊 Total results: ${summary.total_results}\n` +
        `🏆 Quality score: ${summary.quality_score}/100\n` +
        `📈 Average relevance: ${Math.round(summary.avg_score * 100)}%\n` +
        `🌐 Top domains: ${summary.top_domains
          ?.map((d) => d.domain)
          .join(", ")}\n` +
        `📝 Result types: ${summary.result_types?.join(", ")}`
      );

    case "posts":
      return (
        `📱 Social Posts Summary:\n` +
        `📊 Post count: ${summary.post_count}\n` +
        `📝 Average length: ${summary.avg_length} characters\n` +
        `❤️ Total engagement: ${summary.engagement_total}\n` +
        `🖼️ Posts with media: ${summary.has_media_count}\n` +
        `👥 Unique authors: ${summary.authors}\n` +
        `📋 Post types: ${summary.post_types?.join(", ")}`
      );

    default:
      return JSON.stringify(summary, null, 2);
  }
}

function formatElementClickResult(result, metadata) {
  return (
    `✅ Successfully clicked element: ${
      result.element_name || result.element_id
    }\n` +
    `Click type: ${result.click_type || "left"}\n\n${JSON.stringify(
      metadata,
      null,
      2
    )}`
  );
}

function formatElementFillResult(result, metadata) {
  const methodEmojis = {
    twitter_editor_input: "🐦 X editor input",
    linkedin_editor_input: "💼 LinkedIn editor input",
    facebook_editor_input: "📘 Facebook editor input",
    generic_editor_input: "🎯 Generic editor input",
    standard_fill: "🔧 Standard Fill",
    rich_editor_match: "🎯 Rich-editor match",
  };

  const methodDisplay = methodEmojis[result.method] || result.method;
  const successIcon = result.success ? "✅" : "❌";

  let fillResult = `${successIcon} Element fill ${
    result.success ? "completed" : "failed"
  } using ${methodDisplay}\n`;
  fillResult += `📝 Target: ${result.element_name || result.element_id}\n`;
  fillResult += `💬 Input: "${result.value}"\n`;

  if (result.actual_value) {
    fillResult += `📄 Result: "${result.actual_value}"\n`;
  }

  // Add rich-editor-specific information
  if (
    result.method?.includes("editor_input") &&
    result.execCommand_result !== undefined
  ) {
    fillResult += `🔧 execCommand success: ${result.execCommand_result}\n`;
  }

  if (!result.success && result.method?.includes("editor_input")) {
    fillResult += `\n⚠️ Rich-editor text entry failed - the site's editor may have changed. Try refreshing the page.\n`;
  }

  return `${fillResult}\n${JSON.stringify(metadata, null, 2)}`;
}

function formatHistoryResult(result, metadata) {
  if (!result.history_items || result.history_items.length === 0) {
    return `🕒 No history items found matching the criteria\n\n${JSON.stringify(metadata, null, 2)}`;
  }

  const summary = `🕒 Found ${result.history_items.length} history items (${result.metadata.total_found} total matches):\n\n`;
  
  const items = result.history_items.map((item, index) => {
    const visitInfo = `Visits: ${item.visit_count}`;
    const timeInfo = new Date(item.last_visit_time).toLocaleDateString();
    const domainInfo = `[${item.domain}]`;
    
    return `${index + 1}. **${item.title}**\n   ${domainInfo} ${visitInfo} | Last: ${timeInfo}\n   URL: ${item.url}`;
  }).join('\n\n');

  const searchSummary = result.metadata.search_params.keywords ?
    `\n🔍 Search: "${result.metadata.search_params.keywords}"` : '';
  const dateSummary = result.metadata.search_params.date_range ?
    `\n📅 Date range: ${result.metadata.search_params.date_range}` : '';
  const domainSummary = result.metadata.search_params.domains ?
    `\n🌐 Domains: ${result.metadata.search_params.domains.join(', ')}` : '';
  const visitSummary = result.metadata.search_params.min_visit_count > 1 ?
    `\n📊 Min visits: ${result.metadata.search_params.min_visit_count}` : '';

  return `${summary}${items}${searchSummary}${dateSummary}${domainSummary}${visitSummary}\n\n${JSON.stringify(metadata, null, 2)}`;
}

function formatSelectedTextResult(result, metadata) {
  if (!result.has_selection) {
    return `📝 No text selected\n\n${result.message || "No text is currently selected on the page"}\n\n${JSON.stringify(metadata, null, 2)}`;
  }

  const textPreview = result.selected_text.length > 200
    ? result.selected_text.substring(0, 200) + "..."
    : result.selected_text;

  let summary = `📝 Selected Text (${result.character_count} characters):\n\n"${textPreview}"`;
  
  if (result.truncated) {
    summary += `\n\n⚠️ Text was truncated to fit length limit`;
  }

  if (result.selection_metadata) {
    const meta = result.selection_metadata;
    summary += `\n\n📊 Selection Details:`;
    summary += `\n• Word count: ${meta.word_count}`;
    summary += `\n• Line count: ${meta.line_count}`;
    summary += `\n• Position: ${Math.round(meta.position.x)}, ${Math.round(meta.position.y)}`;
    
    if (meta.parent_element.tag_name) {
      summary += `\n• Parent element: <${meta.parent_element.tag_name}>`;
      if (meta.parent_element.class_name) {
        summary += ` class="${meta.parent_element.class_name}"`;
      }
    }
    
    if (meta.page_info) {
      summary += `\n• Page: ${meta.page_info.title}`;
      summary += `\n• Domain: ${meta.page_info.domain}`;
    }
  }

  return `${summary}\n\n${JSON.stringify(metadata, null, 2)}`;
}

function formatScrollResult(result, metadata) {
  if (!result.success) {
    return `📜 Scroll failed: ${result.error || "Unknown error"}\n\n${JSON.stringify(metadata, null, 2)}`;
  }

  let summary = `📜 Page scrolled successfully`;
  
  if (result.direction) {
    summary += ` ${result.direction}`;
  }
  
  if (result.amount && result.amount !== "custom") {
    summary += ` (${result.amount})`;
  } else if (result.requested_pixels) {
    summary += ` (${result.requested_pixels}px)`;
  }

  // Field names must match what scrollPage returns (new_position, wait_after).
  if (result.new_position) {
    summary += `\n📍 New position: x=${result.new_position.x}, y=${result.new_position.y}`;
  }

  if (result.wait_after) {
    summary += `\n⏱️ Waited ${result.wait_after}ms after scroll`;
  }

  return `${summary}\n\n${JSON.stringify(metadata, null, 2)}`;
}

function formatLinksResult(result, metadata) {
  if (!result.links || result.links.length === 0) {
    return `🔗 No links found on the page\n\n${JSON.stringify(metadata, null, 2)}`;
  }

  const summary = `🔗 Found ${result.returned} links (${result.total_found} total on page):\n`;
  const currentDomain = result.current_domain ? `\n🌐 Current domain: ${result.current_domain}` : '';
  
  const linksList = result.links.map((link, index) => {
    const typeIcon = link.type === 'internal' ? '🏠' : '🌐';
    const linkText = link.text.length > 50 ? link.text.substring(0, 50) + '...' : link.text;
    const displayText = linkText || '[No text]';
    const title = link.title ? `\n   Title: ${link.title}` : '';
    const domain = link.domain ? ` [${link.domain}]` : '';
    
    return `${index + 1}. ${typeIcon} **${displayText}**${domain}${title}\n   URL: ${link.url}`;
  }).join('\n\n');

  const filterInfo = [];
  if (result.links.some(l => l.type === 'internal') && result.links.some(l => l.type === 'external')) {
    const internal = result.links.filter(l => l.type === 'internal').length;
    const external = result.links.filter(l => l.type === 'external').length;
    filterInfo.push(`📊 Internal: ${internal}, External: ${external}`);
  }
  
  const filterSummary = filterInfo.length > 0 ? `\n${filterInfo.join('\n')}` : '';
  
  return `${summary}${currentDomain}${filterSummary}\n\n${linksList}\n\n${JSON.stringify(metadata, null, 2)}`;
}

function formatTabCreateResult(result, metadata) {
  // Handle batch operations
  if (result.batch_operation) {
    const { summary, created_tabs, warnings, errors } = result;
    
    let output = `🚀 Batch tab creation completed
📊 Summary: ${summary.successful}/${summary.total_requested} tabs created successfully
⏱️ Execution time: ${summary.execution_time_ms}ms
📦 Chunks processed: ${summary.chunks_processed}

`;

    // Add warnings if any
    if (warnings && warnings.length > 0) {
      output += `⚠️ Warnings:\n${warnings.map(w => `   • ${w}`).join('\n')}\n\n`;
    }

    // Add created tabs info
    if (created_tabs && created_tabs.length > 0) {
      output += `✅ Created tabs:\n`;
      created_tabs.forEach((tab, index) => {
        output += `   ${index + 1}. ${tab.title || 'New Tab'} (ID: ${tab.tab_id})\n`;
        output += `      🌐 ${tab.actual_url || tab.url}\n`;
        if (tab.active) output += `      🎯 Active tab\n`;
      });
      output += '\n';
    }

    // Add errors if any
    if (errors && errors.length > 0) {
      output += `❌ Errors:\n`;
      errors.forEach((error, index) => {
        output += `   ${index + 1}. ${error.url}: ${error.error}\n`;
      });
      output += '\n';
    }

    return output + `\n${JSON.stringify(metadata, null, 2)}`;
  }

  // Handle single tab operations (existing logic)
  if (result.success) {
    return `✅ New tab created successfully
🆔 Tab ID: ${result.tab_id}
🌐 URL: ${result.url || 'about:blank'}
🎯 Active: ${result.active ? 'Yes' : 'No'}
📝 Title: ${result.title || 'New Tab'}
${result.warning ? `⚠️ Warning: ${result.warning}` : ''}

${JSON.stringify(metadata, null, 2)}`;
  } else {
    return `❌ Failed to create tab: ${result.error || 'Unknown error'}

${JSON.stringify(metadata, null, 2)}`;
  }
}

function formatTabCloseResult(result, metadata) {
  if (result.success) {
    const tabText = result.count === 1 ? 'tab' : 'tabs';
    return `✅ Successfully closed ${result.count} ${tabText}
🆔 Closed tab IDs: ${result.closed_tabs.join(', ')}

${JSON.stringify(metadata, null, 2)}`;
  } else {
    return `❌ Failed to close tabs: ${result.error || 'Unknown error'}

${JSON.stringify(metadata, null, 2)}`;
  }
}

function formatTabListResult(result, metadata) {
  if (!result.success || !result.tabs || result.tabs.length === 0) {
    return `📋 No tabs found

${JSON.stringify(metadata, null, 2)}`;
  }

  const summary = `📋 Found ${result.count} open tabs:
🎯 Active tab: ${result.summary?.active_tab ?? 'None'}

`;
  
  const tabsList = result.tabs.map((tab, index) => {
    const activeIcon = tab.active ? '🟢' : '⚪';
    const statusInfo = tab.status ? ` [${tab.status}]` : '';
    const pinnedInfo = tab.pinned ? ' 📌' : '';
    
    return `${index + 1}. ${activeIcon} **${tab.title}**${pinnedInfo}${statusInfo}
   🆔 ID: ${tab.id} | 🌐 ${tab.url}`;
  }).join('\n\n');

  return `${summary}${tabsList}

${JSON.stringify(metadata, null, 2)}`;
}

function formatTabSwitchResult(result, metadata) {
  if (result.success) {
    return `✅ Successfully switched to tab
🆔 Tab ID: ${result.tab_id}
📝 Title: ${result.title}
🌐 URL: ${result.url}
🏠 Window ID: ${result.window_id}

${JSON.stringify(metadata, null, 2)}`;
  } else {
    return `❌ Failed to switch tabs: ${result.error || 'Unknown error'}

${JSON.stringify(metadata, null, 2)}`;
  }
}

function formatElementStateResult(result, metadata) {
  const element = result.element_name || result.element_id || 'Unknown element';
  const state = result.state || {};
  
  let summary = `🔍 Element State: ${element}

📊 **Interaction Readiness**: ${state.interaction_ready ? '✅ Ready' : '❌ Not Ready'}

**Detailed State:**
• Disabled: ${state.disabled ? '❌ Yes' : '✅ No'}
• Visible: ${state.visible ? '✅ Yes' : '❌ No'}
• Clickable: ${state.clickable ? '✅ Yes' : '❌ No'}
• Focusable: ${state.focusable ? '✅ Yes' : '❌ No'}
• Has Text: ${state.hasText ? '✅ Yes' : '❌ No'}
• Is Empty: ${state.isEmpty ? '❌ Yes' : '✅ No'}`;

  if (result.current_value) {
    summary += `
📝 **Current Value**: "${result.current_value}"`;
  }

  return `${summary}

${JSON.stringify(metadata, null, 2)}`;
}

function formatPageStyleResult(result, metadata) {
  const statusText = result.success ? 'successfully applied' : 'failed to apply';
  
  let summary = `🎨 Page styling ${statusText}\n\n`;
  
  summary += `📄 **Operation Details:**\n`;
  summary += `• **Mode:** ${result.mode || 'Unknown'}\n`;
  
  if (result.theme) {
    summary += `• **Theme:** ${result.theme}\n`;
  }
  
  if (result.applied_css !== undefined) {
    summary += `• **CSS Applied:** ${result.applied_css} characters\n`;
  }
  
  if (result.description) {
    summary += `• **Result:** ${result.description}\n`;
  }
  
  if (result.remember_enabled) {
    summary += `• **Saved:** Style preferences saved for this domain\n`;
  }
  
  if (result.effect_duration) {
    summary += `• **Effect Duration:** ${result.effect_duration} seconds\n`;
  }
  
  if (result.mood) {
    summary += `• **Mood Applied:** "${result.mood}"\n`;
  }
  
  if (result.intensity) {
    summary += `• **Intensity:** ${result.intensity}\n`;
  }
  
  if (!result.success && result.error) {
    summary += `\n❌ **Error:** ${result.error}\n`;
  }
  
  if (result.warning) {
    summary += `\n⚠️ **Warning:** ${result.warning}\n`;
  }
  
  summary += `\n💡 **Tip:** Use mode="reset" to restore original page styling`;
  
  return `${summary}\n\n${JSON.stringify(metadata, null, 2)}`;
}

// Tool list served while the extension is not connected
function getFallbackTools() {
  return [
    {
      name: "page_analyze",
      description:
        "🔍 BACKGROUND TAB READY: Analyze any tab without switching! Two-phase intelligent page analysis with token efficiency optimization. Use tab_id parameter to analyze background tabs while staying on current page. (Extension required)",
      inputSchema: {
        type: "object",
        properties: {
          intent_hint: {
            type: "string",
            description:
              "What user wants to do: post_tweet, search, login, etc.",
          },
          phase: {
            type: "string",
            enum: ["discover", "detailed"],
            default: "discover",
            description:
              "Analysis phase: 'discover' for quick scan, 'detailed' for full analysis",
          },
        },
        required: ["intent_hint"],
      },
    },
    {
      name: "page_extract_content",
      description:
        "📄 BACKGROUND TAB READY: Extract content from any tab without switching! Perfect for analyzing multiple research tabs, articles, or pages simultaneously. Use tab_id to target specific background tabs. (Extension required)",
      inputSchema: {
        type: "object",
        properties: {
          content_type: {
            type: "string",
            enum: ["article", "search_results", "posts"],
            description: "Type of content to extract",
          },
          summarize: {
            type: "boolean",
            default: true,
            description:
              "Return summary instead of full content (saves tokens)",
          },
        },
        required: ["content_type"],
      },
    },
    {
      name: "page_text",
      description:
        "📖 Read the full visible text of any tab (innerText, no script/JSON noise). Auto-scrolls first to load lazy content, then restores the scroll position. Discarded (unloaded) tabs are reloaded in the background first. Any cut-off is reported under 'Truncated', never silent. (Extension required)",
      inputSchema: {
        type: "object",
        properties: {
          tab_id: { type: "number", description: "Tab to read; from tab_list. Omit for the active tab." },
          auto_scroll: { type: "boolean", default: true, description: "Scroll to the bottom until the page stops growing" },
          max_scrolls: { type: "number", default: 15, description: "Cap on auto-scroll rounds" },
          max_chars: { type: "number", default: 200000, description: "Cap on returned characters" },
          foreground: { type: "boolean", default: true, description: "Bring the tab to the front while auto-scrolling, then restore the previously active tab" },
          expand: { type: "boolean", default: true, description: "Click 'show more'-style buttons and open <details> before reading" },
        },
      },
    },
    {
      name: "element_click",
      description:
        "🖱️ BACKGROUND TAB READY: Click elements in any tab without switching! Perform actions on background tabs while staying on current page. Use tab_id to target specific tabs. (Extension required)",
      inputSchema: {
        type: "object",
        properties: {
          element_id: {
            type: "string",
            description: "Element ID from page_analyze",
          },
          click_type: {
            type: "string",
            enum: ["left", "right", "double"],
            default: "left",
          },
        },
        required: ["element_id"],
      },
    },
    {
      name: "element_fill",
      description:
        "✏️ BACKGROUND TAB READY: Fill forms in any tab without switching! Enhanced focus and event simulation for modern web apps, with text entry that works in the rich post editors on X, LinkedIn and Facebook. Use tab_id to fill forms in background tabs. (Extension required)",
      inputSchema: {
        type: "object",
        properties: {
          element_id: {
            type: "string",
            description: "Element ID from page_analyze",
          },
          value: {
            type: "string",
            description: "Text to input",
          },
          clear_first: {
            type: "boolean",
            default: true,
            description: "Clear existing content before filling",
          },
        },
        required: ["element_id", "value"],
      },
    },
    {
      name: "page_navigate",
      description:
        "🧭 Navigate to URLs with wait conditions (Extension required)",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", description: "URL to navigate to" },
          wait_for: {
            type: "string",
            description: "CSS selector to wait for after navigation",
          },
        },
        required: ["url"],
      },
    },
    {
      name: "page_wait_for",
      description: "⏳ Wait for elements or conditions (Extension required)",
      inputSchema: {
        type: "object",
        properties: {
          condition_type: {
            type: "string",
            enum: ["element_visible", "text_present"],
            description: "Type of condition to wait for",
          },
          selector: {
            type: "string",
            description: "CSS selector (for element_visible condition)",
          },
          text: {
            type: "string",
            description: "Text to wait for (for text_present condition)",
          },
        },
        required: ["condition_type"],
      },
    },
    // Tab Management Tools
    {
      name: "tab_create",
      description: "Creates tabs. CRITICAL: For multiple identical tabs, ALWAYS use 'count' parameter! Examples: {url: 'https://x.com', count: 5} creates 5 Twitter tabs. {url: 'https://github.com', count: 10} creates 10 GitHub tabs. Single tab: {url: 'https://example.com'}. Multiple different URLs: {urls: ['url1', 'url2']}.",
      inputSchema: {
        type: "object",
        examples: [
          { url: "https://x.com", count: 5 },  // CORRECT: Creates 5 identical Twitter tabs in one batch
          { url: "https://github.com", count: 10 },  // CORRECT: Creates 10 GitHub tabs 
          { urls: ["https://x.com/post1", "https://x.com/post2", "https://google.com"] },  // CORRECT: Different URLs in batch
          { url: "https://example.com" }  // Single tab only
        ],
        properties: {
          url: {
            type: "string",
            description: "Single URL to open. Can be used with 'count' to create multiple identical tabs"
          },
          urls: {
            type: "array",
            items: { type: "string" },
            description: "PREFERRED FOR MULTIPLE URLS: Array of URLs to open ALL AT ONCE in a single batch operation. Pass ALL URLs here instead of making multiple calls! Example: ['https://x.com/post1', 'https://x.com/post2', 'https://google.com']",
            maxItems: 100
          },
          count: {
            type: "number",
            default: 1,
            minimum: 1,
            maximum: 50,
            description: "REQUIRED FOR MULTIPLE IDENTICAL TABS: Set this to N to create N copies of the same URL. For '5 Twitter tabs' use count=5 with url='https://x.com'. DO NOT make 5 separate calls!"
          },
          active: {
            type: "boolean",
            default: true,
            description: "Whether to activate the last created tab (single tab only)"
          },
          wait_for: {
            type: "string",
            description: "CSS selector to wait for after tab creation (single tab only)"
          },
          timeout: {
            type: "number",
            default: 10000,
            description: "Maximum wait time per tab in milliseconds"
          },
          batch_settings: {
            type: "object",
            description: "Performance control settings for batch operations",
            properties: {
              chunk_size: {
                type: "number",
                default: 5,
                minimum: 1,
                maximum: 10,
                description: "Number of tabs to create per batch"
              },
              delay_between_chunks: {
                type: "number",
                default: 1000,
                minimum: 100,
                maximum: 5000,
                description: "Delay between batches in milliseconds"
              },
              delay_between_tabs: {
                type: "number",
                default: 200,
                minimum: 50,
                maximum: 1000,
                description: "Delay between individual tabs in milliseconds"
              }
            }
          }
        }
      }
    },
    {
      name: "tab_close",
      description: "❌ Close specific tab(s) by ID or close current tab (Extension required)",
      inputSchema: {
        type: "object",
        properties: {
          tab_id: {
            type: "number",
            description: "Specific tab ID to close (optional, closes current tab if not provided)"
          },
          tab_ids: {
            type: "array",
            items: { type: "number" },
            description: "Array of tab IDs to close multiple tabs"
          }
        }
      }
    },
    {
      name: "tab_list",
      description: "📋 TAB DISCOVERY: Get list of all open tabs with IDs for background tab targeting! Shows content script readiness status and tab details. Essential for multi-tab workflows - use tab IDs with other tools to work on background tabs. (Extension required)",
      inputSchema: {
        type: "object",
        properties: {
          current_window_only: {
            type: "boolean",
            default: true,
            description: "Only return tabs from the current window"
          },
          include_details: {
            type: "boolean",
            default: true,
            description: "Include additional tab details (title, favicon, etc.)"
          }
        }
      }
    },
    {
      name: "tab_switch",
      description: "🔄 Switch to a specific tab by ID (Extension required)",
      inputSchema: {
        type: "object",
        properties: {
          tab_id: {
            type: "number",
            description: "Tab ID to switch to"
          }
        },
        required: ["tab_id"]
      }
    },
    // Element State Tools
    {
      name: "element_get_state",
      description: "🔍 Get detailed state information for a specific element (disabled, clickable, etc.) (Extension required)",
      inputSchema: {
        type: "object",
        properties: {
          element_id: {
            type: "string",
            description: "Element ID from page_analyze"
          }
        },
        required: ["element_id"]
      }
    },
    // Workspace and Reference Management Tools
    {
      name: "get_bookmarks",
      description: "Get all bookmarks or search for specific bookmarks (Extension required)",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Search query for bookmarks (optional)"
          }
        }
      }
    },
    {
      name: "add_bookmark",
      description: "Add a new bookmark (Extension required)",
      inputSchema: {
        type: "object",
        properties: {
          title: {
            type: "string",
            description: "Title of the bookmark"
          },
          url: {
            type: "string",
            description: "URL of the bookmark"
          },
          parentId: {
            type: "string",
            description: "ID of the parent folder (optional)"
          }
        },
        required: ["title", "url"]
      }
    },
    {
      name: "get_history",
      description: "🕒 Search browser history with comprehensive filters for finding previous work (Extension required)",
      inputSchema: {
        type: "object",
        properties: {
          keywords: {
            type: "string",
            description: "Search keywords to match in page titles and URLs"
          },
          start_date: {
            type: "string",
            format: "date-time",
            description: "Start date for history search (ISO 8601 format)"
          },
          end_date: {
            type: "string",
            format: "date-time",
            description: "End date for history search (ISO 8601 format)"
          },
          domains: {
            type: "array",
            items: { type: "string" },
            description: "Filter by specific domains"
          },
          min_visit_count: {
            type: "number",
            default: 1,
            description: "Minimum visit count threshold"
          },
          max_results: {
            type: "number",
            default: 50,
            maximum: 500,
            description: "Maximum number of results to return"
          },
          sort_by: {
            type: "string",
            enum: ["visit_time", "visit_count", "title"],
            default: "visit_time",
            description: "Sort results by visit time, visit count, or title"
          },
          sort_order: {
            type: "string",
            enum: ["desc", "asc"],
            default: "desc",
            description: "Sort order"
          }
        }
      }
    },
    {
      name: "get_selected_text",
      description: "📝 BACKGROUND TAB READY: Get selected text from any tab without switching! Perfect for collecting quotes, citations, or highlighted content from multiple research tabs simultaneously. (Extension required)",
      inputSchema: {
        type: "object",
        properties: {
          include_metadata: {
            type: "boolean",
            default: true,
            description: "Include metadata about the selection (element info, position, etc.)"
          },
          max_length: {
            type: "number",
            default: 10000,
            description: "Maximum length of text to return"
          }
        }
      }
    },
    {
      name: "page_scroll",
      description: "📜 BACKGROUND TAB READY: Scroll any tab without switching! Critical for long pages. Navigate through content in background tabs while staying on current page. Use tab_id to target specific tabs. (Extension required)",
      inputSchema: {
        type: "object",
        properties: {
          direction: {
            type: "string",
            enum: ["up", "down", "left", "right", "top", "bottom"],
            default: "down",
            description: "Direction to scroll"
          },
          amount: {
            type: "string",
            enum: ["small", "medium", "large", "page", "custom"],
            default: "medium",
            description: "Amount to scroll"
          },
          pixels: {
            type: "number",
            description: "Custom pixel amount (when amount is 'custom')"
          },
          smooth: {
            type: "boolean",
            default: true,
            description: "Use smooth scrolling animation"
          },
          element_id: {
            type: "string",
            description: "Scroll to specific element (overrides direction/amount)"
          },
          wait_after: {
            type: "number",
            default: 500,
            description: "Milliseconds to wait after scrolling"
          }
        }
      }
    },
    {
      name: "get_page_links",
      description: "🔗 Get all hyperlinks on the current page with smart filtering (Extension required)",
      inputSchema: {
        type: "object",
        properties: {
          include_internal: {
            type: "boolean",
            default: true,
            description: "Include internal links (same domain)"
          },
          include_external: {
            type: "boolean",
            default: true,
            description: "Include external links (different domains)"
          },
          domain_filter: {
            type: "string",
            description: "Filter links to include only specific domain(s)"
          },
          max_results: {
            type: "number",
            default: 100,
            maximum: 500,
            description: "Maximum number of links to return"
          }
        }
      }
    },
    {
      name: "page_style",
      description: "🎨 Transform page appearance with themes, colors, fonts, and fun effects! Apply preset themes like 'dark_hacker', 'retro_80s', or create custom styles. Perfect for making boring pages fun or improving readability.",
      inputSchema: {
        type: "object",
        examples: [
          { mode: "preset", theme: "dark_hacker" },
          { mode: "custom", background: "#000", text_color: "#00ff00", font: "monospace" },
          { mode: "ai_mood", mood: "cozy coffee shop vibes", intensity: "strong" },
          { mode: "effect", effect: "matrix_rain", duration: 30 }
        ],
        properties: {
          mode: {
            type: "string", 
            enum: ["preset", "custom", "ai_mood", "effect", "reset"],
            description: "Styling mode to use"
          },
          theme: {
            type: "string",
            enum: ["dark_hacker", "retro_80s", "rainbow_party", "minimalist_zen", "high_contrast", "cyberpunk", "pastel_dream", "newspaper"],
            description: "Preset theme name (when mode=preset)"
          },
          background: { 
            type: "string", 
            description: "Background color/gradient" 
          },
          text_color: { 
            type: "string", 
            description: "Text color" 
          },
          font: { 
            type: "string", 
            description: "Font family" 
          },
          font_size: { 
            type: "string", 
            description: "Font size (e.g., '1.2em', '16px')" 
          },
          mood: { 
            type: "string", 
            description: "Describe desired mood/feeling (when mode=ai_mood)" 
          },
          intensity: { 
            type: "string", 
            enum: ["subtle", "medium", "strong"], 
            default: "medium" 
          },
          effect: { 
            type: "string", 
            enum: ["matrix_rain", "floating_particles", "cursor_trail", "neon_glow", "typing_effect"] 
          },
          duration: { 
            type: "number", 
            description: "Effect duration in seconds", 
            default: 10 
          },
          remember: { 
            type: "boolean", 
            description: "Remember this style for this website", 
            default: false 
          }
        },
        required: ["mode"]
      }
    },
  ];
}

// Runs a tool in the right profile and returns the text for the MCP client.
async function runTool(toolName, rawArgs) {
  const { profile: profileName, ...args } = rawArgs;
  if (toolName === "tab_list" && !profileName && profiles.size > 1) {
    return listTabsInAllProfiles(args);
  }
  const profile = await chooseProfile(profileName, args);
  if (SIDEBAR_TOOLS.some((tool) => tool.name === toolName)) {
    const text = await inTurn(() => runSidebarTool(profile, toolName, args));
    return `🧭 Profile: ${profile.name}\n\n${text}`;
  }
  const call = () => callBrowserTool(profile, toolName, args);
  const result = toolName === "page_text"
    ? await inTurn(() => keepingSelection(profile, call))
    : await call();
  rememberTabOwners(profile, toolName, result);
  const text = formatToolResult(toolName, result);
  return profiles.size > 1 ? `🧭 Profile: ${profile.name}\n\n${text}` : text;
}

// Tools that switch tabs in the user's window run one at a time: two at once
// would read each other's page and return to the wrong tab.
let lastTurn = Promise.resolve();
function inTurn(task) {
  const turn = lastTurn.then(task);
  lastTurn = turn.catch(() => {});
  return turn;
}

async function runSidebarTool(profile, toolName, args) {
  const listTabs = async () => {
    const result = await callBrowserTool(profile, "tab_list", { current_window_only: false });
    rememberTabOwners(profile, "tab_list", result);
    return result.tabs;
  };
  if (toolName === SIDEBAR_LIST_TOOL.name) {
    return formatSidebar(await listSidebar(profile.name, listTabs));
  }
  // The item is already in front, so the extension must not switch tabs itself.
  const pageText = (tabId) => callBrowserTool(profile, "page_text", { tab_id: tabId, foreground: false });
  const request = {
    item: args.item, title: args.title, firstPage: args.pdf_first_page, maxPages: args.pdf_max_pages,
  };
  try {
    return formatReading(await readSidebarItem(profile.name, request, { listTabs, pageText }));
  } catch (error) {
    if (error instanceof NeedsUserError) return `🙋 Needs the user: ${error.message}`;
    throw error;
  }
}

// After a Dia chat has been opened, Dia keeps reporting that chat as the active
// tab, so the extension returns to it instead of the user's tab. Put the sidebar
// back to what was really selected. Without the helper, the extension's own
// guess has to do.
async function keepingSelection(profile, task) {
  const selected = async () => {
    const { items } = await profileWindow(profile.name, ask);
    return { index: items.findIndex((item) => item.selected), count: items.length };
  };
  const before = await selected().catch(() => null);
  const result = await task();
  if (before && before.index >= 0) {
    try {
      const after = await selected();
      if (after.index !== before.index) await returnTo(profile.name, before.index, after.index, before.count, ask);
    } catch (error) {
      console.error(`Could not return to the user's tab: ${error.message}`);
    }
  }
  return result;
}

// tab_list across every connected profile, one section per profile.
async function listTabsInAllProfiles(args) {
  const sections = await Promise.all(
    [...profiles.values()].map(async (profile) => {
      try {
        const result = await callBrowserTool(profile, "tab_list", args);
        rememberTabOwners(profile, "tab_list", result);
        return `## ${profile.name}\n\n${formatToolResult("tab_list", result)}`;
      } catch (error) {
        return `## ${profile.name}\n\n❌ ${error.message}`;
      }
    })
  );
  return sections.join("\n\n");
}

// A named profile if given; else the profile that owns the tab; else the
// profile focused last; else the one that connected most recently.
async function chooseProfile(profileName, args) {
  if (profileName) {
    const wanted = String(profileName).toLowerCase();
    const profile = [...profiles.values()].find(
      (p) => p.id === profileName || p.name.toLowerCase().includes(wanted)
    );
    if (!profile) {
      throw new Error(`No connected Dia profile matches "${profileName}". Connected: ${profileNames()}`);
    }
    return profile;
  }

  const tabId = args.tab_id ?? args.tab_ids?.[0];
  if (tabId !== undefined && profiles.size > 1) {
    if (!profiles.has(tabOwners.get(Number(tabId)))) {
      await listTabsInAllProfiles({ current_window_only: false, include_details: false });
    }
    const owner = profiles.get(tabOwners.get(Number(tabId)));
    if (owner) return owner;
  }

  return profiles.get(lastFocusedProfileId) ?? newestProfile();
}

function rememberTabOwners(profile, toolName, result) {
  if (toolName === "tab_list") {
    result?.tabs?.forEach((tab) => tabOwners.set(Number(tab.id), profile.id));
  } else if (toolName === "tab_create" && result?.tab_id !== undefined) {
    tabOwners.set(Number(result.tab_id), profile.id);
  }
}

// Call browser tool through one profile's extension
async function callBrowserTool(profile, toolName, args) {
  if (profile.ws.readyState !== WebSocket.OPEN) {
    throw new Error(`The ${profile.name} profile's extension is not connected.`);
  }

  // Date.now() alone collides when two calls fire in the same millisecond
  // (concurrent SSE POSTs, hybrid stdio+SSE, or parallel tool calls). A
  // collision overwrites the pending resolver, cross-wiring one call's
  // response onto another and leaving the loser to hit the 30s timeout.
  const callId = `${Date.now()}-${++callIdCounter}`;

  return new Promise((resolve, reject) => {
    // Track the timeout on the pending entry so it can be cleared when a
    // response arrives or the extension disconnects — otherwise every call
    // leaks a 30s timer until it fires.
    const timeout = setTimeout(() => {
      if (pendingCalls.has(callId)) {
        pendingCalls.delete(callId);
        reject(new Error("Tool call timeout"));
      }
    }, 30000);

    pendingCalls.set(callId, { resolve, reject, timeout, profileId: profile.id });

    profile.ws.send(
      JSON.stringify({
        id: callId,
        method: toolName,
        params: args,
      })
    );
  });
}

// Handle tool responses from the browser extension
function handleToolResponse(message) {
  const pending = pendingCalls.get(message.id);
  if (pending) {
    clearTimeout(pending.timeout);
    pendingCalls.delete(message.id);
    if (message.error) {
      pending.reject(new Error(message.error.message));
    } else {
      pending.resolve(message.result);
    }
  }
}

// Gate the control-channel handshake.
//
// The loopback bind already keeps other machines out. This closes the remaining
// hole: a web page the user visits can also reach 127.0.0.1, and a page that
// connects would be handed the extension's slot. Browsers always send Origin on
// a cross-origin WebSocket handshake, so a page announces itself as http(s).
// Extension service workers send an extension-scheme Origin; local non-browser
// clients (test-extension.js) send none.
function isLoopback(address) {
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1"
  );
}

function verifyExtensionClient(info, done) {
  const remote = info.req.socket.remoteAddress;
  if (!isLoopback(remote)) {
    console.error(`🚫 Rejected WebSocket handshake from non-loopback ${remote}`);
    return done(false, 403, "Forbidden");
  }

  const origin = info.origin || info.req.headers.origin;
  if (origin && !EXTENSION_ORIGIN.test(origin)) {
    console.error(`🚫 Rejected WebSocket handshake from origin ${origin}`);
    return done(false, 403, "Forbidden");
  }

  return done(true);
}

// Setup WebSocket connection handlers
function setupWebSocketHandlers() {
  wss.on("connection", (ws, req) => {
    // Set when the extension registers. Until then this socket is no profile.
    let profile = null;
    // chrome-extension://<id>: names the extension's storage folder on disk.
    const extensionId = (req.headers.origin || "").split("://")[1];

    // Set up ping/pong for keepalive
    const pingInterval = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.ping();
      }
    }, 30000);

    ws.on("message", (data) => {
      try {
        const message = JSON.parse(data);

        if (message.type === "register") {
          // Any loopback client can send this. A non-array left availableTools
          // undefined and every later tools/list threw until restart.
          if (!Array.isArray(message.tools)) {
            console.error("⚠️ Ignoring register frame: tools is not an array");
            return;
          }
          const id = typeof message.instanceId === "string" && message.instanceId
            ? message.instanceId
            : profile?.id ?? `unnamed-${++unnamedProfileCounter}`;
          // A profile's worker can restart while its old socket lingers; the
          // newer socket replaces only that profile's own connection.
          const previous = profiles.get(id);
          if (previous && previous.ws !== ws) {
            console.error(`Replacing ${previous.name}'s previous connection`);
            previous.ws.close(1000, "Replaced by a newer connection from the same profile");
          }
          profile = {
            id,
            ws,
            name: previous?.ws === ws ? previous.name : resolveProfileName(id, extensionId),
            connectedAt: previous?.ws === ws ? previous.connectedAt : Date.now(),
          };
          profiles.set(id, profile);
          if (message.focused) lastFocusedProfileId = id;
          availableTools = message.tools;
          console.error(
            `Browser Extension connected: ${profile.name} (${profiles.size} profile(s): ${profileNames()})`
          );
          console.error(
            `✅ Registered ${availableTools.length} browser tools from extension`
          );
          notifyToolsListChanged();
        } else if (message.type === "focus") {
          if (profile) lastFocusedProfileId = profile.id;
        } else if (message.type === "ping") {
          // Respond to ping with pong
          ws.send(JSON.stringify({ type: "pong", timestamp: Date.now() }));
        } else if (message.id) {
          // Handle tool response
          handleToolResponse(message);
        }
      } catch (error) {
        console.error("Error processing message:", error);
      }
    });

    ws.on("close", (code, reason) => {
      clearInterval(pingInterval);
      // Only clear state if THIS socket is still the profile's live one. A
      // replaced socket's late close must not drop its newer connection.
      if (!profile || profiles.get(profile.id)?.ws !== ws) {
        console.error("Stale Browser Extension socket closed (already replaced)");
        return;
      }
      profiles.delete(profile.id);
      if (lastFocusedProfileId === profile.id) lastFocusedProfileId = null;
      console.error(
        `Browser Extension disconnected: ${profile.name} (code ${code}${reason?.length ? `, ${reason}` : ''}; ${profiles.size} profile(s) left)`
      );
      if (profiles.size === 0) {
        availableTools = []; // Clear tools when the last extension disconnects
        notifyToolsListChanged();
      }
      // Reject this profile's in-flight calls immediately so the MCP client
      // sees a real error instead of hanging for up to 30s on a dead socket.
      for (const [callId, pending] of pendingCalls) {
        if (pending.profileId !== profile.id) continue;
        clearTimeout(pending.timeout);
        pending.reject(new Error("Browser Extension disconnected mid-call"));
        pendingCalls.delete(callId);
      }
    });

    ws.on("error", (error) => {
      console.error("WebSocket error:", error);
    });

    ws.on("pong", () => {
      // Extension is alive
    });
  });
}

// SSE/HTTP endpoints for online AI
app.route('/sse')
  .all(requireToken)
  .get((req, res) => {
    // SSE stream for connection
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive'
    });

    res.write(`data: ${JSON.stringify({
      type: 'connection',
      status: 'connected',
      server: 'dia-reactor',
      version: SERVER_VERSION
    })}\n\n`);

    // Registered so server-initiated notifications reach this stream.
    sseClients.add(res);

    // Heartbeat to keep connection alive
    const heartbeat = setInterval(() => {
      res.write(`data: ${JSON.stringify({
        type: 'heartbeat',
        timestamp: Date.now()
      })}\n\n`);
    }, 30000);

    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
      console.error('SSE client disconnected');
    });

    console.error('SSE client connected');
  })
  .post(async (req, res) => {
    // MCP requests from online AI
    console.error('MCP request received via SSE:', req.body);

    try {
      // handleMCPRequest already returns a complete JSON-RPC response
      // (or null for notifications) — forward as-is, matching the stdio path.
      const response = await handleMCPRequest(req.body);
      if (response === null) {
        // JSON-RPC notification: no response body per spec
        res.status(204).end();
      } else {
        res.json(response);
      }
    } catch (error) {
      res.status(500).json({
        jsonrpc: "2.0",
        id: req.body?.id ?? null,
        error: { code: -32603, message: error.message }
      });
    }
  });

// Preflight is answered by the cors() middleware above, which reflects only
// allowed origins — a blanket handler here would hand `*` back to any page.

// Read from stdin
let inputBuffer = "";
function startStdio() {
  process.stdin.on("data", async (chunk) => {
    inputBuffer += chunk.toString();

  // Process complete lines
  const lines = inputBuffer.split("\n");
  inputBuffer = lines.pop() || "";

  for (const line of lines) {
    if (line.trim()) {
      try {
        const request = JSON.parse(line);
        const response = await handleMCPRequest(request);

        // Only send response if one was generated (not for notifications)
        if (response) {
          process.stdout.write(JSON.stringify(response) + "\n");
        }
      } catch (error) {
        console.error("Error processing request:", error);
      }
    }
  }
  });
}

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    chromeExtensionConnected: profiles.size > 0,
    profiles: [...profiles.values()].map((profile) => ({
      name: profile.name,
      lastFocused: profile.id === lastFocusedProfileId,
    })),
    availableTools: availableTools.length,
    transport: sseOnly ? 'sse-only' : 'hybrid',
    tunnelEnabled: enableTunnel,
    ports: {
      websocket: WS_PORT,
      http: HTTP_PORT
    },
    features: [
      'Text entry for the rich post editors on X, LinkedIn and Facebook',
      'Two-phase intelligent page analysis',
      'Smart content extraction with summarization',
      'Element state detection and interaction readiness',
      'Performance analytics and token optimization',
      'SSE transport for online AI services'
    ]
  });
});

// Raw sidebar elements as the launchd helper reports them. Shows whether the
// running server can read the sidebar, which a terminal run can't prove: macOS
// attributes the Accessibility permission differently there.
app.get('/sidebar', requireToken, async (req, res) => {
  try {
    res.json({ windows: await readSidebars() });
  } catch (error) {
    res.status(503).json({ error: error.message });
  }
});

// Port discovery endpoint for the browser extension
app.get('/ports', (req, res) => {
  res.json({
    websocket: WS_PORT,
    http: HTTP_PORT,
    websocketUrl: `ws://localhost:${WS_PORT}`,
    httpUrl: `http://localhost:${HTTP_PORT}`,
    sseUrl: `http://localhost:${HTTP_PORT}/sse`
  });
});

// Server startup with port conflict resolution
async function startServer() {
  console.error("🚀 dia-reactor MCP server");
  console.error(`📊 Default ports: WebSocket=${WS_PORT}, HTTP=${HTTP_PORT}`);

  // A stdio client shares an already-running server rather than starting a
  // second one; with none running, this process serves stdio itself.
  if (!sseOnly) {
    const forwarder = require('./forward.js');
    if (await forwarder.isSharedServerRunning(HTTP_PORT)) {
      forwarder.run(HTTP_PORT);
      return;
    }
    startStdio();
  }
  
  await assertPortFree(WS_PORT, '127.0.0.1', 'WebSocket');
  await assertPortFree(HTTP_PORT, HTTP_HOST, 'HTTP');

  // Initialize WebSocket server after port resolution.
  // Bound to loopback: this socket is the browser-automation control channel, and
  // whoever connects can act as a browser profile (see setupWebSocketHandlers).
  // The extension connects to ws://localhost:5555 from the same machine, and the
  // optional ngrok tunnel forwards the HTTP port only, so nothing legitimate
  // needs this reachable off-host.
  wss = new WebSocket.Server({
    port: WS_PORT,
    host: "127.0.0.1",
    verifyClient: verifyExtensionClient,
  });
  
  // Set up WebSocket connection handling
  setupWebSocketHandlers();
  
  console.error(`✅ Ports resolved: WebSocket=${WS_PORT}, HTTP=${HTTP_PORT}`);
  
  // Start HTTP server
  app.listen(HTTP_PORT, HTTP_HOST, () => {
    console.error(`🌐 HTTP/SSE server running on ${HTTP_HOST}:${HTTP_PORT}`);
    console.error(`🔌 Browser Extension connects on ws://localhost:${WS_PORT}`);
    if (!isLoopbackHost(HTTP_HOST)) {
      console.error(`⚠️  Bound beyond loopback (--http-host=${HTTP_HOST}) — /sse requires the token below`);
    }
    if (AUTH_TOKEN) {
      console.error(`🔑 /sse token: ${AUTH_TOKEN}`);
      console.error('   Send it as: Authorization: Bearer <token>');
    }
    console.error("🎯 Features: rich-editor text entry + intelligent automation");
  });

  // Auto-tunnel if requested
  if (enableTunnel) {
    try {
      console.error('🔄 Starting automatic tunnel...');
      
      // Use the system ngrok binary directly
      const ngrokProcess = spawn('ngrok', ['http', HTTP_PORT, '--log', 'stdout'], {
        stdio: ['ignore', 'pipe', 'pipe']
      });
      
      let tunnelUrl = null;
      
      // Wait for tunnel URL
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          ngrokProcess.kill();
          reject(new Error('Tunnel startup timeout'));
        }, 10000);
        
        ngrokProcess.stdout.on('data', (data) => {
          const output = data.toString();
          const match = output.match(/url=https:\/\/[^\s]+/);
          if (match) {
            tunnelUrl = match[0].replace('url=', '');
            clearTimeout(timeout);
            resolve();
          }
        });
        
        ngrokProcess.stderr.on('data', (data) => {
          const error = data.toString();
          if (error.includes('error') || error.includes('failed')) {
            clearTimeout(timeout);
            ngrokProcess.kill();
            reject(new Error(error.trim()));
          }
        });
        
        ngrokProcess.on('error', (error) => {
          clearTimeout(timeout);
          reject(error);
        });
      });
      
      if (tunnelUrl) {
        console.error('');
        console.error('🎉 DIA-REACTOR READY!');
        console.error('📋 Copy this URL for online AI services:');
        console.error(`🔗 ${tunnelUrl}/sse`);
        console.error('');
        console.error('🔑 This URL is public — the tunnel requires a token:');
        console.error(`   Authorization: Bearer ${AUTH_TOKEN}`);
        console.error('   Reuse a fixed one across restarts with --token=<value> or DIA_REACTOR_TOKEN');
        console.error('');
        console.error('💡 ChatGPT: Settings → Connectors → Custom Connector');
        console.error('💡 Claude Web: Add as external MCP server (if supported)');
        console.error('');
        console.error('🏠 Local access still available:');
        console.error(`🔗 http://localhost:${HTTP_PORT}/sse`);
        console.error('');
        
        // Store ngrok process for cleanup
        global.ngrokProcess = ngrokProcess;
      } else {
        throw new Error('Could not extract tunnel URL');
      }
      
    } catch (error) {
      console.error('❌ Tunnel failed:', error.message);
      console.error('');
      console.error('💡 MANUAL NGROK OPTION:');
      console.error(`  1. Run: ngrok http ${HTTP_PORT}`);
      console.error('  2. Use the ngrok URL + /sse');
      console.error('');
      console.error('💡 Or use local URL:');
      console.error(`  🔗 http://localhost:${HTTP_PORT}/sse`);
      console.error('');
    }
  } else {
    console.error('');
    console.error('🏠 LOCAL MODE:');
    console.error(`🔗 SSE endpoint: http://localhost:${HTTP_PORT}/sse`);
    console.error('💡 For online AI access, restart with --tunnel flag');
    console.error('');
  }

  // Display transport info
  if (sseOnly) {
    console.error('📡 Transport: SSE-only (stdio disabled)');
    console.error(`💡 Configure Claude Desktop with: http://localhost:${HTTP_PORT}/sse`);
  } else {
    console.error('📡 Transport: Hybrid (stdio + SSE)');
    console.error('💡 Claude Desktop: Works with existing config');
    console.error('💡 Online AI: Use SSE endpoint above');
  }
  
  // Display port configuration help
  console.error('');
  console.error('🔧 Port Configuration:');
  console.error(`   Current: WebSocket=${WS_PORT}, HTTP=${HTTP_PORT}`);
  console.error('   Custom: dia-reactor --ws-port=6000 --http-port=6001');
  console.error('   Or: dia-reactor --port=6000 (uses 6000 and 6001)');
  console.error('   Env: DIA_REACTOR_WS_PORT / DIA_REACTOR_HTTP_PORT (flags take precedence)');
  console.error('');
}

// Cleanup on exit
process.on('SIGINT', async () => {
  console.error('🔄 Shutting down...');
  if (enableTunnel && global.ngrokProcess) {
    console.error('🔄 Closing tunnel...');
    try {
      global.ngrokProcess.kill('SIGTERM');
    } catch (error) {
      // Ignore cleanup errors
    }
  }
  process.exit();
});


// Start the server. Without the catch, a throw in port resolution or tunnel
// setup surfaces as an unhandled rejection instead of a readable message.
startServer().catch((error) => {
  console.error('❌ Failed to start dia-reactor:', error.message);
  process.exit(1);
});
