'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { ALL_COMMANDS, CMDS_COMMAND } = require('../src/register-commands');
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
  for (const name of ['deploy', 'deploy-now', 'deploy-hourly', 'cmds']) {
    assert.ok(names.includes(name), `/${name} is missing`);
  }
});

test('/cmds exposes setup, repo, deploy, status, pause and resume', () => {
  assert.equal(CMDS_COMMAND.type, 1);
  assert.deepEqual(
    CMDS_COMMAND.options.map((option) => option.name),
    ['setup', 'repo', 'deploy', 'status', 'pause', 'resume'],
  );
  assert.ok(CMDS_COMMAND.options.every((option) => option.type === 1));
});

test('/cmds deploy can target all three providers or one of them', () => {
  const deploy = CMDS_COMMAND.options.find((option) => option.name === 'deploy');
  const provider = deploy.options.find((option) => option.name === 'provider');
  const values = provider.choices.map((choice) => choice.value);
  assert.deepEqual(values, ['all', ...PROVIDER_VALUES]);

  const repo = CMDS_COMMAND.options.find((option) => option.name === 'repo');
  assert.equal(repo.options[0].name, 'repository');
  assert.equal(repo.options[0].required, false);
});

test('the default source repository is akilesh-him/abyss', () => {
  const { DEFAULT_REPOSITORY } = require('../src/lib/repo-settings');
  assert.equal(DEFAULT_REPOSITORY, 'akilesh-him/abyss');
});
