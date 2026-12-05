'use strict';

try {
  require('dotenv').config({ quiet: true });
} catch {
  // dotenv is optional in environments that inject variables directly.
}

const { PROVIDER_LABELS } = require('./deployers');

const DISCORD_API = 'https://discord.com/api/v10';

const DEPLOY_COMMAND = {
  name: 'deploy',
  description: 'Deploy a static site and return its live URL',
  type: 1, // CHAT_INPUT
  options: [
    {
      type: 3, // STRING
      name: 'provider',
      description: 'Where to deploy the site',
      required: true,
      choices: Object.entries(PROVIDER_LABELS).map(([value, name]) => ({ name, value })),
    },
    {
      type: 11, // ATTACHMENT
      name: 'file',
      description: 'index.html or a .zip of your static site (max 10 MB)',
      required: true,
    },
    {
      type: 3, // STRING
      name: 'project_name',
      description: 'Optional project/subdomain slug (a-z, 0-9, hyphens)',
      required: false,
      min_length: 1,
      max_length: 48,
    },
  ],
};

const DEPLOY_NOW_COMMAND = {
  name: 'deploy-now',
  description: 'Deploy one saved link now (server owner only, 1 per link per day)',
  type: 1,
  options: [
    {
      type: 3, // STRING
      name: 'provider',
      description: 'Which link to deploy (start typing to pick one)',
      required: true,
      // Discord cannot combine `choices` with `autocomplete`; autocomplete is
      // used so the provider list appears while typing instead of having to
      // remember the exact value.
      autocomplete: true,
    },
  ],
};

const DEPLOY_HOURLY_COMMAND = {
  name: 'deploy-hourly',
  description: 'Manage hourly link deployments (server owner only)',
  type: 1,
  options: [
    {
      type: 3, // STRING
      name: 'action',
      description: 'Start, stop, or check the hourly schedule',
      required: false,
      choices: [
        { name: 'Start', value: 'start' },
        { name: 'Stop', value: 'stop' },
        { name: 'Status', value: 'status' },
      ],
    },
  ],
};

const CMDS_COMMAND = {
  name: 'cmds',
  description: 'Abyss deployment controls (server owner only)',
  type: 1,
  options: [
    {
      type: 1, // SUB_COMMAND
      name: 'setup',
      description: 'Show the repository, source and provider configuration',
    },
    {
      type: 1,
      name: 'repo',
      description: 'Show or change the tracked Abyss source repository',
      options: [
        {
          type: 3, // STRING
          name: 'repository',
          description: 'owner/name, for example akilesh-him/abyss',
          required: false,
        },
      ],
    },
    {
      type: 1,
      name: 'deploy',
      description: 'Deploy the saved Abyss build to the providers now',
      options: [
        {
          type: 3,
          name: 'provider',
          description: 'Which provider to deploy',
          required: false,
          choices: [
            { name: 'All three', value: 'all' },
            ...Object.entries(PROVIDER_LABELS).map(([value, name]) => ({ name, value })),
          ],
        },
      ],
    },
    { type: 1, name: 'status', description: 'Show the schedule and the last deployment result' },
    { type: 1, name: 'pause', description: 'Pause scheduled deployments' },
    { type: 1, name: 'resume', description: 'Resume scheduled deployments' },
  ],
};

const ALL_COMMANDS = [
  DEPLOY_COMMAND,
  DEPLOY_NOW_COMMAND,
  DEPLOY_HOURLY_COMMAND,
  CMDS_COMMAND,
];

async function sendRegistration(endpoint, botToken) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetch(endpoint, {
      method: 'PUT',
      headers: {
        Authorization: `Bot ${botToken}`,
        'Content-Type': 'application/json',
        'User-Agent': 'disc-deploy-bot/1.0.0',
      },
      body: JSON.stringify(ALL_COMMANDS),
    });

    const text = await response.text();

    if (response.status !== 429) {
      return { response, text };
    }

    let retryAfterSeconds = 1;
    try {
      retryAfterSeconds = Number(JSON.parse(text)?.retry_after) || 1;
    } catch {
      retryAfterSeconds = 1;
    }

    const waitMs = Math.min(retryAfterSeconds * 1000 + 250, 5_000);
    console.warn(`Discord rate limited command registration; retrying in ${Math.round(waitMs / 1000)}s.`);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }

  throw new Error('Discord rate limited command registration three times. Try again later.');
}

async function main() {
  const appId = (process.env.DISCORD_APP_ID || '').trim();
  const botToken = (process.env.DISCORD_BOT_TOKEN || '').trim();
  const guildId = (process.env.DISCORD_GUILD_ID || '').trim();

  if (!appId) {
    throw new Error('DISCORD_APP_ID is not set.');
  }
  if (!botToken) {
    throw new Error('DISCORD_BOT_TOKEN is not set.');
  }

  const endpoint = guildId
    ? `${DISCORD_API}/applications/${appId}/guilds/${guildId}/commands`
    : `${DISCORD_API}/applications/${appId}/commands`;

  const { response, text } = await sendRegistration(endpoint, botToken);

  if (!response.ok) {
    throw new Error(`Discord rejected the command registration (HTTP ${response.status}): ${text}`);
  }

  let commands;
  try {
    commands = JSON.parse(text);
  } catch {
    throw new Error(`Discord returned an unexpected response: ${text.slice(0, 300)}`);
  }

  console.log(
    `Registered ${Array.isArray(commands) ? commands.length : 0} command(s) ${
      guildId ? `in guild ${guildId}` : 'globally'
    }:`,
  );
  for (const command of Array.isArray(commands) ? commands : []) {
    console.log(`  /${command.name} (${command.id})`);
  }

  if (!guildId) {
    console.log('Global commands can take up to an hour to appear in every server.');
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Command registration failed: ${error.message}`);
    process.exit(1);
  });
}

module.exports = {
  DEPLOY_COMMAND,
  DEPLOY_NOW_COMMAND,
  DEPLOY_HOURLY_COMMAND,
  CMDS_COMMAND,
  ALL_COMMANDS,
  main,
};
