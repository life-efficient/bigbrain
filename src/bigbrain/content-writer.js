import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

export function contentRevision(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function assertRevision(expected, actual) {
  if (expected !== undefined && expected !== actual) {
    throw Object.assign(new Error('Page changed. Read the latest revision and retry.'), { statusCode: 409 });
  }
}

// Serialize the whole Brain, including renames and their reference rewrites.
// SQLite's file lock is released by the OS even on process death. Never wait
// synchronously, as the current lock owner may share our event loop.
export async function withWriterLock(config, callback, scope = 'content') {
  const root = await fs.realpath(config.brainDir);
  const lockRoot = path.join(os.tmpdir(), 'bigbrain-writers-' + (process.getuid?.() ?? 'local'));
  await fs.mkdir(lockRoot, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(lockRoot, contentRevision(root + '\0' + scope) + '.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 0');
    const deadline = Date.now() + 10000;
    for (;;) {
      try {
        db.exec('BEGIN IMMEDIATE');
        break;
      } catch (error) {
        if (error.errcode !== 5) throw error;
        if (Date.now() >= deadline) throw Object.assign(new Error('Brain is being edited. Please retry.'), { statusCode: 409 });
        await delay(20);
      }
    }
    return await callback();
  } finally {
    db.close();
  }
}

export function serializedWrite(action) {
  return (options) => withWriterLock(options.config, () => action(options));
}

// A sibling temporary file keeps replacement on one filesystem. Link creates
// a new destination without overwriting a file created by an external editor.
export async function atomicWrite(destination, bytes, { create = false, expectedRevision, mode } = {}) {
  const temporary = path.join(path.dirname(destination), '.bigbrain-write-' + randomUUID());
  const permissions = mode ?? (create ? 0o600 : (await fs.stat(destination)).mode & 0o777);
  const handle = await fs.open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.chmod(permissions);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (create) {
      await fs.link(temporary, destination);
    } else {
      if (expectedRevision !== undefined) assertRevision(expectedRevision, contentRevision(await fs.readFile(destination)));
      await fs.rename(temporary, destination);
    }
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}
