'use strict';

const { DeployError } = require('../lib/errors');
const { fetchWithTimeout, readJson, failureMessage, truncate } = require('../lib/http');
const { pagesAssetHash, contentTypeFor } = require('../lib/hash');

const API_BASE = 'https://api.cloudflare.com/client/v4';
const MAX_ASSET_BATCH_FILES = 100;
const MAX_ASSET_BATCH_BYTES = 40 * 1024 * 1024;

function authHeaders(token) {
  return { Authorization: `Bearer ${token}` };
}

async function ensureProject({ apiToken, accountId, projectName }) {
  const projectUrl = `${API_BASE}/accounts/${accountId}/pages/projects/${projectName}`;
  const existing = await fetchWithTimeout(projectUrl, { headers: authHeaders(apiToken) }, 20_000);

  if (existing.ok) {
    const existingBody = await readJson(existing);
    return {
      productionBranch: existingBody?.result?.production_branch || '',
      subdomain: existingBody?.result?.subdomain || `${projectName}.pages.dev`,
    };
  }

  const existingBody = await readJson(existing);
  if (existing.status !== 404) {
    throw new DeployError(
      failureMessage(existing, existingBody, 'Could not look up the Cloudflare Pages project'),
    );
  }

  const created = await fetchWithTimeout(
    `${API_BASE}/accounts/${accountId}/pages/projects`,
    {
      method: 'POST',
      headers: { ...authHeaders(apiToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: projectName, production_branch: 'main' }),
    },
    30_000,
  );

  const createdBody = await readJson(created);
  if (created.ok && createdBody?.success !== false) {
    return {
      productionBranch: createdBody?.result?.production_branch || 'main',
      subdomain: createdBody?.result?.subdomain || `${projectName}.pages.dev`,
    };
  }

  const alreadyExists = Array.isArray(createdBody?.errors)
    && createdBody.errors.some((entry) => /exists|already/i.test(entry?.message || ''));
  if (alreadyExists) {
    return { productionBranch: '', subdomain: `${projectName}.pages.dev` };
  }

  throw new DeployError(
    failureMessage(created, createdBody, 'Could not create the Cloudflare Pages project'),
  );
}

async function getUploadToken({ apiToken, accountId, projectName }) {
  const response = await fetchWithTimeout(
    `${API_BASE}/accounts/${accountId}/pages/projects/${projectName}/upload-token`,
    { headers: authHeaders(apiToken) },
    20_000,
  );

  const body = await readJson(response);
  const jwt = body?.result?.jwt;
  if (!response.ok || !jwt) {
    throw new DeployError(failureMessage(response, body, 'Could not obtain a Cloudflare upload token'));
  }
  return jwt;
}

async function checkMissingHashes(jwt, hashes) {
  const response = await fetchWithTimeout(
    `${API_BASE}/pages/assets/check-missing`,
    {
      method: 'POST',
      headers: { ...authHeaders(jwt), 'Content-Type': 'application/json' },
      body: JSON.stringify({ hashes }),
    },
    30_000,
  );

  const body = await readJson(response);
  if (!response.ok || !Array.isArray(body?.result)) {
    throw new DeployError(
      failureMessage(response, body, 'Cloudflare could not check which assets need uploading'),
    );
  }
  return body.result;
}

async function postAssets(jwt, batch) {
  const payload = batch.map((asset) => ({
    key: asset.hash,
    value: asset.data.toString('base64'),
    metadata: { contentType: asset.contentType },
    base64: true,
  }));

  return fetchWithTimeout(
    `${API_BASE}/pages/assets/upload`,
    {
      method: 'POST',
      headers: { ...authHeaders(jwt), 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    120_000,
  );
}

async function uploadAssets({ apiToken, accountId, projectName, jwt, assets }) {
  let activeJwt = jwt;
  let batch = [];
  let batchBytes = 0;

  const flush = async () => {
    if (batch.length === 0) return;

    let response = await postAssets(activeJwt, batch);
    if (response.status === 401) {
      // The upload JWT is short-lived; fetch a fresh one and retry once.
      activeJwt = await getUploadToken({ apiToken, accountId, projectName });
      response = await postAssets(activeJwt, batch);
    }

    const body = await readJson(response);
    if (!response.ok || body?.success === false) {
      throw new DeployError(
        failureMessage(response, body, `Cloudflare rejected ${batch.length} asset(s)`),
      );
    }

    batch = [];
    batchBytes = 0;
  };

  for (const asset of assets) {
    const encodedSize = Math.ceil(asset.data.length / 3) * 4;
    if (
      batch.length >= MAX_ASSET_BATCH_FILES
      || (batch.length > 0 && batchBytes + encodedSize > MAX_ASSET_BATCH_BYTES)
    ) {
      await flush();
    }
    batch.push(asset);
    batchBytes += encodedSize;
  }

  await flush();
  return activeJwt;
}

async function upsertHashes(jwt, hashes) {
  const response = await fetchWithTimeout(
    `${API_BASE}/pages/assets/upsert-hashes`,
    {
      method: 'POST',
      headers: { ...authHeaders(jwt), 'Content-Type': 'application/json' },
      body: JSON.stringify({ hashes }),
    },
    30_000,
  );
  if (!response.ok) {
    await response.arrayBuffer().catch(() => undefined);
  }
}

async function deploy({ files, projectName, commitMessage = 'Deployed from Discord' }, config) {
  const { apiToken, accountId } = config.providers.cloudflare;
  if (!apiToken || !accountId) {
    throw new DeployError(
      'Cloudflare Pages is not configured. Set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.',
    );
  }

  const project = await ensureProject({ apiToken, accountId, projectName });
  const productionBranch = project.productionBranch;

  const assets = files.map((file) => ({
    path: file.path,
    data: file.data,
    hash: pagesAssetHash(file.path, file.data),
    contentType: contentTypeFor(file.path),
  }));

  // The manifest is required on the deployment request even though the bytes
  // are uploaded separately.
  const manifest = Object.fromEntries(assets.map((asset) => [`/${asset.path}`, asset.hash]));
  const uniqueHashes = [...new Set(assets.map((asset) => asset.hash))];

  let jwt = await getUploadToken({ apiToken, accountId, projectName });
  const missingHashes = await checkMissingHashes(jwt, uniqueHashes);
  const missing = new Set(missingHashes);

  const assetsToUpload = [];
  const queuedHashes = new Set();
  for (const asset of assets) {
    if (!missing.has(asset.hash) || queuedHashes.has(asset.hash)) continue;
    queuedHashes.add(asset.hash);
    assetsToUpload.push(asset);
  }

  if (assetsToUpload.length > 0) {
    jwt = await uploadAssets({
      apiToken,
      accountId,
      projectName,
      jwt,
      assets: assetsToUpload,
    });
  }

  // Improves future upload caching. A failure here does not affect this deploy.
  await upsertHashes(jwt, uniqueHashes).catch((error) => {
    console.warn(`Cloudflare upsert-hashes failed (non-fatal): ${error?.message || error}`);
  });

  const form = new FormData();
  form.append('manifest', JSON.stringify(manifest));
  // A Direct Upload project can have no production branch; omitting the field
  // makes the deployment production instead of a preview.
  if (productionBranch) form.append('branch', productionBranch);
  // A unique message per run makes Cloudflare create a fresh deployment even
  // when every asset is already cached.
  form.append('commit_message', commitMessage);

  const response = await fetchWithTimeout(
    `${API_BASE}/accounts/${accountId}/pages/projects/${projectName}/deployments`,
    {
      method: 'POST',
      headers: authHeaders(apiToken),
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
      `Cloudflare's build failed${deployment.latest_stage.name ? ` at stage \`${deployment.latest_stage.name}\`` : ''}.`,
    );
  }

  return {
    // `url` is the stable production URL; `deploymentUrl` is this specific
    // deployment's own preview URL when Cloudflare returns one.
    url: `https://${project.subdomain}`,
    deploymentUrl: deployment?.url || null,
    id: deployment?.id,
  };
}

module.exports = { deploy, ensureProject, pagesAssetHash };
