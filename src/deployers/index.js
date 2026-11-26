'use strict';

const { DeployError } = require('../lib/errors');

const PROVIDER_LABELS = {
  cloudflare: 'Cloudflare Pages',
  surge: 'Surge',
  wasmer: 'Wasmer Edge',
};

const PROVIDER_VALUES = Object.keys(PROVIDER_LABELS);

const DEPLOYER_LOADERS = {
  cloudflare: () => require('./cloudflare'),
  surge: () => require('./surge'),
  wasmer: () => require('./wasmer'),
};

function assertProviderConfigured(provider, config) {
  if (!DEPLOYER_LOADERS[provider]) {
    throw new DeployError(`Unknown provider \`${provider}\`.`);
  }

  const providers = config.providers;

  if (provider === 'cloudflare') {
    if (!providers.cloudflare.apiToken || !providers.cloudflare.accountId) {
      throw new DeployError(
        'Cloudflare Pages is not configured. Set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.',
      );
    }
    return;
  }

  if (provider === 'surge' && !providers.surge.token) {
    throw new DeployError('Surge is not configured. Set `SURGE_TOKEN`.');
  }

  if (provider === 'wasmer' && !providers.wasmer.token) {
    throw new DeployError('Wasmer Edge is not configured. Set `WASMER_TOKEN`.');
  }
}

function loadDeployer(provider) {
  const loader = DEPLOYER_LOADERS[provider];
  if (!loader) {
    throw new DeployError(`Unknown provider \`${provider}\`.`);
  }
  return loader();
}

module.exports = {
  PROVIDER_LABELS,
  PROVIDER_VALUES,
  assertProviderConfigured,
  loadDeployer,
};
