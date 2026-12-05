'use strict';

const { PROVIDER_LABELS, PROVIDER_VALUES } = require('../deployers');

/** The environment variables each provider needs before it can publish. */
const PROVIDER_CREDENTIALS = {
  cloudflare: 'CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID',
  surge: 'SURGE_TOKEN',
  wasmer: 'WASMER_TOKEN (WASMER_OWNER is recommended)',
};

const DEFAULT_LOADERS = {
  cloudflare: () => require('../deployers/cloudflare'),
  surge: () => require('../deployers/surge'),
  wasmer: () => require('../deployers/wasmer'),
};

function providerConfigured(provider, config) {
  const providers = config?.providers || {};

  if (provider === 'cloudflare') {
    return Boolean(providers.cloudflare?.apiToken && providers.cloudflare?.accountId);
  }
  if (provider === 'surge') return Boolean(providers.surge?.token);
  if (provider === 'wasmer') return Boolean(providers.wasmer?.token);
  return false;
}

/**
 * Splits the requested providers into the ones that can run and the errors that
 * explain why the others cannot.
 *
 * A provider with missing credentials is a hard error, never a silent skip:
 * every scheduled deployment is expected to hit all three links.
 */
function planProviders(providers, config) {
  const requestedValues = Array.isArray(providers) && providers.length > 0
    ? providers
    : PROVIDER_VALUES;

  const requested = [
    ...new Set(
      requestedValues
        .map((value) => String(value).trim().toLowerCase())
        .filter(Boolean),
    ),
  ];

  const runnable = [];
  const errors = [];

  for (const provider of requested) {
    if (!PROVIDER_VALUES.includes(provider)) {
      errors.push(
        `Unknown provider \`${provider}\`. Expected one of ${PROVIDER_VALUES.join(', ')}.`,
      );
      continue;
    }
    if (!providerConfigured(provider, config)) {
      errors.push(
        `${PROVIDER_LABELS[provider]} is required but not configured: set ${PROVIDER_CREDENTIALS[provider]}.`,
      );
      continue;
    }
    runnable.push(provider);
  }

  return { requested, runnable, errors };
}

/**
 * Publishes `files` to every requested provider in parallel.
 *
 * Returns `{ results, errors }`. Provider failures are collected rather than
 * thrown so the remaining providers still publish and the caller can report
 * each real outcome.
 */
async function deployAll({
  files,
  providers,
  projectName,
  config,
  commitMessage,
  loaders = DEFAULT_LOADERS,
  logger = console,
}) {
  const plan = planProviders(providers, config);
  const results = {};
  const errors = [...plan.errors];

  for (const error of plan.errors) {
    logger.error?.(`Provider not deployed: ${error}`);
  }

  await Promise.all(plan.runnable.map(async (provider) => {
    const label = PROVIDER_LABELS[provider];
    try {
      const deployer = loaders[provider]();
      const result = await deployer.deploy({ files, projectName, commitMessage }, config);
      if (!result?.url) {
        throw new Error('the provider completed the upload but returned no live URL');
      }
      results[provider] = result;
      logger.log?.(`${label} deployed: ${result.url}`);
    } catch (error) {
      const message = error?.message || String(error);
      logger.error?.(`${label} deployment failed: ${message}`);
      errors.push(`${label}: ${message}`);
    }
  }));

  return { results, errors };
}

module.exports = {
  PROVIDER_CREDENTIALS,
  DEFAULT_LOADERS,
  providerConfigured,
  planProviders,
  deployAll,
};
