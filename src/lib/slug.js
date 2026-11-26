'use strict';

const { DeployError } = require('./errors');

const MAX_SLUG_LENGTH = 48;

/**
 * Lowercase alphanumerics and single hyphens only, with no leading/trailing
 * hyphen. This satisfies Cloudflare Pages, Surge and Wasmer app-name
 * rules at once.
 */
function sanitizeSlug(value) {
  const normalized = String(value ?? '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+/, '');
  return normalized.slice(0, MAX_SLUG_LENGTH).replace(/-+$/, '');
}

/**
 * Uses the user-supplied project name when present, otherwise derives a stable
 * name from the attachment plus the last digits of the user ID so two people
 * deploying `index.html` do not overwrite each other.
 */
function resolveProjectName(input, { userId, fileName } = {}) {
  const hasInput = input !== undefined && input !== null && String(input).trim() !== '';
  if (hasInput) {
    const slug = sanitizeSlug(input);
    if (!slug) {
      throw new DeployError('`project_name` must contain at least one letter or digit.');
    }
    return slug;
  }

  const rawBase = String(fileName || '').replace(/\.(zip|html?)$/i, '');
  const normalizedBase = rawBase.toLowerCase() === 'index' ? 'site' : rawBase;
  const base = sanitizeSlug(normalizedBase).slice(0, 32) || 'site';
  const suffix = String(userId || '').replace(/\D/g, '').slice(-6) || '000000';
  return sanitizeSlug(`${base}-${suffix}`) || `site-${suffix}`;
}

module.exports = { sanitizeSlug, resolveProjectName, MAX_SLUG_LENGTH };
