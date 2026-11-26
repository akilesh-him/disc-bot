'use strict';

const { DeployError } = require('./errors');

const DEFAULT_TIMEOUT_MS = 30_000;

function truncate(value, maxLength = 300) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 1)}…`;
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return 'the provider';
  }
}

/**
 * fetch() with an AbortController-based deadline. Provider URLs never contain
 * credentials (tokens travel in headers), so the host is safe to log or show.
 */
async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new DeployError(
        `${hostOf(url)} did not respond within ${Math.round(timeoutMs / 1000)} seconds.`,
      );
    }
    throw new DeployError(`Could not reach ${hostOf(url)}: ${truncate(error?.message || error)}`);
  } finally {
    clearTimeout(timer);
  }
}

async function readJson(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Pulls the human-readable message out of the common provider error shapes. */
function providerMessage(body) {
  if (!body) return '';
  if (typeof body === 'string') return body;
  if (typeof body.error === 'string') return body.error;
  if (body.error?.message) return body.error.message;
  if (Array.isArray(body.errors) && body.errors.length > 0) {
    return body.errors
      .map((entry) => entry?.message || entry?.code)
      .filter(Boolean)
      .join('; ');
  }
  if (typeof body.message === 'string') return body.message;
  return '';
}

function failureMessage(response, body, fallback) {
  const detail = providerMessage(body);
  const reason = detail ? `: ${truncate(detail)}` : ` (HTTP ${response.status})`;
  return `${fallback}${reason}.`;
}

module.exports = {
  fetchWithTimeout,
  readJson,
  failureMessage,
  providerMessage,
  truncate,
};
