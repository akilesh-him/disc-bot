'use strict';

const { DeployError } = require('../lib/errors');
const { truncate } = require('../lib/http');

const DANGEROUS_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

let sdkPromise = null;
let initializationPromise = null;

async function loadSdk() {
  if (!sdkPromise) {
    sdkPromise = import('@wasmer/sdk/node').catch(async () => {
      try {
        return await import('@wasmer/sdk');
      } catch (error) {
        throw new DeployError(
          'The Wasmer SDK could not be loaded in this runtime. The `wasmer` provider needs Node.js with WebAssembly support.',
          { cause: error },
        );
      }
    });
  }
  return sdkPromise;
}

async function ensureSdk(token) {
  const sdk = await loadSdk();

  if (!initializationPromise) {
    initializationPromise = sdk.init({ token }).then(() => sdk);
    initializationPromise.catch(() => {
      initializationPromise = null;
    });
  }

  try {
    return await initializationPromise;
  } catch (error) {
    throw new DeployError(
      `Wasmer SDK initialisation failed: ${truncate(error?.message || error)}`,
      { cause: error },
    );
  }
}

/** Builds the nested `fs` tree that Wasmer embeds into the package. */
function buildFileTree(files) {
  // Plain objects are required: the SDK's manifest converter rejects
  // null-prototype nodes. Unsafe keys are filtered below.
  const root = {};

  for (const file of files) {
    const segments = String(file.path).split('/').filter(Boolean);
    if (segments.length === 0) continue;
    if (segments.some((segment) => DANGEROUS_SEGMENTS.has(segment))) continue;

    let node = root;
    for (const segment of segments.slice(0, -1)) {
      if (!node[segment] || typeof node[segment] !== 'object') {
        node[segment] = {};
      }
      node = node[segment];
    }

    node[segments[segments.length - 1]] = new Uint8Array(file.data);
  }

  return root;
}

async function resolveOwner(sdk, configuredOwner) {
  if (configuredOwner) return configuredOwner;

  let user;
  try {
    user = await sdk.Wasmer.whoami();
  } catch (error) {
    throw new DeployError(
      `Could not look up the Wasmer account for this token: ${truncate(error?.message || error)}`,
      { cause: error },
    );
  }

  if (!user?.username) {
    throw new DeployError(
      'Could not determine the Wasmer account for this token. Set `WASMER_OWNER` to your Wasmer username.',
    );
  }

  return user.username;
}

function normalizeUrl(value) {
  const url = String(value || '');
  if (!url) throw new DeployError('Wasmer did not return an application URL.');
  return url.startsWith('http') ? url : `https://${url}`;
}

async function deploy({ files, projectName }, config) {
  const token = config.providers.wasmer.token;
  if (!token) {
    throw new DeployError('Wasmer Edge is not configured. Set `WASMER_TOKEN`.');
  }

  const sdk = await ensureSdk(token);
  const owner = await resolveOwner(sdk, config.providers.wasmer.owner);

  const manifest = {
    // deployApp publishes the package, which requires a registry identifier.
    // The version is unique per deployment so republishing a site works.
    package: {
      name: `${owner}/${projectName}`,
      version: `0.1.${Date.now()}`,
    },
    command: [
      {
        name: 'webserver',
        module: 'wasmer/static-web-server:webserver',
        runner: 'webc.org/runner/wasi',
        annotations: {
          wasi: {
            'main-args': ['--directory-listing=false'],
          },
        },
      },
    ],
    dependencies: {
      'wasmer/static-web-server': '^1',
    },
    fs: {
      '/public': buildFileTree(files),
    },
  };

  let wasmerPackage;
  try {
    wasmerPackage = await sdk.Wasmer.createPackage(manifest);
  } catch (error) {
    throw new DeployError(
      `Wasmer could not package the site: ${truncate(error?.message || error)}`,
      { cause: error },
    );
  }

  // deployApp expects the release to already exist in the registry. The SDK
  // does not publish the package implicitly, so publish it first.
  try {
    await sdk.Wasmer.publishPackage(wasmerPackage);
  } catch (error) {
    throw new DeployError(
      `Wasmer could not publish the site package: ${truncate(error?.message || error)}`,
      { cause: error },
    );
  }

  let app;
  try {
    app = await sdk.Wasmer.deployApp({
      name: projectName,
      owner,
      package: wasmerPackage,
      default: true,
    });
  } catch (error) {
    throw new DeployError(
      `Wasmer rejected the deployment: ${truncate(error?.message || error)}`,
      { cause: error },
    );
  }

  return {
    // Every run publishes a new package version, so the app always serves a
    // fresh release; the app name stays stable so the URL does not change.
    url: normalizeUrl(app?.url),
    deploymentUrl: null,
    id: app?.id,
    owner,
    version: manifest.package.version,
  };
}

module.exports = { deploy, buildFileTree, resolveOwner, normalizeUrl };
