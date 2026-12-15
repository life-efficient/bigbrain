import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { openDatabase } from './db.js';
import { withDatabaseTransaction } from './database-transaction.js';

// These lists control both SQL identifiers and exported fields. Never let a
// manifest name a table or column, or include OAuth grants, keys or sessions.
const tables = {
  roles: 'role_key name description permissions_json created_at updated_at',
  role_path_permissions: 'role_key path_prefix can_edit created_at updated_at',
  members: 'email name person_slug status role oauth_provider oauth_subject created_at updated_at',
  shared_groups: 'slug title description visibility redirect_from_json created_at updated_at',
  shared_group_pages: 'group_slug page_slug sort_order label public_summary raw_files_json',
  overlay_records: 'owner_key overlay_id record_type scope_key data_json schema_version created_at updated_at',
  automation_state: 'name last_run_at last_success_at last_status cursor_json',
  task_write_receipts: 'operation_key receipt_json',
};
const names = Object.keys(tables);
const format = 'bigbrain-workflow-v1';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const receiptSchema = 'CREATE TABLE IF NOT EXISTS task_write_receipts (operation_key TEXT PRIMARY KEY, receipt_json TEXT NOT NULL)';

function normalize(value, key, pg) {
  if (value == null) return null;
  if (key.endsWith('_at')) return new Date(value).toISOString();
  if (key === 'can_edit') return Boolean(value);
  if (!key.endsWith('_json')) return value;
  const parsed = pg && key !== 'receipt_json' ? value : JSON.parse(value);
  // PostgreSQL JSONB can reorder object keys.
  return JSON.stringify(parsed, (_, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map(name => [name, item[name]]));
  });
}

async function rows(tx, sql) {
  return tx.backend === 'postgres' ? (await tx.query(sql)).rows : tx.raw.prepare(sql).all();
}

async function snapshot(tx) {
  const result = {};
  const pg = tx.backend === 'postgres';
  for (const name of names) {
    if (name === 'task_write_receipts') {
      const exists = await rows(tx, pg
        ? "SELECT 1 WHERE to_regclass('task_write_receipts') IS NOT NULL"
        : "SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_write_receipts'");
      if (!exists.length) {
        result[name] = [];
        continue;
      }
    }
    const fields = tables[name].split(' ');
    const filter = name === 'roles' ? ' WHERE NOT builtin'
      : name === 'role_path_permissions' ? ' WHERE role_key IN (SELECT role_key FROM roles WHERE NOT builtin)' : '';
    const records = await rows(tx, `SELECT ${fields.join(',')} FROM ${name}${filter}`);
    result[name] = records.map(row => fields.map(field => normalize(row[field], field, pg)))
      .map(row => JSON.stringify(row)).sort().map(row => JSON.parse(row));
  }
  return result;
}

function inventory(data) {
  return Object.fromEntries(names.map(name => {
    const records = data?.[name];
    if (!Array.isArray(records) || records.some(row => !Array.isArray(row) || row.length !== tables[name].split(' ').length)) {
      throw new Error(`Invalid workflow rows for ${name}.`);
    }
    return [name, { rows: records.length, sha256: digest(records) }];
  }));
}

async function transaction(config, readOnly, work) {
  if (!config.brainId) throw new Error('Workflow transfer requires a Brain ID.');
  const db = await openDatabase(config, {readOnly});
  try {
    return await withDatabaseTransaction(db, work, {readOnly});
  } finally {
    await db.close();
  }
}

export async function exportWorkflowState(config, file) {
  const output = path.resolve(file);
  const directory = await fs.realpath(path.dirname(output));
  const relative = path.relative(await fs.realpath(config.brainDir), directory);
  if (relative !== '..' && !relative.startsWith('..' + path.sep)) throw new Error('Save the private workflow bundle outside the Brain directory.');
  const data = await transaction(config, true, snapshot);
  const manifest = { format, brain_id: config.brainId, exported_at: new Date().toISOString(), tables: inventory(data) };
  await fs.writeFile(output, JSON.stringify({manifest, sha256: digest(manifest), data}) + '\n', { flag: 'wx', mode: 0o600 });
  return manifest;
}

export async function importWorkflowState(config, file, { apply = false } = {}) {
  const { manifest, sha256, data } = JSON.parse(await fs.readFile(file, 'utf8'));
  if (manifest?.format !== format || manifest.brain_id !== config.brainId) throw new Error('Unexpected workflow format or Brain ID.');
  if (digest(manifest) !== sha256 || digest(inventory(data)) !== digest(manifest.tables)) {
    throw new Error('Workflow bundle checksum mismatch.');
  }
  return transaction(config, !apply, async tx => {
    const pg = tx.backend === 'postgres';
    if (apply) {
      if (pg) {
        await tx.query(receiptSchema);
        await tx.query(`LOCK TABLE ${names.join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
      } else tx.raw.exec(receiptSchema);
    }
    const current = await snapshot(tx);
    const occupied = names.filter(name => current[name].length);
    if (occupied.length) throw new Error(`Restore requires empty workflow tables. Occupied: ${occupied.join(', ')}`);
    if (data.shared_group_pages.length) {
      const indexed = new Set((await rows(tx, 'SELECT slug FROM pages')).map(row => row.slug));
      if (data.shared_group_pages.some(([, slug]) => !indexed.has(slug))) {
        throw new Error('Missing shared pages. Restore Markdown and sync the target before importing.');
      }
    }
    if (apply) {
      for (const name of names) {
        const fields = tables[name].split(' ');
        const parameters = fields.map((_, i) => pg ? '$' + (i + 1) : '?');
        const sql = `INSERT INTO ${name} (${fields.join(',')}) VALUES (${parameters.join(',')})`;
        const statement = pg ? null : tx.raw.prepare(sql);
        for (const row of data[name]) {
          if (pg) await tx.query(sql, row);
          else statement.run(...row.map(value => typeof value === 'boolean' ? Number(value) : value));
        }
      }
      if (digest(inventory(await snapshot(tx))) !== digest(manifest.tables)) {
        throw new Error('Restored workflow verification failed. Rolling back.');
      }
    }
    return { ...manifest, mode: apply ? 'restored' : 'dry-run' };
  });
}
