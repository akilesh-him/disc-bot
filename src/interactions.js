'use strict';

const {
  verifyKey,
  InteractionType,
  InteractionResponseType,
} = require('discord-interactions');

const { DeployError } = require('./lib/errors');
const { downloadAttachment, updateOriginalResponse } = require('./lib/discord');
const { extractSiteFiles } = require('./lib/archive');
const { resolveProjectName } = require('./lib/slug');
const {
  PROVIDER_LABELS,
  PROVIDER_VALUES,
  assertProviderConfigured,
  loadDeployer,
} = require('./deployers');
const { reserve, release } = require('./lib/daily-quota');
const {
  deployLinks,
  hourlyPlan,
  startHourly,
  stopHourly,
  scheduleStatus,
} = require('./site-links');
const { isGuildOwner } = require('./lib/owner');
const { providerConfigured, PROVIDER_CREDENTIALS } = require('./lib/deploy-all');
const {
  DEFAULT_REPOSITORY,
  isValidRepository,
  readRepository,
  writeRepository,
} = require('./lib/repo-settings');
const { loadManifest } = require('./site-deploy');

const EPHEMERAL = 64;
const MAX_TIMESTAMP_SKEW_SECONDS = 300;
const SUPPORTED_EXTENSIONS = ['.html', '.htm', '.zip'];

function ephemeralResponse(content) {
  return {
    type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      content,
      flags: EPHEMERAL,
      allowed_mentions: { parse: [] },
    },
  };
}

function deferredResponse() {
  return {
    type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
    data: { flags: EPHEMERAL },
  };
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isFreshTimestamp(timestamp) {
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds)) return false;
  return Math.abs(Date.now() / 1000 - seconds) <= MAX_TIMESTAMP_SKEW_SECONDS;
}

function isAuthorized(interaction, config) {
  // Fail closed: with no allowlist configured, nobody can deploy.
  if (config.allowedUserIds.size === 0) return false;

  const user = interaction.member?.user || interaction.user;
  return Boolean(user?.id && config.allowedUserIds.has(user.id));
}

const AUTOCOMPLETE_RESPONSE_TYPE = 8;

/** Matching provider choices for the `/deploy-now` autocomplete picker. */
function providerChoices(typed) {
  const query = String(typed ?? '').trim().toLowerCase();
  return Object.entries(PROVIDER_LABELS)
    .filter(([value, name]) => (
      !query || value.includes(query) || name.toLowerCase().includes(query)
    ))
    .map(([value, name]) => ({ name, value }));
}

function readOptions(interaction) {
  const options = new Map();
  for (const option of interaction.data?.options || []) {
    if (option && typeof option.name === 'string') {
      options.set(option.name, option.value);
    }
  }
  return options;
}

function successContent({ label, url, projectName, files, totalBytes }) {
  const count = files.length;
  return [
    `✅ Deployed to **${label}**`,
    `<${url}>`,
    `Project: \`${projectName}\` · ${count} file${count === 1 ? '' : 's'} · ${formatBytes(totalBytes)}`,
  ].join('\n');
}

async function runDeployment({
  provider,
  label,
  projectName,
  attachment,
  interactionToken,
  applicationId,
  userId,
  config,
}) {
  try {
    const buffer = await downloadAttachment(attachment, config.maxUploadBytes);
    const files = await extractSiteFiles(buffer, attachment.filename);
    const deployer = loadDeployer(provider);
    const result = await deployer.deploy({ files, projectName, userId }, config);

    if (!result?.url) {
      throw new DeployError('The provider completed the deployment but did not return a live URL.');
    }

    const totalBytes = files.reduce((sum, file) => sum + file.data.length, 0);
    await updateOriginalResponse({
      applicationId,
      interactionToken,
      content: successContent({ label, url: result.url, projectName, files, totalBytes }),
    });
  } catch (error) {
    const isPublic = error instanceof DeployError;
    if (isPublic) {
      console.warn(`Deployment failed (${provider}/${projectName}): ${error.message}`);
    } else {
      console.error(`Unexpected deployment failure (${provider}/${projectName}):`, error);
    }

    const message = isPublic
      ? error.message
      : 'An unexpected error occurred while deploying. Check the bot logs for details.';

    try {
      await updateOriginalResponse({
        applicationId,
        interactionToken,
        content: `❌ **${label} deployment failed**\n${message}`,
      });
    } catch (followupError) {
      console.error('Could not post the deployment result to Discord:', followupError);
    }
  }
}

function handleDeployCommand(interaction, config) {
  if (!isAuthorized(interaction, config)) {
    console.warn(
      `Denied /deploy for user ${interaction.member?.user?.id || interaction.user?.id || 'unknown'}.`,
    );
    return {
      statusCode: 200,
      body: ephemeralResponse(
        '🚫 You are not allowed to deploy sites with this bot. Ask the bot owner to add your user ID to the allowlist.',
      ),
    };
  }

  const options = readOptions(interaction);
  const provider = String(options.get('provider') || '');
  const projectNameInput = options.get('project_name');
  const attachmentId = options.get('file');
  const attachment = interaction.data?.resolved?.attachments?.[attachmentId];
  const user = interaction.member?.user || interaction.user;

  if (!PROVIDER_VALUES.includes(provider)) {
    return {
      statusCode: 200,
      body: ephemeralResponse(
        `Choose a provider: ${PROVIDER_VALUES.map((value) => `\`${value}\``).join(', ')}.`,
      ),
    };
  }

  if (!attachment) {
    return {
      statusCode: 200,
      body: ephemeralResponse('Attach a single `.html` file or a `.zip` archive of your static site.'),
    };
  }

  const fileName = String(attachment.filename || '');
  const lowerName = fileName.toLowerCase();
  if (!SUPPORTED_EXTENSIONS.some((extension) => lowerName.endsWith(extension))) {
    return {
      statusCode: 200,
      body: ephemeralResponse('Only `.html`/`.htm` files and `.zip` archives are supported.'),
    };
  }

  const declaredSize = Number(attachment.size);
  if (Number.isFinite(declaredSize) && declaredSize > config.maxUploadBytes) {
    return {
      statusCode: 200,
      body: ephemeralResponse(
        `That attachment is ${formatBytes(declaredSize)}; the maximum is ${formatBytes(config.maxUploadBytes)}.`,
      ),
    };
  }
  if (declaredSize === 0) {
    return { statusCode: 200, body: ephemeralResponse('That attachment is empty.') };
  }

  try {
    assertProviderConfigured(provider, config);
  } catch (error) {
    return {
      statusCode: 200,
      body: ephemeralResponse(error instanceof DeployError ? error.message : 'Provider is not configured.'),
    };
  }

  let projectName;
  try {
    projectName = resolveProjectName(projectNameInput, {
      userId: user?.id,
      fileName,
    });
  } catch (error) {
    return {
      statusCode: 200,
      body: ephemeralResponse(
        error instanceof DeployError ? error.message : 'That `project_name` is not valid.',
      ),
    };
  }

  const label = PROVIDER_LABELS[provider];
  const applicationId = config.appId;
  const interactionToken = interaction.token;

  return {
    statusCode: 200,
    body: deferredResponse(),
    background: () => {
      runDeployment({
        provider,
        label,
        projectName,
        attachment,
        interactionToken,
        applicationId,
        userId: user?.id,
        config,
      }).catch((error) => {
        console.error('Deployment task crashed unexpectedly:', error);
      });
    },
  };
}

function relativeTime(milliseconds) {
  return `<t:${Math.floor(milliseconds / 1000)}:R>`;
}

function hourlyPlanText(config) {
  const plan = hourlyPlan(config);

  // 24 configured hours means Wasmer publishes on every run.
  if (plan.wasmerHours.length === 24) {
    return `every hour: ${PROVIDER_LABELS.cloudflare} + ${PROVIDER_LABELS.surge} + ${PROVIDER_LABELS.wasmer}`;
  }

  const slots = plan.wasmerHours
    .map((hour) => `${String(hour).padStart(2, '0')}:00 UTC`)
    .join(', ');
  return `every hour: ${PROVIDER_LABELS.cloudflare} + ${PROVIDER_LABELS.surge}; Wasmer at ${slots}`;
}

async function handleDeployNowCommand(interaction, config) {
  if (!(await isGuildOwner(interaction, config))) {
    return {
      statusCode: 200,
      body: ephemeralResponse('🚫 Only the server owner can use `/deploy-now`.'),
    };
  }

  const provider = String(readOptions(interaction).get('provider') || '').toLowerCase();
  if (!PROVIDER_VALUES.includes(provider)) {
    return {
      statusCode: 200,
      body: ephemeralResponse(
        `Choose the link to deploy: ${PROVIDER_VALUES.map((value) => `\`${value}\``).join(', ')}.`,
      ),
    };
  }

  const label = PROVIDER_LABELS[provider];
  try {
    assertProviderConfigured(provider, config);
  } catch (error) {
    return {
      statusCode: 200,
      body: ephemeralResponse(
        error instanceof DeployError ? error.message : 'That link is not configured.',
      ),
    };
  }

  const file = config.site.statePath;
  let slot;
  try {
    slot = await reserve({ file, key: provider });
  } catch (error) {
    console.error('Could not read the /deploy-now daily limit state:', error);
    return {
      statusCode: 200,
      body: ephemeralResponse(
        "Could not check today's deployment limit. Check the bot logs and try again.",
      ),
    };
  }

  if (!slot.allowed) {
    return {
      statusCode: 200,
      body: ephemeralResponse(
        [
          `⏳ \`/deploy-now\` is limited to **1 per day** for **${label}**.`,
          `The next slot opens ${relativeTime(slot.resetAt)} (00:00 UTC).`,
        ].join('\n'),
      ),
    };
  }

  const applicationId = config.appId;
  const interactionToken = interaction.token;

  return {
    statusCode: 200,
    body: deferredResponse(),
    background: () => {
      deployLinks(config, {
        providers: [provider],
        reason: `Manual ${label} deployment from Discord`,
      })
        .then(async ({ results, errors }) => {
          const result = results[provider];

          if (!result) {
            await release({ file, key: provider }).catch((refundError) => {
              console.error('Could not return the daily /deploy-now slot:', refundError);
            });

            await updateOriginalResponse({
              applicationId,
              interactionToken,
              content: `❌ **${label} deployment failed**\n${
                errors.find((entry) => entry.startsWith(label))
                || errors[0]
                || 'The deployment did not run.'
              }`,
            });
            return;
          }

          await updateOriginalResponse({
            applicationId,
            interactionToken,
            content: [
              `✅ Deployed to **${label}**`,
              `<${result.url}>`,
              `Project: \`${result.projectName || config.site.projectName}\` · Next \`/deploy-now\` for this link ${relativeTime(slot.resetAt)}`,
            ].join('\n'),
          });
        })
        .catch(async (error) => {
          console.error('Manual deployment failed unexpectedly:', error);
          await release({ file, key: provider }).catch(() => undefined);

          try {
            await updateOriginalResponse({
              applicationId,
              interactionToken,
              content:
                '❌ **Deploy Now failed**\nAn unexpected error occurred. Check the bot logs.',
            });
          } catch (followupError) {
            console.error('Could not post the Deploy Now result to Discord:', followupError);
          }
        });
    },
  };
}

async function handleDeployHourlyCommand(interaction, config) {
  if (!(await isGuildOwner(interaction, config))) {
    return {
      statusCode: 200,
      body: ephemeralResponse('🚫 Only the server owner can use `/deploy-hourly`.'),
    };
  }

  const action = String(readOptions(interaction).get('action') || 'start').toLowerCase();
  if (!['start', 'stop', 'status'].includes(action)) {
    return {
      statusCode: 200,
      body: ephemeralResponse('Choose `start`, `stop`, or `status`.'),
    };
  }

  try {
    if (action === 'stop') {
      stopHourly(config);
      return {
        statusCode: 200,
        body: ephemeralResponse('⏹️ Hourly deployments are now disabled.'),
      };
    }

    if (action === 'status') {
      const status = scheduleStatus(config);
      const history = status.lastRunAt
        ? ` Last run ${relativeTime(status.lastRunAt)} (${status.lastSummary || 'no details'}).`
        : ' No hourly run has completed yet.';
      return {
        statusCode: 200,
        body: ephemeralResponse(
          status.active
            ? [
              `⏱️ Hourly deployments are active — ${hourlyPlanText(config)}.`,
              status.running
                ? 'A deployment is running right now; the next one follows one hour after it finishes.'
                : `Next run ${relativeTime(status.nextRunAt ?? Date.now() + 1000)}.`,
              history.trim(),
            ].join(' ')
            : `⏱️ Hourly deployments are not running — ${hourlyPlanText(config)}.${history} Use \`/deploy-hourly action:start\` to enable them.`,
        ),
      };
    }

    const wasActive = scheduleStatus(config).active;
    const status = startHourly(config);
    return {
      statusCode: 200,
      body: ephemeralResponse(
        wasActive
          ? `⏱️ Hourly deployments are already active — ${hourlyPlanText(config)}. Next run ${relativeTime(status.nextRunAt ?? Date.now() + 1000)}.`
          : `⏱️ Hourly deployments enabled — ${hourlyPlanText(config)}. Deploying the links now, then again one hour after each run finishes.`
      ),
    };
  } catch (error) {
    return {
      statusCode: 200,
      body: ephemeralResponse(
        error instanceof DeployError ? error.message : 'Could not update the hourly schedule.',
      ),
    };
  }
}

// ---------------------------------------------------------------------------
// /cmds — Abyss deployment controls
// ---------------------------------------------------------------------------

function cmdsResponse(content) {
  return { statusCode: 200, body: ephemeralResponse(content) };
}

/** Reads the `/cmds` subcommand name and its own options. */
function readSubcommand(interaction) {
  const first = (interaction.data?.options || [])[0];
  const options = new Map();
  for (const option of first?.options || []) {
    if (option && typeof option.name === 'string') options.set(option.name, option.value);
  }
  return { name: String(first?.name || '').toLowerCase(), options };
}

function providerSummary(config) {
  return PROVIDER_VALUES.map((provider) => (
    providerConfigured(provider, config)
      ? `✅ ${PROVIDER_LABELS[provider]}`
      : `⚠️ ${PROVIDER_LABELS[provider]} — set ${PROVIDER_CREDENTIALS[provider]}`
  ));
}

function setupText(config) {
  const lines = [
    '🧭 **Abyss deployment setup**',
    `Repository: \`${readRepository(config)}\``,
    `Source: ${config.site.source}`,
    `Project: \`${config.site.projectName}\``,
    '',
    '**Providers**',
    ...providerSummary(config),
  ];

  try {
    const manifest = loadManifest(config);
    lines.push('', `Manifest: ${Object.keys(manifest.manifest).length} saved asset(s).`);
  } catch (error) {
    lines.push('', `Manifest: ⚠️ ${error.message}`);
  }

  const status = scheduleStatus(config);
  lines.push(
    '',
    status.active
      ? `Schedule: active — ${hourlyPlanText(config)}.`
      : `Schedule: paused — ${hourlyPlanText(config)}. Use \`/cmds resume\` to start it.`,
  );

  return lines.join('\n');
}

function statusText(config) {
  const status = scheduleStatus(config);
  const history = status.lastRunAt
    ? `Last run ${relativeTime(status.lastRunAt)} (${status.lastSummary || 'no details'}).`
    : 'No deployment has run yet.';

  return [
    '📊 **Abyss deployment status**',
    `Repository: \`${readRepository(config)}\``,
    `Providers: ${providerSummary(config).join(' · ')}`,
    status.active
      ? `Schedule: active — ${hourlyPlanText(config)}. ${
        status.running
          ? 'A deployment is running now.'
          : `Next run ${relativeTime(status.nextRunAt ?? Date.now() + 1000)}.`
      }`
      : `Schedule: paused — ${hourlyPlanText(config)}.`,
    history,
  ].join('\n');
}

function handleCmdsDeploy(interaction, config, options) {
  const requested = String(options.get('provider') || 'all').toLowerCase();
  const providers = requested === 'all' ? [...PROVIDER_VALUES] : [requested];

  if (providers.some((provider) => !PROVIDER_VALUES.includes(provider))) {
    return cmdsResponse(
      `Choose \`all\` or one of ${PROVIDER_VALUES.map((value) => `\`${value}\``).join(', ')}.`,
    );
  }

  const missing = providers.filter((provider) => !providerConfigured(provider, config));
  if (missing.length > 0) {
    return cmdsResponse(
      `⚠️ Not configured: ${missing
        .map((provider) => `**${PROVIDER_LABELS[provider]}** (${PROVIDER_CREDENTIALS[provider]})`)
        .join(', ')}.`,
    );
  }

  const applicationId = config.appId;
  const interactionToken = interaction.token;

  return {
    statusCode: 200,
    body: deferredResponse(),
    background: () => {
      deployLinks(config, { providers, reason: `/cmds deploy (${providers.join(', ')})` })
        .then(async ({ results, errors }) => {
          const published = providers.filter((provider) => results[provider]);
          const lines = published.length > 0
            ? ['✅ **Abyss deployment finished**']
            : ['❌ **Abyss deployment failed**'];

          for (const provider of published) {
            const stable = results[provider].url;
            const deployment = results[provider].deploymentUrl;
            lines.push(
              `• **${PROVIDER_LABELS[provider]}**: <${stable}>${
                deployment && deployment !== stable ? ` (deployment: <${deployment}>)` : ''
              }`,
            );
          }

          if (errors.length > 0) lines.push('', `⚠️ ${errors.join('\n')}`);

          await updateOriginalResponse({
            applicationId,
            interactionToken,
            content: lines.join('\n'),
          });
        })
        .catch(async (error) => {
          console.error('/cmds deploy failed unexpectedly:', error);
          try {
            await updateOriginalResponse({
              applicationId,
              interactionToken,
              content: '❌ **Abyss deployment failed**\nAn unexpected error occurred. Check the bot logs.',
            });
          } catch (followupError) {
            console.error('Could not post the deployment result to Discord:', followupError);
          }
        });
    },
  };
}

async function handleCmdsCommand(interaction, config) {
  if (!(await isGuildOwner(interaction, config))) {
    return cmdsResponse('🚫 Only the server owner can use `/cmds`.');
  }

  const { name, options } = readSubcommand(interaction);

  if (name === 'setup') return cmdsResponse(setupText(config));
  if (name === 'status') return cmdsResponse(statusText(config));

  if (name === 'repo') {
    const repository = String(options.get('repository') || '').trim();

    if (!repository) {
      return cmdsResponse([
        `📦 **Tracked Abyss source repository**: \`${readRepository(config)}\``,
        `Production build: ${config.site.source}`,
        `Default repository: \`${DEFAULT_REPOSITORY}\``,
        'Use `/cmds repo repository:owner/name` to change it.',
      ].join('\n'));
    }

    if (!isValidRepository(repository)) {
      return cmdsResponse('Use `owner/name`, for example `akilesh-him/abyss`.');
    }

    try {
      writeRepository(config, repository);
    } catch (error) {
      return cmdsResponse(`⚠️ Could not save the repository: ${error.message}`);
    }

    return cmdsResponse(
      `📦 Tracking \`${repository}\`. Scheduled runs publish ${config.site.source}.`,
    );
  }

  if (name === 'pause') {
    stopHourly(config);
    return cmdsResponse('⏸️ Scheduled Abyss deployments are paused. Use `/cmds resume` to start them again.');
  }

  if (name === 'resume') {
    const wasActive = scheduleStatus(config).active;
    try {
      const status = startHourly(config);
      return cmdsResponse(
        wasActive
          ? `⏱️ Scheduled deployments are already active — ${hourlyPlanText(config)}. Next run ${relativeTime(status.nextRunAt ?? Date.now() + 1000)}.`
          : `⏱️ Scheduled Abyss deployments resumed — ${hourlyPlanText(config)}. Deploying now; the GitHub Actions workflow publishes every two hours.`,
      );
    } catch (error) {
      return cmdsResponse(
        `⚠️ Could not resume: ${error instanceof DeployError ? error.message : 'check the bot logs'}`,
      );
    }
  }

  if (name === 'deploy') return handleCmdsDeploy(interaction, config, options);

  return cmdsResponse(
    'Choose a `/cmds` subcommand: `setup`, `repo`, `deploy`, `status`, `pause`, or `resume`.',
  );
}

/**
 * Handles one Discord interaction request.
 *
 * Returns { statusCode, body, background? }. The caller must send the HTTP
 * response and then invoke `background()` — that is what keeps the 3-second
 * interaction acknowledgement separate from the upload.
 */
async function handleInteraction({ rawBody, signature, timestamp, config }) {
  if (!signature || !timestamp) {
    return { statusCode: 401, body: { error: 'missing_signature' } };
  }

  if (!isFreshTimestamp(timestamp)) {
    return { statusCode: 401, body: { error: 'stale_timestamp' } };
  }

  let valid = false;
  try {
    valid = await verifyKey(rawBody, signature, timestamp, config.publicKey);
  } catch {
    valid = false;
  }

  if (!valid) {
    return { statusCode: 401, body: { error: 'invalid_request_signature' } };
  }

  let interaction;
  try {
    interaction = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return { statusCode: 400, body: { error: 'invalid_json' } };
  }

  if (interaction?.type === InteractionType.PING) {
    return { statusCode: 200, body: { type: InteractionResponseType.PONG } };
  }

  // Autocomplete is requested while the user is still filling in the command,
  // so it is answered before the normal command flow.
  if (interaction?.type === InteractionType.APPLICATION_COMMAND_AUTOCOMPLETE) {
    const focused = (interaction.data?.options || []).find((option) => option?.focused);
    return {
      statusCode: 200,
      body: {
        type: AUTOCOMPLETE_RESPONSE_TYPE,
        data: {
          choices: interaction.data?.name === 'deploy-now'
            ? providerChoices(focused?.value)
            : [],
        },
      },
    };
  }

  if (interaction?.type !== InteractionType.APPLICATION_COMMAND) {
    return {
      statusCode: 200,
      body: ephemeralResponse('This bot only supports slash commands.'),
    };
  }

  const commandName = interaction.data?.name;
  if (commandName === 'deploy') {
    return handleDeployCommand(interaction, config);
  }
  if (commandName === 'deploy-now') {
    return handleDeployNowCommand(interaction, config);
  }
  if (commandName === 'deploy-hourly') {
    return handleDeployHourlyCommand(interaction, config);
  }
  if (commandName === 'cmds') {
    return handleCmdsCommand(interaction, config);
  }

  return {
    statusCode: 200,
    body: ephemeralResponse(
      'Unknown command. Try `/deploy`, `/deploy-now`, `/deploy-hourly`, or `/cmds`.'
    ),
  };
}

module.exports = {
  handleInteraction,
  isAuthorized,
  isFreshTimestamp,
  runDeployment,
  successContent,
  formatBytes,
  handleDeployNowCommand,
  handleDeployHourlyCommand,
  handleCmdsCommand,
  readSubcommand,
  setupText,
  statusText,
  providerChoices,
  AUTOCOMPLETE_RESPONSE_TYPE,
};
