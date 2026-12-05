'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { ALL_COMMANDS } = require('../src/register-commands');
const { PROVIDER_VALUES } = require('../src/deployers');

test('uploaded-file deployment (/deploy) is preserved unchanged', () => {
  const deploy = ALL_COMMANDS.find((command) => command.name === 'deploy');
  assert.ok(deploy, '/deploy is not registered');
  assert.deepEqual(
    deploy.options.map((option) => option.name),
    ['provider', 'file', 'project_name'],
  );
  const provider = deploy.options.find((option) => option.name === 'provider');
  assert.deepEqual(provider.choices.map((choice) => choice.value), PROVIDER_VALUES);
  assert.equal(provider.required, true);
  const file = deploy.options.find((option) => option.name === 'file');
  assert.equal(file.type, 11); // ATTACHMENT
  assert.equal(file.required, true);
});

test('the owner commands remain registered', () => {
  const names = ALL_COMMANDS.map((command) => command.name);
  for (const name of ['deploy', 'deploy-now', 'deploy-hourly']) {
    assert.ok(names.includes(name), `/${name} is missing`);
  }
});

test('the retired /cmds group is no longer registered', () => {
  assert.deepEqual(
    ALL_COMMANDS.map((command) => command.name).sort(),
    ['deploy', 'deploy-hourly', 'deploy-now'],
  );
});

test('/deploy-now still autocompletes the provider list', () => {
  const deployNow = ALL_COMMANDS.find((command) => command.name === 'deploy-now');
  const provider = deployNow.options.find((option) => option.name === 'provider');
  assert.equal(provider.required, true);
  assert.equal(provider.autocomplete, true);
});
