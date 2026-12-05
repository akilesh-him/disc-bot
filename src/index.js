'use strict';

try {
  require('dotenv').config({ quiet: true });
} catch (error) {
  if (error?.code !== 'MODULE_NOT_FOUND') {
    console.warn(`dotenv could not load a .env file: ${error.message}`);
  }
}

const http = require('node:http');
const { loadConfig } = require('./config');
const { handleInteraction } = require('./interactions');
const { PROVIDER_VALUES } = require('./deployers');
const { resumeHourly, maybeRunOverdue } = require('./site-links');

const MAX_INTERACTION_BODY_BYTES = 1024 * 1024;

function headerValue(value) {
  return Array.isArray(value) ? value[0] : value;
}

function readRequestBody(request, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
      request.removeAllListeners('data');
      request.resume(); // Drain the rest so the 413 response can be delivered.
    };

    request.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        const error = new Error('Interaction payload is too large.');
        error.code = 'PAYLOAD_TOO_LARGE';
        fail(error);
        return;
      }
      chunks.push(chunk);
    });

    request.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    request.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function sendJson(response, statusCode, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  response.end(body);
}

let config;
try {
  config = loadConfig();
} catch (error) {
  console.error(`Configuration error: ${error.message}`);
  process.exit(1);
}

if (config.allowedUserIds.size === 0) {
  console.warn(
    'WARNING: ALLOWED_USER_IDS is empty. ' +
      'Every /deploy request will be denied until you allowlist a user.',
  );
}

// Restores a schedule enabled earlier (it is persisted to disk now) and picks
// up a slot that passed while the process was down.
try {
  const hourly = resumeHourly(config);
  if (hourly.active) {
    console.log(
      `Hourly deployments active at startup (${hourly.plan.providers.join(', ')}).`,
    );
  }
} catch (error) {
  console.error(`Could not restore the hourly deployments: ${error.message}`);
}

const server = http.createServer(async (request, response) => {
  let pathname;
  try {
    pathname = new URL(request.url || '/', 'http://localhost').pathname;
  } catch {
    pathname = '/';
  }

  if (request.method === 'GET' && (pathname === '/' || pathname === '/healthz')) {
    sendJson(response, 200, {
      ok: true,
      service: 'abyss-deploy-bot',
      providers: PROVIDER_VALUES,
    });
    return;
  }

  if (pathname !== '/interactions') {
    sendJson(response, 404, { error: 'not_found' });
    return;
  }

  if (request.method !== 'POST') {
    sendJson(response, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
    return;
  }

  let rawBody;
  try {
    rawBody = await readRequestBody(request, MAX_INTERACTION_BODY_BYTES);
  } catch (error) {
    if (error?.code === 'PAYLOAD_TOO_LARGE') {
      sendJson(response, 413, { error: 'payload_too_large' });
      return;
    }
    console.error('Could not read the interaction request body:', error);
    sendJson(response, 400, { error: 'invalid_request' });
    return;
  }

  try {
    const result = await handleInteraction({
      rawBody,
      signature: headerValue(request.headers['x-signature-ed25519']),
      timestamp: headerValue(request.headers['x-signature-timestamp']),
      config,
    });

    sendJson(response, result.statusCode, result.body);

    // The deployment runs after the acknowledgement has been flushed, so
    // Discord never waits more than a few milliseconds.
    if (result.background) {
      result.background();
    }

    // A host that sleeps between requests drops the hourly timer. Every wake-up
    // is a chance to publish a slot that came due while the bot was idle.
    try {
      maybeRunOverdue(config);
    } catch (error) {
      console.error(`Could not check the hourly schedule: ${error.message}`);
    }
  } catch (error) {
    console.error('Unhandled error while processing an interaction:', error);
    if (!response.headersSent) {
      sendJson(response, 500, { error: 'internal_error' });
    }
  }
});

server.on('clientError', (error, socket) => {
  if (socket.writable) {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  }
});

server.on('error', (error) => {
  console.error(`HTTP server error: ${error.message}`);
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${config.port} is already in use. Set PORT to a free port.`);
    process.exit(1);
  }
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;

server.listen(config.port, '0.0.0.0', () => {
  console.log(`abyss-deploy-bot listening on http://0.0.0.0:${config.port}`);
  console.log(`Discord interaction endpoint: POST http://0.0.0.0:${config.port}/interactions`);
});

function shutdown(signal) {
  console.log(`Received ${signal}; shutting down.`);
  server.close(() => process.exit(0));
  const timer = setTimeout(() => process.exit(1), 5_000);
  timer.unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
