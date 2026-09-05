'use strict';

/**
 * Backwards-compatible face of the Claude Code hook setup.
 *
 * The real implementation now lives in agent-setup.js, which wires up every AI agent on the
 * machine rather than only Claude Code - both can be active at once, and both need the hooks
 * or they edit files without claiming them. This shim keeps the older call sites working.
 */

const agents = require('./agent-setup');

module.exports = {
  status: () => agents.statusOf('claude'),
  statusAsync: () => agents.statusOfAsync('claude'),
  install: () => agents.installFor('claude'),
  uninstall: () => agents.uninstallFor('claude'),
  refreshEngine: agents.refreshEngine,
};
