'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

function utcDayKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

function nextUtcMidnight(now = Date.now()) {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
}

async function readState(file) {
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch {
    return {};
  }

  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function writeState(file, state) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(state, null, 2)}\n`);
}

// One process-wide chain keeps concurrent slash commands from racing on the
// same state file.
let chain = Promise.resolve();
function enqueue(task) {
  const run = chain.then(task, task);
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Consumes one slot for `key` today, or reports that the limit is reached. */
function reserve({ file, key, limit = 1, now = Date.now() }) {
  return enqueue(async () => {
    const state = await readState(file);
    const day = utcDayKey(now);
    const entry = state[key];
    const used = entry && entry.day === day ? Number(entry.used) || 0 : 0;

    if (used >= limit) {
      return { allowed: false, used, limit, day, resetAt: nextUtcMidnight(now) };
    }

    state[key] = { day, used: used + 1 };
    await writeState(file, state);
    return { allowed: true, used: used + 1, limit, day, resetAt: nextUtcMidnight(now) };
  });
}

/** Gives a reserved slot back (used when the deployment itself fails). */
function release({ file, key, now = Date.now() }) {
  return enqueue(async () => {
    const state = await readState(file);
    const day = utcDayKey(now);
    const entry = state[key];
    if (!entry || entry.day !== day) return;

    const used = Math.max(0, (Number(entry.used) || 0) - 1);
    if (used === 0) delete state[key];
    else entry.used = used;

    await writeState(file, state);
  });
}

module.exports = { reserve, release, utcDayKey, nextUtcMidnight };
