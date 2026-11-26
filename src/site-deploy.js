'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { DeployError } = require('./lib/errors');
const { fetchWithTimeout, readJson, failureMessage } = require('./lib/http');

const API_BASE = 'https://api.cloudflare.com/client/v4';
const DEFAULT_MANIFEST_PATH = path.join(__dirname, '..', 'data', 'abyss-cc-manifest.json');
const DEFAULT_WORKER_BUNDLE_PATH = path.join(__dirname, '..', 'data', 'abyss-cc-functions.bundle');

let deploymentInFlight = false;

function loadManifest(config) {
  const file = config.site?.manifestPath || DEFAULT_MANIFEST_PATH;

  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    throw new DeployError(
      'The saved site manifest is missing. Rebuild the site and regenerate `data/abyss-cc-manifest.json`.',
    );
  }

  let saved;
  try {
    saved = JSON.parse(raw);
  } catch {
    throw new DeployError('The saved site manifest is not valid JSON.');
  }

  if (
    !saved
    || typeof saved !== 'object'
    || !saved.manifest
    || typeof saved.manifest !== 'object'
    || Array.isArray(saved.manifest)
    || Object.keys(saved.manifest).length === 0
  ) {
    throw new DeployError('The saved site manifest is empty.');
  }

  return saved;
}

function loadWorkerBundle(config, overridePath) {
  const file = overridePath || config.site?.workerBundlePath || DEFAULT_WORKER_BUNDLE_PATH;

  let data;
  try {
    data = fs.readFileSync(file);
  } catch {
    return null;
  }

  const firstLine = data.toString('utf8', 0, Math.min(data.length, 512)).split('\r\n')[0];
  if (!firstLine.startsWith('--')) {
    throw new DeployError('The saved Pages Functions bundle is not a multipart Worker bundle.');
  }

  return {
    data,
    contentType: `multipart/form-data; boundary=${firstLine.slice(2)}`,
  };
}

async function projectDetails({ apiToken, accountId, projectName }) {
  try {
    const response = await fetchWithTimeout(
      `${API_BASE}/accounts/${accountId}/pages/projects/${projectName}`,
      { headers: { Authorization: `Bearer ${apiToken}` } },
      20_000,
    );
    const body = await readJson(response);
    if (!response.ok || body?.success === false) return null;
    return body?.result || null;
  } catch {
    return null;
  }
}

async function deployNow(config, { reason = 'Manual deployment', branch: branchOverride } = {}) {
  if (deploymentInFlight) {
    throw new DeployError('A deployment is already in progress. Try again in a moment.');
  }

  const { apiToken, accountId } = config.providers.cloudflare;
  if (!apiToken || !accountId) {
    throw new DeployError(
      'Cloudflare Pages is not configured. Set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.',
    );
  }

  const saved = loadManifest(config);
  const projectName = config.site?.projectName || saved.projectName || 'abyss-cc';
  const fallbackUrl = config.site?.url || `https://${projectName}.pages.dev`;

  deploymentInFlight = true;
  try {
    const project = await projectDetails({ apiToken, accountId, projectName });
    const branch = branchOverride || project?.production_branch || config.site?.branch || saved.branch || 'main';
    const url = project?.subdomain ? `https://${project.subdomain}` : fallbackUrl;
    const workerBundle = loadWorkerBundle(config);

    const form = new FormData();
    form.append('manifest', JSON.stringify(saved.manifest));
    form.append('branch', branch);
    form.append('commit_message', reason);
    if (workerBundle) {
      form.append(
        '_worker.bundle',
        new Blob([workerBundle.data], { type: workerBundle.contentType }),
        '_worker.bundle',
      );
    }

    const response = await fetchWithTimeout(
      `${API_BASE}/accounts/${accountId}/pages/projects/${projectName}/deployments`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiToken}` },
        body: form,
      },
      120_000,
    );

    const body = await readJson(response);
    if (!response.ok || body?.success === false) {
      throw new DeployError(failureMessage(response, body, 'Cloudflare rejected the deployment'));
    }

    const deployment = body?.result;
    if (deployment?.latest_stage?.status === 'failure') {
      throw new DeployError(
        `Cloudflare's build failed${
          deployment.latest_stage.name ? ` at stage \`${deployment.latest_stage.name}\`` : ''
        }.`,
      );
    }

    return {
      url,
      projectName,
      id: deployment?.id,
      deploymentUrl: deployment?.url,
    };
  } finally {
    deploymentInFlight = false;
  }
}

module.exports = {
  deployNow,
  loadManifest,
  loadWorkerBundle,
};
