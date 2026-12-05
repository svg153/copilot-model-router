// Unit tests for scripts/apply-branch-protection.mjs (issue #230).
//
// The HTTP layer is mocked: no test in this file may reach GitHub, and the
// `--apply` path is only exercised against the mock (applying the rule to the
// real repository is a deliberate, human-run action). The suite pins the exact
// PUT payload, the read-only behaviour of the dry-run, and the exit codes.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseArgs,
  protectionPath,
  buildProtectionPayload,
  isCiJobCheck,
  normalizeProtection,
  diffProtection,
  createHttp,
  discoverContexts,
  main,
} from '../../scripts/apply-branch-protection.mjs';

const CONTEXTS = [
  'lint',
  'release-integrity',
  'test (ubuntu-latest, 20)',
  'test (ubuntu-latest, 22)',
  'test (windows-latest, 22)',
];

// GET answers use the documented read shape ({enabled: bool}); the PUT body
// uses bare booleans, so both directions are covered.
function protectionGetBody(contexts = CONTEXTS, overrides = {}) {
  return {
    required_status_checks: { strict: true, contexts },
    required_pull_request_reviews: null,
    restrictions: null,
    enforce_admins: { enabled: true },
    allow_force_pushes: { enabled: false },
    allow_deletions: { enabled: false },
    ...overrides,
  };
}

const PRS_BODY = [{ number: 42, head: { sha: 'abc1234' } }];
const CHECK_RUNS_BODY = {
  check_runs: [
    { name: 'lint' },
    { name: 'test (ubuntu-latest, 20)' },
    { name: 'test (ubuntu-latest, 22)' },
    { name: 'test (windows-latest, 20)' },
    { name: 'test (windows-latest, 22)' },
    { name: 'release-integrity' },
    { name: 'Deploy pages' },
    { name: 'build-data / verify' },
  ],
};

/**
 * Mock GitHub HTTP layer recording every call.
 * `protection` is either {status, body} or a queue of such responses consumed
 * per GET (the last one repeats), which lets the apply tests return the PUT
 * echo on the verification GET.
 */
function mockHttp({
  protection = { status: 404, body: null },
  prs = { status: 200, body: PRS_BODY },
  checkRuns = { status: 200, body: CHECK_RUNS_BODY },
  put = { status: 200, body: {} },
} = {}) {
  const calls = [];
  const queue = Array.isArray(protection) ? protection.slice() : [protection];
  return {
    calls,
    mutations: () => calls.filter((c) => c.method !== 'GET'),
    async request(method, path, body) {
      calls.push({ method, path, body });
      if (method === 'PUT') return put;
      if (path.startsWith('/repos/svg153/copilot-model-router/pulls')) return prs;
      if (path.includes('/commits/') && path.includes('/check-runs')) return checkRuns;
      if (path.endsWith('/protection')) {
        const next = queue.length > 1 ? queue.shift() : queue[0];
        return next;
      }
      return { status: 404, body: { message: `ruta no mockeada: ${method} ${path}` } };
    },
  };
}

function collector() {
  const lines = [];
  return { lines, log: (line) => lines.push(String(line)), text: () => lines.join('\n') };
}

// `--contexts` is one flag per context (names may contain commas).
const contextsArgs = (list) => list.flatMap((c) => ['--contexts', c]);

// ── CLI parsing ─────────────────────────────────────────────────────────────

test('parseArgs: dry-run is the default, --apply flips it', () => {
  assert.equal(parseArgs([]).apply, false);
  assert.equal(parseArgs(['--dry-run']).apply, false);
  assert.equal(parseArgs(['--apply']).apply, true);
  // explicit dry-run wins over an earlier --apply: writes are always opt-in
  assert.equal(parseArgs(['--apply', '--dry-run']).apply, false);
});

test('parseArgs: --contexts keeps comma-bearing matrix names intact', () => {
  assert.deepEqual(parseArgs(['--contexts', 'lint, test (ubuntu-latest, 22)']).contexts, [
    'lint, test (ubuntu-latest, 22)',
  ]);
  assert.deepEqual(
    parseArgs(['--contexts', 'lint', '--contexts', 'test (ubuntu-latest, 22)']).contexts,
    ['lint', 'test (ubuntu-latest, 22)'],
  );
  assert.deepEqual(parseArgs(['--contexts=["a","b"]']).contexts, ['a', 'b']);
  assert.deepEqual(parseArgs(['--contexts', '  ']).contexts, []);
  const defaults = parseArgs([]);
  assert.equal(defaults.owner, 'svg153');
  assert.equal(defaults.repo, 'copilot-model-router');
  assert.equal(defaults.branch, 'main');
  assert.equal(defaults.contexts, null, 'null = enumerate from real check-runs');
});

test('parseArgs: malformed --contexts JSON is rejected', () => {
  assert.throws(() => parseArgs(['--contexts', '["a",1]']), /array de strings/);
  assert.throws(() => parseArgs(['--contexts', '["a"']), /JSON array valido/);
});

test('parseArgs: unknown flag and missing value are rejected', () => {
  assert.throws(() => parseArgs(['--nope']), /no reconocido/);
  assert.throws(() => parseArgs(['--contexts']), /Falta el valor/);
});

test('protectionPath targets the branch protection endpoint', () => {
  assert.equal(
    protectionPath({ owner: 'o', repo: 'r', branch: 'main' }),
    '/repos/o/r/branches/main/protection',
  );
});

// ── Payload shape ───────────────────────────────────────────────────────────

test('buildProtectionPayload: exact body required by issue #230', () => {
  assert.deepEqual(buildProtectionPayload(['test (ubuntu-latest, 22)', 'lint']), {
    required_status_checks: {
      strict: true,
      contexts: ['lint', 'test (ubuntu-latest, 22)'],
    },
    required_pull_request_reviews: null,
    restrictions: null,
    enforce_admins: true,
    allow_force_pushes: false,
    allow_deletions: false,
  });
});

test('buildProtectionPayload sorts contexts and never mutates the input', () => {
  const input = ['release-integrity', 'lint'];
  const payload = buildProtectionPayload(input);
  assert.deepEqual(payload.required_status_checks.contexts, ['lint', 'release-integrity']);
  assert.deepEqual(input, ['release-integrity', 'lint']);
});

// ── CI check-run discovery ──────────────────────────────────────────────────

test('isCiJobCheck keeps the test.yml jobs (incl. matrix legs) and drops the rest', () => {
  assert.equal(isCiJobCheck('lint'), true);
  assert.equal(isCiJobCheck('release-integrity'), true);
  assert.equal(isCiJobCheck('test (windows-latest, 20)'), true);
  assert.equal(isCiJobCheck('Deploy pages'), false);
  assert.equal(isCiJobCheck('test-unit'), false, 'prefix must be the exact job name');
  assert.equal(isCiJobCheck(undefined), false);
});

test('discoverContexts returns only CI job check-run names, sorted', async () => {
  const http = mockHttp();
  const { contexts } = await discoverContexts(http, { owner: 'svg153', repo: 'copilot-model-router' });
  assert.deepEqual(contexts, [
    'lint',
    'release-integrity',
    'test (ubuntu-latest, 20)',
    'test (ubuntu-latest, 22)',
    'test (windows-latest, 20)',
    'test (windows-latest, 22)',
  ]);
});

test('discoverContexts reports an error when the PR list is unreachable', async () => {
  const http = mockHttp({ prs: { status: 401, body: { message: 'Bad credentials' } } });
  const res = await discoverContexts(http, { owner: 'svg153', repo: 'copilot-model-router' });
  assert.deepEqual(res.contexts, []);
  assert.match(res.error, /HTTP 401/);
});

// ── Normalisation and diff ──────────────────────────────────────────────────

test('normalizeProtection maps GET shapes ({enabled}, checks[]) into the PUT shape', () => {
  const normalized = normalizeProtection({
    required_status_checks: { strict: false, checks: [{ context: 'b' }, { context: 'a' }] },
    required_pull_request_reviews: { required_approving_review_count: 1 },
    restrictions: { users: [], apps: [], teams: [] },
    enforce_admins: { enabled: true },
    allow_force_pushes: { enabled: true },
    allow_deletions: { enabled: false },
  });
  assert.deepEqual(normalized.required_status_checks, { strict: false, contexts: ['a', 'b'] });
  assert.equal(normalized.enforce_admins, true);
  assert.equal(normalized.allow_force_pushes, true);
  assert.equal(normalized.allow_deletions, false);
  assert.equal(normalized.restrictions, null, 'empty restriction lists are not restrictions');
});

test('diffProtection: missing rule (404) is reported as one gap', () => {
  const gaps = diffProtection(null, buildProtectionPayload(CONTEXTS));
  assert.equal(gaps.length, 1);
  assert.match(gaps[0], /404/);
});

test('diffProtection: matching rule yields no gaps', () => {
  const gaps = diffProtection(protectionGetBody(), buildProtectionPayload(CONTEXTS));
  assert.deepEqual(gaps, []);
});

test('diffProtection names every concrete gap', () => {
  const gaps = diffProtection(
    protectionGetBody(['lint', 'extra-check'], {
      enforce_admins: { enabled: false },
      allow_force_pushes: { enabled: true },
      allow_deletions: { enabled: true },
      required_pull_request_reviews: { required_approving_review_count: 1 },
    }),
    buildProtectionPayload(CONTEXTS),
  );
  const joined = gaps.join('\n');
  assert.match(joined, /faltan status checks requeridos: release-integrity/);
  assert.match(joined, /status checks requeridos de mas: extra-check/);
  assert.match(joined, /enforce_admins/);
  assert.match(joined, /allow_force_pushes/);
  assert.match(joined, /allow_deletions/);
  assert.match(joined, /required_pull_request_reviews/);
});

// ── HTTP layer ──────────────────────────────────────────────────────────────

test('createHttp sends GitHub headers, JSON bodies and never throws on 404', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    return {
      status: 404,
      async text() {
        return '{"message":"Branch protection not found"}';
      },
    };
  };
  const http = createHttp({ token: 'tok-should-not-be-logged', fetchImpl });
  const res = await http.request('GET', '/repos/o/r/branches/main/protection');
  assert.equal(res.status, 404);
  assert.equal(res.body.message, 'Branch protection not found');
  assert.equal(seen[0].url, 'https://api.github.com/repos/o/r/branches/main/protection');
  assert.equal(seen[0].init.headers.Accept, 'application/vnd.github+json');
  assert.equal(seen[0].init.headers['X-GitHub-Api-Version'], '2022-11-28');
  assert.equal(seen[0].init.headers.Authorization, 'Bearer tok-should-not-be-logged');
  assert.equal(seen[0].init.body, undefined);
});

test('createHttp serializes the PUT body as JSON with a content type', async () => {
  let init;
  const http = createHttp({
    token: 't',
    fetchImpl: async (_url, options) => {
      init = options;
      return { status: 200, async text() { return ''; } };
    },
  });
  const res = await http.request('PUT', '/x', { a: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body, null);
  assert.equal(init.method, 'PUT');
  assert.equal(init.headers['Content-Type'], 'application/json');
  assert.equal(init.body, JSON.stringify({ a: 1 }));
});

// ── main(): dry-run ─────────────────────────────────────────────────────────

test('main --dry-run on the real gap (404) exits 0 and writes nothing', async () => {
  const http = mockHttp({ protection: { status: 404, body: null } });
  const out = collector();
  const code = await main({ argv: ['--dry-run'], deps: { http, log: out.log } });
  assert.equal(code, 0, 'dry-run informs the gap without failing');
  assert.deepEqual(http.mutations(), [], 'dry-run must not send any non-GET request');
  assert.match(out.text(), /dry-run/);
  assert.match(out.text(), /no existe proteccion de rama \(GET devolvio 404\)/);
  assert.match(out.text(), /--apply/);
});

test('main --dry-run enumerates contexts from real check-runs before diffing', async () => {
  const http = mockHttp({ protection: { status: 404, body: null } });
  const out = collector();
  const code = await main({ argv: [], deps: { http, log: out.log } });
  assert.equal(code, 0);
  assert.match(out.text(), /lint, release-integrity, test \(ubuntu-latest, 20\)/);
  const paths = http.calls.map((c) => c.path);
  assert.ok(paths.some((p) => p.includes('/pulls?')), 'PR list consulted for check-runs');
});

test('main --dry-run on an already correct rule reports no gap', async () => {
  const http = mockHttp({ protection: { status: 200, body: protectionGetBody() } });
  const out = collector();
  const code = await main({ argv: ['--dry-run', ...contextsArgs(CONTEXTS)], deps: { http, log: out.log } });
  assert.equal(code, 0);
  assert.match(out.text(), /ya coincide/);
  assert.deepEqual(http.mutations(), []);
});

test('main --dry-run reports the concrete gaps of a half-applied rule', async () => {
  const http = mockHttp({
    protection: { status: 200, body: protectionGetBody(['lint'], { enforce_admins: { enabled: false } }) },
  });
  const out = collector();
  const code = await main({
    argv: ['--dry-run', ...contextsArgs(CONTEXTS)],
    deps: { http, log: out.log },
  });
  assert.equal(code, 0);
  assert.match(out.text(), /faltan status checks requeridos: release-integrity/);
  assert.match(out.text(), /enforce_admins no esta activo/);
});

test('main --dry-run passes --contexts through without touching /pulls', async () => {
  const http = mockHttp({ protection: { status: 404, body: null } });
  const code = await main({
    argv: ['--dry-run', '--contexts', 'lint'],
    deps: { http, log: () => {} },
  });
  assert.equal(code, 0);
  assert.deepEqual(http.calls.map((c) => c.path), ['/repos/svg153/copilot-model-router/branches/main/protection']);
});

test('main exits 1 when the protection GET fails with a non-404 error', async () => {
  const http = mockHttp({ protection: { status: 500, body: { message: 'Server Error' } } });
  const out = collector();
  const code = await main({ argv: ['--dry-run'], deps: { http, log: out.log } });
  assert.equal(code, 1);
  assert.match(out.text(), /HTTP 500/);
});

test('main exits 1 without a token, without calling GitHub', async () => {
  const calls = [];
  const code = await main({
    argv: ['--dry-run'],
    deps: { resolveToken: () => null, fetchImpl: () => { calls.push(1); return Promise.resolve(); } },
  });
  assert.equal(code, 1);
  assert.deepEqual(calls, []);
});

// ── main(): apply ───────────────────────────────────────────────────────────

test('main --apply sends the exact payload once and verifies with a GET', async () => {
  const http = mockHttp({
    protection: [
      { status: 404, body: null },
      { status: 200, body: protectionGetBody() },
    ],
  });
  const out = collector();
  const code = await main({
    argv: ['--apply', ...contextsArgs(CONTEXTS)],
    deps: { http, log: out.log },
  });
  assert.equal(code, 0);
  const puts = http.calls.filter((c) => c.method === 'PUT');
  assert.equal(puts.length, 1, 'exactly one write request');
  assert.deepEqual(puts[0].body, buildProtectionPayload(CONTEXTS));
  assert.match(out.text(), /aplicada y verificada/);
  // GET (before) -> PUT -> GET (verify)
  assert.deepEqual(
    http.calls.map((c) => c.method),
    ['GET', 'PUT', 'GET'],
  );
});

test('main --apply without prior protection enumerates contexts from CI check-runs', async () => {
  const expected = [
    'lint',
    'release-integrity',
    'test (ubuntu-latest, 20)',
    'test (ubuntu-latest, 22)',
    'test (windows-latest, 20)',
    'test (windows-latest, 22)',
  ];
  const http = mockHttp({
    protection: [
      { status: 404, body: null },
      { status: 200, body: protectionGetBody(expected) },
    ],
  });
  const code = await main({ argv: ['--apply'], deps: { http, log: () => {} } });
  assert.equal(code, 0);
  assert.deepEqual(http.calls.find((c) => c.method === 'PUT').body.required_status_checks.contexts, expected);
});

test('main --apply exits 1 when the post-apply verification does not match', async () => {
  const http = mockHttp({
    protection: [
      { status: 404, body: null },
      { status: 200, body: protectionGetBody(['lint'], { enforce_admins: { enabled: false } }) },
    ],
  });
  const out = collector();
  const code = await main({
    argv: ['--apply', ...contextsArgs(CONTEXTS)],
    deps: { http, log: out.log },
  });
  assert.equal(code, 1);
  assert.match(out.text(), /verificacion post-apply no coincide/);
  assert.equal(http.calls.filter((c) => c.method === 'PUT').length, 1, 'no retry writes');
});

test('main --apply exits 1 when GitHub rejects the PUT and never verifies', async () => {
  const http = mockHttp({
    protection: { status: 404, body: null },
    put: { status: 403, body: { message: 'Not authorized to administer' } },
  });
  const out = collector();
  const code = await main({
    argv: ['--apply', '--contexts', 'lint'],
    deps: { http, log: out.log },
  });
  assert.equal(code, 1);
  assert.match(out.text(), /HTTP 403: Not authorized to administer/);
  assert.equal(http.calls.filter((c) => c.method === 'GET').length, 1, 'no verification GET after a failed PUT');
});

test('main --apply refuses to write when no CI contexts could be enumerated', async () => {
  const http = mockHttp({
    protection: { status: 404, body: null },
    checkRuns: { status: 200, body: { check_runs: [{ name: 'Deploy pages' }] } },
  });
  const out = collector();
  const code = await main({ argv: ['--apply'], deps: { http, log: out.log } });
  assert.equal(code, 1);
  assert.deepEqual(http.mutations(), [], 'no PUT without contexts');
  assert.match(out.text(), /aborta sin escribir/);
});

test('main --apply reports an empty context list from --contexts as a refusal', async () => {
  const http = mockHttp({ protection: { status: 404, body: null } });
  const out = collector();
  const code = await main({ argv: ['--apply', '--contexts', '   '], deps: { http, log: out.log } });
  assert.equal(code, 1);
  assert.deepEqual(http.mutations(), []);
  assert.match(out.text(), /no se pudo enumerar ningun status check/);
});

test('main --help exits 0 without any HTTP call', async () => {
  const http = mockHttp();
  const out = collector();
  const code = await main({ argv: ['--help'], deps: { http, log: out.log } });
  assert.equal(code, 0);
  assert.deepEqual(http.calls, []);
  assert.match(out.text(), /Uso: node scripts\/apply-branch-protection\.mjs/);
});

test('main reports a bad CLI flag and exits 1 without any HTTP call', async () => {
  const http = mockHttp();
  const out = collector();
  const code = await main({ argv: ['--force-now'], deps: { http, log: out.log } });
  assert.equal(code, 1);
  assert.deepEqual(http.calls, []);
  assert.match(out.text(), /Argumento no reconocido/);
});
