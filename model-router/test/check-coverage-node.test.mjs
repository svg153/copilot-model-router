// Guard #412: `npm run test:coverage` needs Node >= 21 because Node 20 does
// not expand the quoted glob "model-router/test/**/*.test.mjs" (fails with a
// confusing MODULE_NOT_FOUND). These tests exercise the guard message with
// simulated versions so they do not depend on the runtime's real version.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MIN_NODE_MAJOR,
  coverageNodeGuardMessage,
} from '../../scripts/check-coverage-node.mjs';

test('coverageNodeGuardMessage rejects Node 20 with an actionable error', () => {
  const message = coverageNodeGuardMessage('v20.11.1');
  assert.ok(message, 'expected an error message for Node 20');
  assert.match(message, /requires Node >= 21/);
  assert.match(message, /MODULE_NOT_FOUND/);
  assert.match(message, /Node 22\+/);
  assert.match(message, /npm run test:coverage/);
  assert.ok(message.includes('v20.11.1'), 'message should echo the detected version');
});

test('coverageNodeGuardMessage accepts Node 21 and newer unchanged', () => {
  for (const version of ['v21.0.0', 'v21.7.3', 'v22.14.0', 'v26.10.0']) {
    assert.equal(coverageNodeGuardMessage(version), null, `${version} must pass`);
  }
});

test('coverageNodeGuardMessage rejects unparseable versions', () => {
  const message = coverageNodeGuardMessage('not-a-version');
  assert.ok(message);
  assert.match(message, /unrecognized Node version/);
  assert.equal(coverageNodeGuardMessage(undefined) !== null, true);
});

test('MIN_NODE_MAJOR matches the documented floor', () => {
  assert.equal(MIN_NODE_MAJOR, 21);
});
