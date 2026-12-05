# dia-reactor

An MCP server and browser extension that let Claude Code read and drive the
Dia browser: list tabs, read pages, click and fill.

**Based on [OpenDia](https://github.com/aeonfun/opendia) by Aeon Inc, MIT
licensed.** This project began as a copy of OpenDia v1.1.4 (upstream commit
`457246a4`) and has diverged from it. See `LICENSE`.

## Status

Work in progress. Planned changes from OpenDia:

- One persistent server shared by every Claude Code session, instead of one
  per session.
- An extension that reconnects on its own after drops and idle periods.
- Several Dia profiles connected at once.
- A toolbar dot that shows the connection state: green connected, red not.

Setup instructions will follow once these land.

Video: _coming soon_

---

Built by Josh Mischung at [SlipFit AI](https://github.com/slipfit-ai).
