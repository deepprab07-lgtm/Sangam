#!/usr/bin/env node
/**
 * Model storage, from a terminal.
 *
 *   node apps/desktop/scripts/models-cli.mjs list
 *   node apps/desktop/scripts/models-cli.mjs path
 *   node apps/desktop/scripts/models-cli.mjs env
 *   node apps/desktop/scripts/models-cli.mjs delete <id>
 *
 * Same module the host serves `list_models` / `delete_model` from, so what
 * this prints is what the app sees. It exists because the packaging work has
 * to be verifiable without a window: a model manager whose only interface is
 * a React panel cannot be checked in CI, and it is the honest place to look
 * when the app says a model is missing and the user is sure it is not.
 *
 * SANGAM_MODELS_DIR overrides the root (that is how the tests drive it).
 */

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const built = join(appDir, 'dist', 'host', 'models.js');
if (!existsSync(built)) {
  console.error('models-cli: the host is not built. Run: pnpm -C apps/desktop build:host');
  process.exit(1);
}
const models = await import(pathToFileURL(built).href);

const [command = 'list', arg] = process.argv.slice(2);

if (command === 'path') {
  console.log(models.modelsRoot());
  process.exit(0);
}

if (command === 'env') {
  for (const [key, value] of Object.entries(models.modelEnv(models.modelsRoot()))) {
    console.log(`${key}=${value}`);
  }
  process.exit(0);
}

if (command === 'delete') {
  if (!arg) {
    console.error('models-cli: delete needs a model id. Run `models-cli list` to see them.');
    process.exit(1);
  }
  try {
    const result = await models.deleteModel(arg);
    if (result.removed.length === 0) {
      console.log(`${arg}: nothing on disk to delete.`);
    } else {
      console.log(`${arg}: removed ${result.removed.join(', ')} (${models.formatBytes(result.freedBytes)} freed)`);
    }
  } catch (err) {
    console.error(`models-cli: ${err.message}`);
    process.exit(1);
  }
  process.exit(0);
}

if (command !== 'list') {
  console.error(`models-cli: unknown command "${command}". Use list | path | env | delete <id>.`);
  process.exit(1);
}

const report = await models.listModels();
console.log(`models root: ${report.root}`);
console.log(`on disk:     ${models.formatBytes(report.totalBytesOnDisk)}`);
console.log(`${report.note}\n`);
for (const model of report.models) {
  const state = model.installed ? `INSTALLED (${models.formatBytes(model.bytesOnDisk)})` : 'not installed';
  console.log(`${model.id}  —  ${model.name}  [${state}]`);
  console.log(`  purpose:  ${model.purpose}`);
  console.log(`  licence:  ${model.license} (${model.provider})`);
  console.log(`  download: ${model.sizeLabel}${model.sizeSource ? `  [source: ${model.sizeSource}]` : ''}`);
  console.log(`  needs:    ${model.requires}`);
  if (model.sharesStorageWith.length > 0) {
    console.log(`  shares storage with: ${model.sharesStorageWith.join(', ')} — deleting this removes those too`);
  }
  if (model.note) console.log(`  note:     ${model.note}`);
  console.log('');
}
