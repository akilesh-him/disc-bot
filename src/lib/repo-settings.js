'use strict';

const fs = require('node:fs');
const path = require('node:path');

/** The repository whose production build every deployment publishes. */
const DEFAULT_REPOSITORY = 'akilesh-him/abyss';
const REPOSITORY_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

function repositoryFile(config) {
  return (
    config?.site?.repoStatePath
    || path.join(__dirname, '..', '.build', 'abyss-repo.json')
  );
}

function isValidRepository(value) {
  return typeof value === 'string' && REPOSITORY_PATTERN.test(value.trim());
}

function readRepository(config) {
  try {
    const saved = JSON.parse(fs.readFileSync(repositoryFile(config), 'utf8'));
    if (isValidRepository(saved?.repository)) return saved.repository.trim();
  } catch {
    // No saved override (or unreadable state): fall back to the configured one.
  }

  if (isValidRepository(config?.site?.repo)) return config.site.repo.trim();
  return DEFAULT_REPOSITORY;
}

function writeRepository(config, repository) {
  const value = String(repository ?? '').trim();
  if (!isValidRepository(value)) {
    throw new Error('The repository must be in `owner/name` form.');
  }

  const file = repositoryFile(config);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `${JSON.stringify({ repository: value, updatedAt: new Date().toISOString() }, null, 2)}\n`,
  );
  return value;
}

module.exports = {
  DEFAULT_REPOSITORY,
  isValidRepository,
  repositoryFile,
  readRepository,
  writeRepository,
};
