'use strict';

const { DeployError } = require('../lib/errors');
const { fetchWithTimeout, truncate } = require('../lib/http');
const { createTarGz } = require('../lib/tar');

const API_BASE = 'https://surge.surge.sh';
const STREAM_TIMEOUT_MS = 180_000;

const STATUS_HINTS = {
  401: 'Check `SURGE_TOKEN`.',
  403: 'The subdomain may already belong to another account, or the token lacks access.',
  422: 'The subdomain is not valid.',
  429: 'Surge is rate limiting deployments; wait a few minutes and retry.',
};

async function consumeDeployStream(response, domain) {
  if (!response.body) {
    throw new DeployError('Surge closed the connection without confirming the deployment.');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let info = null;
  let timedOut = false;

  const timeout = setTimeout(() => {
    timedOut = true;
    reader.cancel().catch(() => undefined);
  }, STREAM_TIMEOUT_MS);

  const handleLine = (line) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (!event || typeof event !== 'object') return;

    if (event.type === 'error') {
      const message = event.error?.message || event.payload?.msg || 'the server rejected it';
      throw new DeployError(`Surge rejected the deployment: ${truncate(message)}`);
    }

    if (event.type === 'collect') {
      throw new DeployError('Surge requires an active subscription for this deployment.');
    }

    if (event.type === 'msg' && event.payload?.status === 'error') {
      throw new DeployError(`Surge: ${truncate(event.payload.msg || 'the deployment failed')}`);
    }

    if (event.type === 'info') info = event;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (line) handleLine(line);
        newlineIndex = buffer.indexOf('\n');
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) handleLine(buffer.trim());
  } catch (error) {
    if (timedOut) {
      throw new DeployError('Surge stopped responding before confirming the deployment.');
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    reader.releaseLock();
  }

  if (!info) {
    throw new DeployError('Surge closed the connection without confirming the deployment.');
  }

  // `info` is the success marker. The site is always published on the
  // requested *.surge.sh domain; other URLs in the payload may be previews.
  return `https://${domain}`;
}

async function deploy({ files, projectName }, config) {
  const token = config.providers.surge.token;
  if (!token) {
    throw new DeployError('Surge is not configured. Set `SURGE_TOKEN`.');
  }

  const domain = `${projectName}.surge.sh`;
  const totalBytes = files.reduce((sum, file) => sum + file.data.length, 0);
  const archive = createTarGz(files, 'site');

  const response = await fetchWithTimeout(
    `${API_BASE}/${domain}`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Basic ${Buffer.from(`token:${token}`).toString('base64')}`,
        'Content-Type': 'application/gzip',
        Accept: 'application/x-ndjson',
        version: '1.0.0',
        'file-count': String(files.length),
        'project-size': String(totalBytes),
      },
      body: archive,
    },
    120_000,
  );

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    let detail = '';
    try {
      const body = JSON.parse(text);
      detail = body?.message || body?.error?.message || body?.error || '';
    } catch {
      detail = text;
    }
    const hint = STATUS_HINTS[response.status];
    throw new DeployError(
      `Surge refused the deployment (HTTP ${response.status})${detail ? `: ${truncate(detail)}` : ''}${hint ? ` ${hint}` : ''}`,
    );
  }

  // Surge publishes every run to the same domain; its API does not expose a
  // per-deployment URL, so the stable domain is the real result.
  const url = await consumeDeployStream(response, domain);
  return { url, domain, deploymentUrl: null };
}

module.exports = { deploy, consumeDeployStream };
