/**
 * Which host does this run use — the BUILT JS, or TypeScript source?
 *
 * Split out of main.cjs so it can be tested: main.cjs exits immediately when
 * it is not being run by Electron, so anything defined inside it is
 * unreachable from a test, and this is the one decision in the Electron shell
 * that packaging depends on (docs/engineering/packaging.md, blocker 1).
 *
 * The rule: built output wins whenever it exists, because that is what a
 * packaged app ships. `SANGAM_HOST_FROM=built|source` forces a choice, and
 * forcing `built` with nothing built is a hard error — a silent fall back to
 * a TypeScript loader would "work" in development and fail in the installer,
 * which is the worst possible place to find out.
 *
 * One flavour is picked once per run and used for every host module. Loading
 * handlers from dist and dev-server from src would give the MCP live proxy a
 * DIFFERENT handler map than the window — the two-paths failure Doc 02's
 * one-command-API rule exists to prevent.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

/**
 * @param {{ builtDir: string, sourceDir: string, env?: NodeJS.ProcessEnv }} options
 * @returns {'built' | 'source'}
 */
function pickHostFlavour(options) {
  const env = options.env ?? process.env;
  const forced = env.SANGAM_HOST_FROM;
  const builtEntry = path.join(options.builtDir, 'handlers.js');
  const builtPresent = fs.existsSync(builtEntry);
  if (forced === 'built') {
    if (!builtPresent) {
      throw new Error(
        `SANGAM_HOST_FROM=built but ${builtEntry} does not exist. Run: pnpm -C apps/desktop build:host`,
      );
    }
    return 'built';
  }
  if (forced === 'source') return 'source';
  if (forced !== undefined && forced !== '') {
    throw new Error(`SANGAM_HOST_FROM must be "built" or "source" (got ${JSON.stringify(forced)})`);
  }
  return builtPresent ? 'built' : 'source';
}

/**
 * file:// URL of one host module in the chosen flavour.
 * @param {{ builtDir: string, sourceDir: string }} options
 * @param {'built' | 'source'} flavour
 * @param {string} name module basename, e.g. 'handlers'
 */
function hostModuleUrl(options, flavour, name) {
  return flavour === 'built'
    ? pathToFileURL(path.join(options.builtDir, `${name}.js`)).href
    : pathToFileURL(path.join(options.sourceDir, `${name}.ts`)).href;
}

module.exports = { pickHostFlavour, hostModuleUrl };
