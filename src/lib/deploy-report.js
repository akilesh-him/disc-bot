'use strict';

const { PROVIDER_LABELS, PROVIDER_VALUES } = require('../deployers');

/** `205.6 MB` — the same shape the deploy script logs. */
function megabytes(bytes) {
  return `${(Number(bytes || 0) / 1024 / 1024).toFixed(1)} MB`;
}

/** The message posted to the Discord log channel after a scheduled deploy. */
function formatDeployReport({ release, description, files, totalBytes, results = {}, errors = [] }) {
  const published = PROVIDER_VALUES.filter((provider) => results[provider]);
  const lines = [
    published.length === PROVIDER_VALUES.length && errors.length === 0
      ? '✅ **Abyss deployed** — Cloudflare Pages, Surge and Wasmer Edge'
      : `⚠️ **Abyss deploy finished** — ${published.length}/${PROVIDER_VALUES.length} providers`,
    '',
    `Release: \`${release}\``,
    `Source: ${description}`,
    ...(Number.isFinite(files) ? [`Files: ${files} (${megabytes(totalBytes)})`] : []),
    '',
  ];

  for (const provider of PROVIDER_VALUES) {
    const result = results[provider];
    const label = PROVIDER_LABELS[provider];

    if (!result?.url) {
      lines.push(`• **${label}**: ❌ failed`);
      continue;
    }

    const extra = [];
    if (result.deploymentUrl && result.deploymentUrl !== result.url) {
      extra.push(`deployment <${result.deploymentUrl}>`);
    }
    if (result.version) extra.push(`version \`${result.version}\``);

    lines.push(`• **${label}**: ${result.url}${extra.length > 0 ? ` (${extra.join(', ')})` : ''}`);
  }

  if (errors.length > 0) {
    lines.push('', '**Errors**');
    for (const error of errors) lines.push(`• ${error}`);
  }

  return lines.join('\n');
}

module.exports = { formatDeployReport, megabytes };
