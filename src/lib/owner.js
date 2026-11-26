'use strict';

const { fetchWithTimeout, readJson } = require('./http');

const DISCORD_API = 'https://discord.com/api/v10';
const CACHE_TTL_MS = 10 * 60 * 1000;
const ownerCache = new Map();

async function getGuildOwnerId(guildId, botToken) {
  if (!guildId || !botToken) return null;

  const cached = ownerCache.get(guildId);
  if (cached && cached.expiresAt > Date.now()) return cached.ownerId;

  const response = await fetchWithTimeout(
    `${DISCORD_API}/guilds/${guildId}`,
    {
      headers: {
        Authorization: `Bot ${botToken}`,
        'User-Agent': 'disc-deploy-bot/1.0.0',
      },
    },
    10_000,
  );

  const body = await readJson(response);
  if (!response.ok || !body?.owner_id) return null;

  ownerCache.set(guildId, {
    ownerId: body.owner_id,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
  return body.owner_id;
}

async function isGuildOwner(interaction, config) {
  if (!interaction.guild_id || !config.botToken) return false;

  const userId = interaction.member?.user?.id || interaction.user?.id;
  if (!userId) return false;

  try {
    const ownerId = await getGuildOwnerId(interaction.guild_id, config.botToken);
    return ownerId === userId;
  } catch (error) {
    console.warn(`Could not verify the guild owner for ${interaction.guild_id}: ${error.message}`);
    return false;
  }
}

function clearOwnerCache() {
  ownerCache.clear();
}

module.exports = { isGuildOwner, getGuildOwnerId, clearOwnerCache };
