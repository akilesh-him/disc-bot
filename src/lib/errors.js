'use strict';

/**
 * An error whose message is safe to surface to the Discord user who ran the
 * command. Anything that is not a DeployError is treated as an internal failure
 * and replaced with a generic message (the stack still goes to the server log).
 */
class DeployError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'DeployError';
  }
}

module.exports = { DeployError };
