/**
 * One Sangam per user profile — and what to say when a second launch arrives.
 *
 * WHY THIS MATTERS MORE THAN IT LOOKS. The shell is not just a window: it
 * loads the host, opens a project directory, and puts the command API on
 * 127.0.0.1:5175 for MCP clients. A second launch therefore does not open a
 * second view of one document — it starts a SECOND ENGINE with its own
 * `ProjectSession` over the same files on disk, and races the first one for
 * the port. That is exactly what a user hit: a double-clicked shortcut, then
 * `mcp.port_in_use` in Settings and an MCP server that ended up on 5176, which
 * is not the port the `.mcpb` manifest tells Claude Desktop to use. Two
 * engines writing one `project.sangam` is the worse half of that bug; it just
 * had not corrupted anything yet.
 *
 * So the second launch quits and the running window comes forward, which is
 * what every desktop editor does. Electron gives us the mechanism
 * (`requestSingleInstanceLock`, keyed on the userData directory); the part
 * worth writing down is what the user is TOLD, which is the pure function
 * below.
 *
 * The rule: be quiet when the second launch wanted what is already open, and
 * say something only when it wanted something else. A shortcut carrying
 * SANGAM_PROJECT_DIR that gets double-clicked must not nag; a launch naming a
 * DIFFERENT project must not silently do nothing, because from the outside
 * "the window came forward and my project is not in it" reads as a bug.
 *
 * We deliberately do NOT switch projects on the running instance. It would be
 * a mutation nobody asked for at the moment it happens, on top of whatever is
 * being edited, and the honest alternative — say which project is open and
 * point at Open project… — costs the user one click.
 */

'use strict';

const path = require('node:path');

/** Platforms whose filesystems ordinarily fold case in paths. */
const CASE_INSENSITIVE = new Set(['win32', 'darwin']);

/** Drop one trailing separator: `E:\001\Sangam\` is not a different folder. */
function stripTrailing(p) {
  return p.length > 1 && (p.endsWith('/') || p.endsWith('\\')) ? p.slice(0, -1) : p;
}

/**
 * Are these two paths the same folder, as far as a "should I warn?" decision
 * needs to know?
 *
 * Lenient on purpose. A false "same" means we stay quiet, which is the safe
 * direction; a false "different" would pop a dialog at someone who launched
 * the same shortcut twice. Case folding follows the platform rather than the
 * filesystem — an APFS volume formatted case-sensitively will fold here too,
 * and the cost of that is one missing dialog, not a wrong action.
 */
function samePath(a, b, platform = process.platform) {
  if (!a || !b) return false;
  const x = stripTrailing(path.resolve(a));
  const y = stripTrailing(path.resolve(b));
  return CASE_INSENSITIVE.has(platform) ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * What to show when a second launch is refused.
 *
 * `requested` — the project directory the second launch was told to open
 *   (its SANGAM_PROJECT_DIR), or null when it was launched bare.
 * `open` — the project directory the running instance actually has open, or
 *   null when it is still sitting on the first-run panel.
 *
 * Returns null when there is nothing worth interrupting for.
 */
function secondInstanceNotice({ requested, open, platform = process.platform }) {
  // Launched bare: the user wants the app, and the app is right there.
  if (!requested) return null;
  // Launched at the project already open: bringing the window forward IS the
  // whole answer.
  if (samePath(requested, open, platform)) return null;

  const asked = path.resolve(requested);
  if (!open) {
    return {
      title: 'Sangam is already running',
      message: 'Sangam is already open.',
      detail:
        'That window has no project open yet, and one Sangam runs at a time — so this ' +
        'launch did not start a second copy.\n\n' +
        `To work on ${asked}, choose it with “Open project…” in the window that just came forward.`,
    };
  }
  return {
    title: 'Sangam is already running',
    message: 'Sangam is already open on a different project.',
    detail:
      `Open now: ${path.resolve(open)}\n` +
      `This launch asked for: ${asked}\n\n` +
      'One Sangam runs at a time, so this launch did not start a second copy and nothing was ' +
      'changed. Use “Open project…” in the window that just came forward to switch.',
  };
}

module.exports = { samePath, secondInstanceNotice };
