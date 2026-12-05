'use strict';

const { DeployError } = require('./errors');
const { truncate } = require('./http');

const API_BASE = 'https://discord.com/api/v10';
const USER_AGENT = 'DiscordBot (https://discord.com/developers/applications, 1.0.0)';
const MAX_MESSAGE_LENGTH = 2_000;

function formatMegabytes(bytes) {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

/**
 * Downloads an attachment into a Buffer. The size limit is enforced against
 * both Discord's declared size and the bytes actually received, and the timeout
 * stays active while the body is being read.
 */
async function downloadAttachment(attachment, maxBytes) {
  if (!attachment?.url) {
    throw new DeployError('Discord did not provide a download URL for that attachment.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);

  try {
    const response = await fetch(attachment.url, {
      headers: { 'user-agent': USER_AGENT },
      redirect: 'follow',
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new DeployError(`Could not download the attachment from Discord (HTTP ${response.status}).`);
    }

    const declaredLength = Number(response.headers.get('content-length') || 0);
    if (declaredLength > maxBytes) {
      throw new DeployError(`The attachment is larger than the ${formatMegabytes(maxBytes)} limit.`);
    }

    const data = Buffer.from(await response.arrayBuffer());
    if (data.length === 0) {
      throw new DeployError('The attachment is empty.');
    }
    if (data.length > maxBytes) {
      throw new DeployError(`The attachment is larger than the ${formatMegabytes(maxBytes)} limit.`);
    }

    return data;
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new DeployError('The attachment download from Discord timed out.');
    }
    if (error instanceof DeployError) throw error;
    throw new DeployError(`Could not download the attachment from Discord: ${truncate(error?.message || error)}`);
  } finally {
    clearTimeout(timer);
  }
}

function truncateMessage(content) {
  const text = String(content ?? '');
  if (text.length <= MAX_MESSAGE_LENGTH) return text;
  return `${text.slice(0, MAX_MESSAGE_LENGTH - 1)}…`;
}

/**
 * Edits the deferred interaction's original response. Interaction webhooks are
 * authenticated by the interaction token itself, so no bot token is required.
 */
async function updateOriginalResponse({ applicationId, interactionToken, content }) {
  if (!applicationId || !interactionToken) {
    throw new Error('Cannot update the interaction response without an application ID and token.');
  }

  const url = `${API_BASE}/webhooks/${applicationId}/${interactionToken}/messages/@original`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);

  try {
    const response = await fetch(url, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'user-agent': USER_AGENT,
      },
      body: JSON.stringify({
        content: truncateMessage(content),
        allowed_mentions: { parse: [] },
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(
        `Discord follow-up failed with HTTP ${response.status}${detail ? `: ${truncate(detail, 200)}` : ''}`,
      );
    }

    return await response.json().catch(() => null);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Posts a plain message into a channel with the bot token. Used by the
 * scheduled deployment so every run lands in the server's log channel.
 */
async function postChannelMessage({ botToken, channelId, content }) {
  if (!botToken) throw new Error('DISCORD_BOT_TOKEN is not set.');
  if (!channelId) throw new Error('DISCORD_CHANNEL_ID is not set.');

  const url = `${API_BASE}/channels/${channelId}/messages`;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          authorization: `Bot ${botToken}`,
          'content-type': 'application/json',
          'user-agent': USER_AGENT,
        },
        body: JSON.stringify({
          content: truncateMessage(content),
          allowed_mentions: { parse: [] },
        }),
        signal: controller.signal,
      });
      const text = await response.text();

      if (response.status === 429) {
        let retryAfterSeconds = 1;
        try {
          retryAfterSeconds = Number(JSON.parse(text)?.retry_after) || 1;
        } catch {
          retryAfterSeconds = 1;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(retryAfterSeconds * 1000 + 250, 5_000)));
        continue;
      }

      if (!response.ok) {
        throw new Error(`Discord rejected the message (HTTP ${response.status}): ${truncate(text, 200)}`);
      }

      return JSON.parse(text);
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('Posting to Discord timed out.');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error('Discord rate limited the message three times.');
}

module.exports = {
  downloadAttachment,
  updateOriginalResponse,
  postChannelMessage,
  formatMegabytes,
  truncateMessage,
  MAX_MESSAGE_LENGTH,
};
