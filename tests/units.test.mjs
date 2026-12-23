import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { commitLogin, lookupRefs, runGh, searchPullRequests, searchQualifier, searchRepoPullRequests } from '../lib/collect/github.mjs';
import { createResolver, parseGithubRemote } from '../lib/collect/resolve.mjs';
import { readTranscript } from '../lib/collect/sessions.mjs';
import { loadConfig, normalizeConfig } from '../lib/config.mjs';
import { planTable } from '../lib/table.mjs';
import { billableHours, buildRange, estimate, extractRefs, keyFor } from '../lib/estimate.mjs';
import { isDate, splitAtMidnight, zonedMidnight } from '../lib/time.mjs';
import { at, config, fakeGh, issue, pr, sandbox } from './lib/fixtures.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

describe('time', () => {
  it('finds local midnight across a DST change', () => {
    assert.equal(new Date(zonedMidnight('2026-11-01', 'America/New_York')).toISOString(), '2026-11-01T04:00:00.000Z');
    assert.equal(new Date(zonedMidnight('2026-11-02', 'America/New_York')).toISOString(), '2026-11-02T05:00:00.000Z');
    assert.equal(new Date(zonedMidnight('2026-10-14', 'America/Phoenix')).toISOString(), '2026-10-14T07:00:00.000Z');
  });

  it('splits an interval at local midnight', () => {
    const start = Date.parse('2026-10-15T06:52:00Z');
    const end = Date.parse('2026-10-15T07:02:00Z');
    assert.deepEqual(splitAtMidnight(start, end, 'America/Phoenix'), [
      { start, end: Date.parse('2026-10-15T07:00:00Z'), date: '2026-10-14' },
      { start: Date.parse('2026-10-15T07:00:00Z'), end, date: '2026-10-15' },
    ]);
    assert.deepEqual(splitAtMidnight(start, end, 'UTC'), [{ start, end, date: '2026-10-15' }]);
  });

  it('accepts only real calendar dates', () => {
    assert.equal(isDate('2026-10-31'), true);
    assert.equal(isDate('2026-02-30'), false);
    assert.equal(isDate('2026-1-01'), false);
    assert.equal(isDate(undefined), false);
  });
});

describe('config', () => {
  it('fills defaults and keeps the configured timezone', () => {
    const result = normalizeConfig({ authors: ['mikebronner'], timezone: 'America/Phoenix' });
    assert.equal(result.human_minutes_per_ai_hour, 20);
    assert.equal(result.idle_gap_minutes, 15);
    assert.equal(result.rounding_step_hours, 0.016666666666666666);
    assert.equal(result.timezone, 'America/Phoenix');
  });

  it('falls back to the system timezone', () => {
    assert.equal(normalizeConfig({ authors: ['a'] }).timezone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  for (const [name, raw] of [
    ['a non-object', []],
    ['a zero ratio', { authors: ['a'], human_minutes_per_ai_hour: 0 }],
    ['a negative idle gap', { authors: ['a'], idle_gap_minutes: -1 }],
    ['an idle gap over a day', { authors: ['a'], idle_gap_minutes: 1441 }],
    ['a string rounding step', { authors: ['a'], rounding_step_hours: '0.25' }],
    ['a rounding step of a fraction of a second', { authors: ['a'], rounding_step_hours: 0.0000001 }],
    ['a zero rounding step', { authors: ['a'], rounding_step_hours: 0 }],
    ['a rounding step of 90 seconds', { authors: ['a'], rounding_step_hours: 0.025 }],
    ['a rounding step of 30 seconds', { authors: ['a'], rounding_step_hours: 0.5 / 60 }],
    ['a rounding step of one minute typed to four places', { authors: ['a'], rounding_step_hours: 0.0167 }],
    ['a negative rounding step', { authors: ['a'], rounding_step_hours: -0.25 }],
    ['a null rounding step', { authors: ['a'], rounding_step_hours: null }],
    ['no authors', { authors: [] }],
    ['a missing author list', {}],
    ['a malformed login', { authors: ['bad login'] }],
    ['an unknown timezone', { authors: ['a'], timezone: 'Mars/Olympus' }],
  ]) {
    it(`refuses ${name}`, () => assert.throws(() => normalizeConfig(raw), /^Error: config:/));
  }

  it('accepts a rounding step of whole minutes', () => {
    for (const step of [0.016666666666666666, 0.1, 0.25, 7 / 60, 31 / 60, 1]) {
      assert.equal(normalizeConfig({ authors: ['a'], rounding_step_hours: step }).rounding_step_hours, step);
    }
  });

  it('names the reason and a working value for one minute and for 15 minutes when it refuses a rounding step', () => {
    for (const step of [0, 0.025, -0.25]) {
      assert.throws(() => normalizeConfig({ authors: ['a'], rounding_step_hours: step }), (error) => {
        assert.match(error.message, new RegExp(`^config: rounding_step_hours must be a whole number of minutes, at least one, because FreshBooks drops the seconds of a duration; got ${step}\\.`));
        assert.match(error.message, /bin\/configure\.sh --rounding-step-hours 0\.016666666666666666 for one minute, or 0\.25 for 15 minutes$/);
        return true;
      });
    }
  });

  it('refuses a stored rounding step of 0 or of part of a minute when it loads the file', () => {
    const box = sandbox();
    try {
      for (const step of [0, 0.025]) {
        const path = join(box.root, `step-${step}.json`);
        writeFileSync(path, JSON.stringify({ authors: ['a'], rounding_step_hours: step }));
        assert.throws(() => loadConfig(path), /rounding_step_hours must be a whole number of minutes.*bin\/configure\.sh --rounding-step-hours/);
      }
    } finally {
      box.cleanup();
    }
  });

  it('refuses a missing or malformed file', () => {
    const box = sandbox();
    try {
      assert.throws(() => loadConfig(join(box.root, 'none.json')), /cannot read/);
      writeFileSync(join(box.root, 'bad.json'), '{');
      assert.throws(() => loadConfig(join(box.root, 'bad.json')), /not valid JSON/);
    } finally {
      box.cleanup();
    }
  });
});

describe('hours', () => {
  it('rounds billable hours up to the step, exactly on a boundary', () => {
    const c = config();
    assert.equal(billableHours(45 * 60000, c), 0.25);
    assert.equal(billableHours(45 * 60000 + 1, c), 0.5);
    assert.equal(billableHours(1000, c), 0.25);
    assert.equal(billableHours(0, c), 0);
    assert.equal(billableHours(60 * 60000, config({ human_minutes_per_ai_hour: 60, rounding_step_hours: 0.1 })), 1);
  });

  it('rounds billable hours up to the next whole minute when the step is one minute', () => {
    const c = config({ human_minutes_per_ai_hour: 15, rounding_step_hours: 0.016666666666666666 });
    assert.equal(normalizeConfig(c).rounding_step_hours, 1 / 60);
    assert.equal(billableHours(60 * 60000, c), 0.25);
    assert.equal(Math.round(billableHours(44 * 60000, c) * 3600), 660);
    assert.equal(Math.round(billableHours(45 * 60000 + 4000, c) * 3600), 720);
    assert.equal(Math.round(billableHours(1000, c) * 3600), 60);
    assert.equal(billableHours(0, c), 0);
    for (const step of [1 / 60, 0.1, 0.25]) {
      for (const ms of [1000, 61000, 2701000, 4079000]) {
        const seconds = billableHours(ms, config({ rounding_step_hours: step })) * 3600;
        assert.ok(Math.abs(seconds - Math.round(seconds)) < 1e-6 && Math.round(seconds) % 60 === 0, `${seconds} s at step ${step}`);
      }
    }
  });

  it('keys PR, issue and branch lines in stable forms', () => {
    assert.equal(keyFor({ repo: 'o/r', date: '2026-10-14', kind: 'pr', pr: 123, issue: 7 }), 'o/r#123:2026-10-14');
    assert.equal(keyFor({ repo: 'o/r', date: '2026-10-14', kind: 'issue', pr: null, issue: 7 }), 'o/r#7:2026-10-14');
    assert.equal(keyFor({ repo: 'o/r', date: '2026-10-14', kind: 'general', pr: null, issue: null }), 'o/r:2026-10-14');
  });
});

describe('refs', () => {
  it('finds URL, qualified and bare references in text order', () => {
    assert.deepEqual(extractRefs('see https://github.com/o/r/pull/5, then o/s#6 and #7 (#8)'), [
      { repo: 'o/r', number: 5 }, { repo: 'o/s', number: 6 }, { repo: null, number: 7 }, { repo: null, number: 8 },
    ]);
  });

  it('ignores HTML entities, anchors, headings and pasted-image markers', () => {
    assert.deepEqual(extractRefs('it&#39;s page#2 ## 3 and #12x [Image #4]'), []);
  });
});

describe('github', () => {
  it('turns a bot login into an app search qualifier', () => {
    assert.equal(searchQualifier('dr-john-h-watson[bot]'), 'author:app/dr-john-h-watson');
    assert.equal(searchQualifier('mikebronner'), 'author:mikebronner');
  });

  const page = (nodes, next = null, issueCount = nodes.length) => ({
    data: { search: { issueCount, pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes } },
  });

  it('pages through search results and merges authors', () => {
    const calls = [];
    const gh = (_q, vars) => {
      calls.push(vars);
      if (vars.q.includes('app/x') ) return page([pr({ number: 2 })]);
      return vars.after ? page([pr({ number: 2 })]) : page([pr({ number: 1, linkedIssue: { number: 9, title: 'T' } })], 'c1');
    };
    const prs = searchPullRequests({ authors: ['me', 'x[bot]'], from: '2026-10-01', to: '2026-10-31' }, gh);
    assert.deepEqual(prs.map((p) => [p.repo, p.number, p.linkedIssue?.number ?? null]), [['acme/widgets', 1, 9], ['acme/widgets', 2, null]]);
    assert.deepEqual(calls.map((c) => c.after ?? null), [null, 'c1', null]);
  });

  it('refuses a result above the search limit', () => {
    assert.throws(() => searchPullRequests({ authors: ['me'], from: '2026-01-01', to: '2026-12-31' }, () => page([], null, 1001)), /search limit/);
  });

  it('looks up references as PRs or issues and skips unknown numbers', () => {
    const gh = () => ({ data: { repository: { n5: pr({ number: 5, title: 'P' }), n6: issue(6, 'I'), n7: null } } });
    const found = lookupRefs(new Map([['Acme/Widgets', new Set([5, 6, 7])]]), gh);
    assert.equal(found.get('acme/widgets#5').type, 'pr');
    assert.equal(found.get('acme/widgets#6').type, 'issue');
    assert.equal(found.has('acme/widgets#7'), false);
  });
});

describe('repo resolution', () => {
  it('parses GitHub remotes in each form', () => {
    assert.equal(parseGithubRemote('git@github.com:acme/widgets.git'), 'acme/widgets');
    assert.equal(parseGithubRemote('https://github.com/acme/widgets'), 'acme/widgets');
    assert.equal(parseGithubRemote('ssh://git@github.com/acme/wid.gets.git/'), 'acme/wid.gets');
    assert.equal(parseGithubRemote('git@gitlab.com:acme/widgets.git'), null);
  });

  it('follows a remote that is a local clone path', () => {
    const remotes = { [ROOT]: '/', '/': 'https://github.com/acme/widgets.git' };
    const resolve = createResolver({ projectsDir: ROOT, git: (cwd) => remotes[cwd] ?? null });
    assert.equal(resolve(ROOT, null), 'acme/widgets');
  });

  it('matches a vanished path by a unique repo name, and refuses an ambiguous one', () => {
    const resolve = createResolver({ projectsDir: ROOT, knownRepos: ['acme/widgets', 'acme/tools', 'other/tools'], git: () => null });
    assert.equal(resolve('/gone/worktrees/Widgets/fix', null), 'acme/widgets');
    assert.equal(resolve('/gone/tools/fix', null), null);
  });

  it('falls back to a PR head branch found in only one repo', () => {
    const branchIndex = new Map([['fix-a', new Set(['acme/widgets'])], ['main-ish', new Set(['acme/widgets', 'acme/tools'])]]);
    const resolve = createResolver({ projectsDir: ROOT, branchIndex, git: () => null });
    assert.equal(resolve('/gone/x', 'fix-a'), 'acme/widgets');
    assert.equal(resolve('/gone/x', 'main-ish'), null);
  });

  it('returns GitHub casing for a remote that differs only in case', () => {
    const resolve = createResolver({ projectsDir: ROOT, knownRepos: ['Acme/Widgets'], git: () => 'git@github.com:acme/widgets.git' });
    assert.equal(resolve(ROOT, null), 'Acme/Widgets');
  });
});

describe('launchers', () => {
  for (const script of ['repos.sh', 'estimate.sh']) {
    it(`${script} refuses bad arguments with usage`, () => {
      const result = spawnSync('bash', [join(ROOT, 'bin', script), '--from', '2026-10-31', '--to', '2026-10-01'], { encoding: 'utf8' });
      assert.equal(result.status, 2);
      assert.match(result.stderr, /--from must not be after --to\nusage:/);
    });
  }

  it('estimate.sh refuses an unknown format', () => {
    const result = spawnSync('bash', [join(ROOT, 'bin', 'estimate.sh'), '--from', '2026-10-01', '--to', '2026-10-31', '--format', 'csv'], { encoding: 'utf8' });
    assert.equal(result.status, 2);
  });
});

describe('gh runner', () => {
  it('retries a reply that is not JSON, then fails closed', () => {
    let calls = 0;
    const flaky = () => (++calls < 3 ? null : { data: { ok: true } });
    assert.deepEqual(runGh('q', {}, flaky).data, { ok: true });
    assert.equal(calls, 3);
    assert.throws(() => runGh('q', {}, () => null), /no JSON after 3 attempts/);
    assert.throws(() => runGh('q', {}, () => ({ errors: [{ message: 'bad' }] })), /bad/);
  });
});

describe('branch matching', () => {
  it('picks the PR on a reused branch that was open at the time', () => {
    const c = config();
    const range = buildRange('2026-10-01', '2026-10-31', c.timezone);
    const prOn = (number, createdAt, closedAt) => ({
      repo: 'acme/widgets', number, title: `PR ${number}`, url: null, headRefName: 'fix', linkedIssue: null,
      createdAt: Date.parse(createdAt), closedAt: closedAt && Date.parse(closedAt), updatedAt: 0, commits: [], commitCount: 0,
    });
    const agent = (day) => ({
      key: day, sessionId: day, agentId: 'main', prompts: [],
      points: [`${day} 10:00:00`, `${day} 10:05:00`].map((t) => ({ t: Date.parse(at(t)), cwd: '/x', branch: 'fix' })),
    });
    const result = estimate({
      agents: [agent('2026-10-03'), agent('2026-10-12'), agent('2026-10-25')],
      prs: [prOn(2, '2026-10-10T00:00:00Z', null), prOn(1, '2026-10-01T00:00:00Z', '2026-10-05T00:00:00Z')],
      resolveRepo: () => 'acme/widgets', lookupRefs: () => new Map(), config: c, range,
    });
    assert.deepEqual(result.repos[0].lines.map((l) => [l.date, l.pr]), [['2026-10-03', 1], ['2026-10-12', 2], ['2026-10-25', 2]]);
  });
});

describe('transcript reading', () => {
  it('keeps prompts but drops meta lines and system reminders', async () => {
    const box = sandbox();
    try {
      const path = join(box.root, 's.jsonl');
      const line = (fields) => JSON.stringify({ timestamp: '2026-10-14T17:00:00Z', cwd: '/x', sessionId: 's', ...fields });
      writeFileSync(path, [
        line({ type: 'user', uuid: 'a', isMeta: true, message: { content: 'skill text #5' } }),
        line({ type: 'user', uuid: 'b', message: { content: [{ type: 'text', text: '<system-reminder>#6</system-reminder> fix #7' }, { type: 'tool_result', content: '#8' }] } }),
        line({ type: 'summary', uuid: 'c' }),
        line({ type: 'user', uuid: 'd', message: { content: '<system-reminder>#10</system-reminder> and #11' } }),
      ].join('\n'));
      const [agent] = await readTranscript(path);
      assert.deepEqual(agent.prompts.flatMap(extractRefs).map((r) => r.number), [7, 11]);
      assert.equal(agent.points.length, 3);
    } finally {
      box.cleanup();
    }
  });
});

describe('git fallback', () => {
  it('warns when a PR has more commits than were read', () => {
    const c = config();
    const result = estimate({
      agents: [], resolveRepo: () => null, lookupRefs: () => new Map(), config: c,
      range: buildRange('2026-10-01', '2026-10-31', c.timezone),
      prs: [{ repo: 'acme/widgets', number: 5, title: 'Big', url: null, headRefName: 'big', linkedIssue: null, createdAt: 0, closedAt: null, updatedAt: 0, commits: [Date.parse(at('2026-10-02 10:00:00'))], commitCount: 150, authored: [{ t: Date.parse(at('2026-10-02 10:00:00')), login: 'mikebronner' }] }],
    });
    assert.deepEqual(result.warnings, ['acme/widgets#5: only the first 1 of 150 commits were read']);
    assert.equal(result.repos[0].lines[0].source, 'git');
  });
});

describe('issue to PR join', () => {
  it('does not join a local issue to a PR that closes a same-numbered issue elsewhere', () => {
    const c = config();
    const prOther = {
      repo: 'acme/widgets', number: 3, title: 'Sweep', url: null, headRefName: 'sweep', createdAt: 0, closedAt: null, updatedAt: 0,
      linkedIssue: { number: 9, title: 'Upstream', repo: 'acme/tracker' }, commits: [], commitCount: 0,
    };
    const agent = {
      key: 'a', sessionId: 'a', agentId: 'main', prompts: ['Fix #9'],
      points: ['2026-10-02 10:00:00', '2026-10-02 10:05:00'].map((t) => ({ t: Date.parse(at(t)), cwd: '/x', branch: 'main' })),
    };
    const result = estimate({
      agents: [agent], prs: [prOther], resolveRepo: () => 'acme/widgets', config: c,
      range: buildRange('2026-10-01', '2026-10-31', c.timezone),
      lookupRefs: () => new Map([['acme/widgets#9', { type: 'issue', repo: 'acme/widgets', number: 9, title: 'Local', url: null, updatedAt: Date.parse('2026-10-02T00:00:00Z') }]]),
    });
    assert.deepEqual(result.repos[0].lines.map((l) => [l.kind, l.issue, l.label]), [['issue', 9, 'Issue #9: Local']]);
  });
});

describe('resolution guards', () => {
  it('leaves an existing non-git folder unattributed even when its name matches a repo', () => {
    const box = sandbox();
    try {
      const notes = join(box.root, 'notes', 'api');
      mkdirSync(notes, { recursive: true });
      const resolve = createResolver({ projectsDir: box.root, knownRepos: ['acme/api'], git: () => null });
      assert.equal(resolve(notes, null), null);
      assert.equal(resolve(join(box.root, 'gone', 'api'), null), 'acme/api');
    } finally {
      box.cleanup();
    }
  });

  it('follows a scratchpad to its session, but not through . or ..', () => {
    const box = sandbox();
    try {
      const id = '11111111-2222-3333-4444-555555555555';
      const projects = join(box.root, 'projects');
      mkdirSync(join(projects, 'proj'), { recursive: true });
      writeFileSync(join(projects, 'proj', `${id}.jsonl`), JSON.stringify({ cwd: ROOT }));
      writeFileSync(join(box.root, `${id}.jsonl`), JSON.stringify({ cwd: ROOT }));
      writeFileSync(join(projects, `${id}.jsonl`), JSON.stringify({ cwd: ROOT }));
      const resolve = createResolver({ projectsDir: projects, git: (cwd) => (cwd === ROOT ? 'git@github.com:acme/widgets.git' : null) });
      assert.equal(resolve(`/gone/claude-503/proj/${id}/scratchpad`, null), 'acme/widgets');
      assert.equal(resolve(`/gone/claude-503/../${id}/scratchpad`, null), null);
      assert.equal(resolve(`/gone/claude-503/./${id}/scratchpad`, null), null);
    } finally {
      box.cleanup();
    }
  });

  it('writes keys in one case whatever the remote spelling', () => {
    assert.equal(keyFor({ repo: 'CrossBibleInc/CrossBible', date: '2026-10-14', kind: 'general' }), 'crossbibleinc/crossbible:2026-10-14');
    assert.equal(keyFor({ repo: 'Acme/Widgets', date: '2026-10-14', kind: 'pr', pr: 5 }), 'acme/widgets#5:2026-10-14');
  });
});

describe('context of a gap', () => {
  const c = config();
  const range = buildRange('2026-10-01', '2026-10-31', c.timezone);
  const point = (time, cwd, branch) => ({ t: Date.parse(at(`2026-10-14 ${time}`)), cwd, branch });
  const prOn = (repo, number, branch) => ({
    repo, number, title: `PR ${number}`, url: null, headRefName: branch, linkedIssue: null,
    createdAt: 0, closedAt: null, updatedAt: 0, commits: [], commitCount: 0,
  });
  const run = (points, prs) => estimate({
    agents: [{ key: 'a', sessionId: 'a', agentId: 'main', prompts: [], points }],
    prs, resolveRepo: (cwd) => ({ '/r1': 'acme/one', '/r2': 'acme/two' })[cwd], lookupRefs: () => new Map(), config: c, range,
  }).repos.flatMap((r) => r.lines.map((l) => [l.repo, l.pr, l.active_seconds]));

  it('gives a gap to the branch of its earlier message', () => {
    const points = [point('10:00:00', '/r1', 'b1'), point('10:05:00', '/r1', 'b1'), point('10:10:00', '/r1', 'b2'), point('10:20:00', '/r1', 'b2')];
    assert.deepEqual(run(points, [prOn('acme/one', 1, 'b1'), prOn('acme/one', 2, 'b2')]), [['acme/one', 1, 600], ['acme/one', 2, 600]]);
  });

  it('gives a gap to the repo of its earlier message', () => {
    const points = [point('10:00:00', '/r1', 'b1'), point('10:05:00', '/r1', 'b1'), point('10:10:00', '/r2', 'b2'), point('10:20:00', '/r2', 'b2')];
    assert.deepEqual(run(points, [prOn('acme/one', 1, 'b1'), prOn('acme/two', 2, 'b2')]), [['acme/one', 1, 600], ['acme/two', 2, 600]]);
  });
});

describe('attribution of session time that matches no PR', () => {
  const c = config({ authors: ['mikebronner', 'dr-john-h-watson[bot]'] });
  const range = buildRange('2026-10-01', '2026-10-31', c.timezone);
  const ms = (local) => Date.parse(at(local));
  const agent = (id, times, branch = 'main', cwd = '/r1') => ({ key: id, sessionId: id, agentId: 'main', prompts: [], points: times.map((t) => ({ t: ms(t), cwd, branch })) });
  const prOn = (number, branch, authored = [], repo = 'acme/one') => ({
    repo, number, title: `PR ${number}`, url: null, headRefName: branch, linkedIssue: null, createdAt: 0, closedAt: null, updatedAt: 0,
    commits: authored.map((a) => a.t), commitCount: authored.length, authored,
  });
  const commit = (local, login = 'mikebronner') => ({ t: ms(local), login });
  const run = (agents, prs, found = prs) => {
    const asked = [];
    const result = estimate({
      agents, prs, config: c, range, lookupRefs: () => new Map(),
      resolveRepo: (cwd) => ({ '/r1': 'acme/one', '/r2': 'acme/two' })[cwd],
      lookupCommits: (repos) => {
        asked.push(repos);
        return found;
      },
    });
    return { asked, lines: result.repos.flatMap((r) => r.lines.map((l) => [l.date, l.kind, l.pr, l.active_seconds, l.former, l.label])) };
  };
  const work = (date) => agent(`w-${date}`, [`${date} 10:00:00`, `${date} 10:10:00`]);
  const owned = (date) => agent(`o-${date}`, [`${date} 08:00:00`, `${date} 08:10:00`], 'b1');

  it('gives the time to the PR that holds a billable commit made during it, before the PR of that day', () => {
    const { asked, lines } = run([owned('2026-10-14'), work('2026-10-14')], [prOn(1, 'b1')], [prOn(2, 'b2', [commit('2026-10-14 10:20:00')])]);
    assert.deepEqual(asked, [['acme/one']]);
    assert.deepEqual(lines, [
      ['2026-10-14', 'pr', 1, 600, null, 'PR #1: PR 1'],
      ['2026-10-14', 'pr', 2, 600, 'primary', 'PR #2: PR 2'],
    ]);
  });

  it('counts a commit up to one idle gap after the work, but not a moment later, and not by another author', () => {
    const with2 = (authored) => run([owned('2026-10-14'), work('2026-10-14')], [prOn(1, 'b1')], [prOn(2, 'b2', [authored])]).lines.map((l) => [l[2], l[3]]);
    assert.deepEqual(with2(commit('2026-10-14 10:25:00')), [[1, 600], [2, 600]]);
    assert.deepEqual(with2(commit('2026-10-14 10:00:00')), [[1, 600], [2, 600]]);
    assert.deepEqual(with2(commit('2026-10-14 10:25:01')), [[1, 1200]]);
    assert.deepEqual(with2(commit('2026-10-14 09:59:59')), [[1, 1200]]);
    assert.deepEqual(with2(commit('2026-10-14 10:05:00', 'someone')), [[1, 1200]]);
    assert.deepEqual(with2(commit('2026-10-14 10:05:00', 'Dr-John-H-Watson[bot]')), [[1, 600], [2, 600]]);
  });

  it('gives a PR that takes session time through its commits no git-fallback time for the same work', () => {
    const two = prOn(2, 'b2', [commit('2026-10-14 10:20:00')]);
    const { lines } = run([work('2026-10-14')], [two], [two]);
    assert.deepEqual(lines.map((l) => [l[2], l[3]]), [[2, 600]]);
  });

  it('counts a commit with no login on a PR of the authors as theirs, and bills its minutes once', () => {
    const two = prOn(2, 'b2', [commit('2026-10-14 10:20:00', null)]);
    const { lines } = run([owned('2026-10-14'), work('2026-10-14')], [prOn(1, 'b1'), two], [two]);
    assert.deepEqual(lines.map((l) => [l[2], l[3], l[4]]), [[1, 600, null], [2, 600, 'primary']]);
  });

  it('ignores a commit with no login on a PR that only the commit lookup found', () => {
    const { lines } = run([owned('2026-10-14'), work('2026-10-14')], [prOn(1, 'b1')], [prOn(2, 'b2', [commit('2026-10-14 10:20:00', null)])]);
    assert.deepEqual(lines.map((l) => [l[2], l[3]]), [[1, 1200]]);
  });

  it('keeps git-fallback time for the commits of a PR that the matched work does not explain', () => {
    const two = prOn(2, 'b2', [commit('2026-10-14 10:20:00'), commit('2026-10-14 14:00:00'), commit('2026-10-16 12:00:00')]);
    const result = estimate({
      agents: [work('2026-10-14')], prs: [two], config: c, range, lookupRefs: () => new Map(), resolveRepo: () => 'acme/one', lookupCommits: () => [two],
    });
    assert.deepEqual(result.repos[0].lines.map((l) => [l.date, l.pr, l.active_seconds, l.key, l.source]), [
      ['2026-10-14', 2, 1500, 'acme/one#2:2026-10-14', 'session'],
      ['2026-10-16', 2, 900, 'acme/one#2:2026-10-16', 'git'],
    ]);
  });

  it('gives no git time to a commit up to one idle gap after a run of unmatched work, and starts the next one after the run', () => {
    const after = (local) => run([owned('2026-10-14'), work('2026-10-14')], [prOn(1, 'b1'), prOn(3, 'b3', [commit(local)])], []).lines.map((l) => [l[2], l[3]]);
    assert.deepEqual(after('2026-10-14 10:25:00'), [[1, 1200]]);
    assert.deepEqual(after('2026-10-14 10:25:01'), [[1, 600], [3, 1500]]);
  });

  it('keeps a PR that takes session time through its branch free of git-fallback time on every day', () => {
    const one = prOn(1, 'b1', [commit('2026-10-16 12:00:00')]);
    const { lines } = run([owned('2026-10-14')], [one], []);
    assert.deepEqual(lines.map((l) => [l[0], l[2], l[3]]), [['2026-10-14', 1, 600]]);
  });

  it('keeps a PR that takes session time through a reference in a prompt free of git-fallback time on every day', () => {
    const five = { ...prOn(5, 'b5', [commit('2026-10-16 12:00:00')]), type: 'pr', updatedAt: ms('2026-10-14 12:00:00') };
    const named = { ...work('2026-10-14'), prompts: ['finish #5'] };
    const result = estimate({
      agents: [named], prs: [five], config: c, range, resolveRepo: () => 'acme/one', lookupCommits: () => [],
      lookupRefs: () => new Map([['acme/one#5', five]]),
    });
    assert.deepEqual(result.repos[0].lines.map((l) => [l.date, l.pr, l.active_seconds, l.source]), [['2026-10-14', 5, 600, 'session']]);
  });

  it('warns when the lookup read only part of the commits of a PR', () => {
    const big = { ...prOn(2, 'b2', [commit('2026-10-14 10:05:00')]), commitCount: 150 };
    const result = estimate({
      agents: [work('2026-10-14')], prs: [], config: c, range, lookupRefs: () => new Map(), resolveRepo: () => 'acme/one', lookupCommits: () => [big],
    });
    assert.deepEqual(result.warnings, ['acme/one#2: only the first 1 of 150 commits were read when looking up who made unmatched work']);
  });

  it('reads one run of work as a whole, so a commit after its last message covers its first', () => {
    const run3 = agent('w3', ['2026-10-14 10:00:00', '2026-10-14 10:10:00', '2026-10-14 10:20:00']);
    const { lines } = run([owned('2026-10-14'), run3], [prOn(1, 'b1')], [prOn(2, 'b2', [commit('2026-10-14 10:30:00')])]);
    assert.deepEqual(lines.map((l) => [l[2], l[3]]), [[1, 600], [2, 1200]]);
  });

  it('splits the time by commit share when several PRs hold commits made during it', () => {
    const found = [prOn(2, 'b2', [commit('2026-10-14 10:01:00')]), prOn(3, 'b3', [commit('2026-10-14 10:02:00', 'dr-john-h-watson[bot]'), commit('2026-10-14 10:03:00'), commit('2026-10-14 10:04:00')])];
    const { lines } = run([work('2026-10-14')], [], found);
    assert.deepEqual(lines.map((l) => [l[2], l[3], l[4]]), [[2, 150, 'shared'], [3, 450, 'primary']]);
  });

  it('marks a line that took over former time as primary, bills it whole, and prints only the fields the plan reads', () => {
    const exact = config({ authors: ['mikebronner'], rounding_step_hours: 1 / 60 });
    const result = estimate({
      agents: [owned('2026-10-14'), work('2026-10-14')], prs: [prOn(1, 'b1')], config: exact, range, lookupRefs: () => new Map(),
      resolveRepo: () => 'acme/one', lookupCommits: () => [],
    });
    assert.deepEqual(result.repos[0].lines.map((l) => [l.former, Math.round(l.billable_hours * 3600)]), [['primary', 420]]);
    assert.equal(Math.round(result.repos[0].billable_hours * 3600), 420);
    assert.deepEqual(Object.keys(result.repos[0].lines[0]).sort(), [
      'active_seconds', 'ai_hours', 'billable_hours', 'date', 'first_work', 'former', 'issue', 'issue_repo', 'key', 'kind', 'label', 'pr', 'repo', 'source', 'url',
    ]);
    const plain = run([owned('2026-10-14')], [prOn(1, 'b1')]);
    assert.deepEqual(plain.lines.map((l) => l[4]), [null]);
  });

  it('totals the billable hours of a repo in whole seconds', () => {
    const exact = config({ authors: ['mikebronner'], human_minutes_per_ai_hour: 60, rounding_step_hours: 1 / 60 });
    const result = estimate({
      agents: [
        agent('a', ['2026-10-14 10:00:00', '2026-10-14 10:00:03'], 'b1'),
        agent('b', ['2026-10-14 11:00:00', '2026-10-14 11:00:48'], 'b2'),
        agent('c', ['2026-10-14 12:00:00', '2026-10-14 12:02:30'], 'b3'),
      ],
      prs: [prOn(1, 'b1'), prOn(2, 'b2'), prOn(3, 'b3')], config: exact, range, lookupRefs: () => new Map(), resolveRepo: () => 'acme/one', lookupCommits: () => [],
    });
    const lines = result.repos[0].lines.map((l) => l.billable_hours);
    assert.deepEqual(lines.map((h) => h * 3600), [60, 60, 180]);
    assert.notEqual(lines.reduce((sum, h) => sum + h, 0) * 3600, 300);
    assert.equal(result.repos[0].billable_hours * 3600, 300);
  });

  it('falls back to the PR of that day when GitHub finds no commit', () => {
    const { lines } = run([owned('2026-10-13'), owned('2026-10-14'), work('2026-10-14')], [prOn(1, 'b1'), prOn(9, 'b9', [commit('2026-10-15 12:00:00')])], []);
    assert.deepEqual(lines.filter((l) => l[0] === '2026-10-14').map((l) => [l[2], l[3], l[4]]), [[1, 1200, 'primary']]);
  });

  it('falls back to the nearest PR in the range when no PR has work that day, the busier one on a tie', () => {
    const prs = [prOn(1, 'b1'), prOn(4, 'b4', [commit('2026-10-18 09:00:00')])];
    const { lines } = run([owned('2026-10-11'), work('2026-10-14'), work('2026-10-20')], prs, []);
    const of = (date) => lines.filter((l) => l[0] === date).map((l) => [l[2], l[4]]);
    assert.deepEqual(of('2026-10-14'), [[1, 'primary']]);
    assert.deepEqual(of('2026-10-20'), [[4, 'primary']]);
    const tie = run([owned('2026-10-12'), agent('o2', ['2026-10-16 08:00:00', '2026-10-16 08:14:00'], 'b4'), work('2026-10-14')], [prOn(1, 'b1'), prOn(4, 'b4')], []).lines;
    assert.deepEqual(tie.filter((l) => l[0] === '2026-10-14').map((l) => l[2]), [4]);
  });

  it('keeps a branch line only in a repo with no PR in the range, labelled with its branches', () => {
    const { lines } = run([work('2026-10-14'), agent('x', ['2026-10-14 12:00:00', '2026-10-14 12:05:00'], 'feature/x'), agent('n', ['2026-10-15 12:00:00', '2026-10-15 12:05:00'], null)], [prOn(1, 'b1', [], 'acme/two')], []);
    assert.deepEqual(lines, [
      ['2026-10-14', 'general', null, 900, null, 'Work on branches feature/x, main'],
      ['2026-10-15', 'general', null, 300, null, 'Work on acme/one'],
    ]);
    const one = run([work('2026-10-14')], [], []).lines;
    assert.deepEqual(one.map((l) => l[5]), ['Work on branch main']);
  });

  it('asks GitHub only when time is left unmatched, and only for those repos', () => {
    assert.deepEqual(run([owned('2026-10-14')], [prOn(1, 'b1')]).asked, []);
    assert.deepEqual(run([owned('2026-10-14'), agent('w2', ['2026-10-14 10:00:00', '2026-10-14 10:10:00'], 'main', '/r2')], [prOn(1, 'b1')], []).asked, [['acme/two']]);
  });

  it('reads a commit login from the user, or from a GitHub noreply address of a bot', () => {
    assert.equal(commitLogin({ user: { login: 'mikebronner' }, email: 'x@y.z' }), 'mikebronner');
    assert.equal(commitLogin({ user: null, email: '1234+dr-john-h-watson[bot]@users.noreply.github.com' }), 'dr-john-h-watson[bot]');
    assert.equal(commitLogin({ user: null, email: 'mike@genealabs.com' }), null);
    assert.equal(commitLogin(null), null);
  });

  it('searches the PRs of each repo, with the commit authors', () => {
    const gh = fakeGh({ prs: [
      pr({ number: 1, commits: [{ t: '2026-10-14 10:00:00', login: null, email: '9+dr-john-h-watson[bot]@users.noreply.github.com' }] }),
      pr({ repo: 'acme/other', number: 2 }),
    ] });
    const found = searchRepoPullRequests({ repos: ['acme/widgets'], from: '2026-10-01', to: '2026-10-31' }, gh);
    assert.equal(gh.calls[0].variables.q, 'is:pr repo:acme/widgets updated:>=2026-09-30 created:<=2026-11-01');
    assert.match(gh.calls[0].query, /author \{ email user \{ login \} \}/);
    assert.deepEqual(found.map((p) => [p.number, p.authored]), [[1, [{ t: Date.parse(at('2026-10-14 10:00:00')), login: 'dr-john-h-watson[bot]' }]]]);
  });
});

describe('git-fallback time beside session time', () => {
  const c = config();
  const range = buildRange('2026-10-01', '2026-10-31', c.timezone);
  const ms = (local) => Date.parse(at(local));
  const agent = (id, times, { branch = 'main', cwd = '/r1', prompts = [] } = {}) => ({
    key: id, sessionId: id, agentId: 'main', prompts, points: times.map((t) => ({ t: ms(t), cwd, branch })),
  });
  const prOn = (number, branch, times = []) => {
    const authored = times.map((c) => (typeof c === 'string' ? { t: ms(c), login: 'mikebronner' } : { t: ms(c.t), login: c.login }));
    return {
      repo: 'acme/one', number, title: `PR ${number}`, url: null, headRefName: branch, linkedIssue: null, createdAt: 0, closedAt: null, updatedAt: 0,
      commits: authored.map((a) => a.t), commitCount: authored.length, authored,
    };
  };
  const seven = { type: 'issue', number: 7, title: 'Issue 7', url: null, updatedAt: ms('2026-10-14 12:00:00') };
  const run = (agents, prs, found = prs, settings = c) => estimate({
    agents, prs, config: settings, range, lookupCommits: () => found,
    resolveRepo: (cwd) => ({ '/r1': 'acme/one', '/r2': 'acme/two' })[cwd],
    lookupRefs: () => new Map([['acme/one#7', seven]]),
  }).repos.flatMap((r) => r.lines.map((l) => [l.repo, l.date, l.pr ?? l.issue, l.active_seconds, l.source]));
  const work = agent('w', ['2026-10-14 10:00:00', '2026-10-14 10:10:00']);
  const afternoon = (options) => agent('a', ['2026-10-14 14:00:00', '2026-10-14 14:10:00', '2026-10-14 14:20:00', '2026-10-14 14:30:00'], options);
  const day = (time) => `2026-10-14 ${time}`;

  it('gives no git time to a commit made during session work that a named issue holds', () => {
    const two = prOn(2, 'b2', [day('10:20:00'), day('14:20:00')]);
    assert.deepEqual(run([work, afternoon({ prompts: ['fix #7'] })], [two]), [
      ['acme/one', '2026-10-14', 2, 600, 'session'],
      ['acme/one', '2026-10-14', 7, 1800, 'session'],
    ]);
  });

  it('gives no git time to a commit made during session work that another PR holds by its branch', () => {
    const two = prOn(2, 'b2', [day('10:20:00'), day('14:20:00')]);
    assert.deepEqual(run([work, afternoon({ branch: 'b1' })], [prOn(1, 'b1'), two], [two]), [
      ['acme/one', '2026-10-14', 2, 600, 'session'],
      ['acme/one', '2026-10-14', 1, 1800, 'session'],
    ]);
  });

  it('gives no git time to a PR with no session time for a commit made during session work of another line', () => {
    assert.deepEqual(run([afternoon({ branch: 'b1' })], [prOn(1, 'b1'), prOn(3, 'b3', [day('14:20:00')])]), [
      ['acme/one', '2026-10-14', 1, 1800, 'session'],
    ]);
  });

  it('gives no git time to a commit within one idle gap after session work that ended before the range, and bills nothing before the range', () => {
    const late = agent('late', ['2026-09-30 23:45:00', '2026-09-30 23:55:00']);
    assert.deepEqual(run([late], [prOn(2, 'b2', ['2026-10-01 00:05:00'])]), []);
    assert.deepEqual(run([late], [prOn(2, 'b2', ['2026-10-01 00:10:01'])]), [['acme/one', '2026-10-01', 2, 601, 'git']]);
  });

  it('keeps git time for a commit in one repo beside session work in another', () => {
    assert.deepEqual(run([afternoon({ cwd: '/r2' })], [prOn(3, 'b3', [day('14:20:00')])]), [
      ['acme/two', '2026-10-14', null, 1800, 'session'],
      ['acme/one', '2026-10-14', 3, 900, 'git'],
    ]);
  });

  it('gives no git time to a commit exactly at the start of session work, but bills one a second earlier', () => {
    const with3 = (time) => run([afternoon({ branch: 'b1' })], [prOn(1, 'b1'), prOn(3, 'b3', [day(time)])]);
    assert.deepEqual(with3('14:00:00'), [['acme/one', '2026-10-14', 1, 1800, 'session']]);
    assert.deepEqual(with3('13:59:59'), [['acme/one', '2026-10-14', 3, 900, 'git'], ['acme/one', '2026-10-14', 1, 1800, 'session']]);
  });

  it('gives git time only to commits by the authors in any letter case, or with no login, and none to another person', () => {
    const by = (login) => run([], [prOn(3, 'b3', [{ t: day('14:00:00'), login }])]);
    assert.deepEqual(by('someone'), []);
    assert.deepEqual(by('MikeBronner'), [['acme/one', '2026-10-14', 3, 900, 'git']]);
    assert.deepEqual(by(null), [['acme/one', '2026-10-14', 3, 900, 'git']]);
  });

  it('gives git time to a commit in lower case when the configured author is in mixed case', () => {
    const three = prOn(3, 'b3', [{ t: day('14:00:00'), login: 'mikebronner' }]);
    assert.deepEqual(run([], [three], [three], config({ authors: ['MikeBronner'] })), [['acme/one', '2026-10-14', 3, 900, 'git']]);
  });

  it('lets a commit by another person neither shorten nor extend the lead-in of an author', () => {
    const someone = (time) => ({ t: day(time), login: 'someone' });
    assert.deepEqual(run([], [prOn(3, 'b3', [someone('13:55:00'), day('14:00:00')])]), [['acme/one', '2026-10-14', 3, 900, 'git']]);
    assert.deepEqual(run([], [prOn(3, 'b3', [day('13:30:00'), someone('13:40:00'), day('13:50:00')])]), [['acme/one', '2026-10-14', 3, 1800, 'git']]);
  });

  it('marks a line session when session time reaches it after its git time', () => {
    assert.deepEqual(run([work], [prOn(4, 'b4', [day('14:00:00')])], []), [['acme/one', '2026-10-14', 4, 1500, 'session']]);
  });

  it('bills a commit shortly after one that session work explains only for the time between them', () => {
    assert.deepEqual(run([afternoon({ branch: 'b1' })], [prOn(1, 'b1'), prOn(3, 'b3', [day('14:44:00'), day('14:50:00')])]), [
      ['acme/one', '2026-10-14', 1, 1800, 'session'],
      ['acme/one', '2026-10-14', 3, 360, 'git'],
    ]);
  });
});

describe('plan table', () => {
  const update = (id, rate, from, to, extra = {}) => ({
    key: `acme/widgets#${id}:2026-10-14`, id, date: '2026-10-14', rate, via: 'ledger', hours: from / 3600, from: { duration: from }, to: { duration: to },
    time_entry: { note: `PR #${id}: Work`, client_id: 5, project_id: 40 }, ...extra,
  });
  const plan = (fields) => ({ business_id: 77, timezone: 'America/Phoenix', approval: 'abc', blocked: [], create: [], update: [], delete: [], totals: [], skip: [], kept: [], ...fields });
  const removal = (id, hours, service = { from: 9, to: 9 }) => ({ key: 'acme/widgets:2026-10-14', id, repo: 'acme/widgets', date: '2026-10-14', note: `PR #${id}: Work`, hours, into: 1, via: 'ledger', rate: 'hourly', service });

  it('shows the old and new hours of each duration change and sums them per rate', () => {
    const table = planTable(plan({ update: [update(1, 'hourly', 1800, 1080), update(2, 'hourly', 900, 1800), update(3, 'flat-rate', 3600, 2700)] }));
    assert.match(table, /\| 2026-10-14 \| PR #1: Work \| 0\.50 → 0\.30 \| hourly \| 1 \| ledger \| 5 \| 40 \| unchanged \| unchanged \|/);
    assert.match(table, /To update: 3 existing entries, 0 note changes, 0 billable changes, 0 service changes and 3 duration changes\. The date stays as it is\./);
    assert.match(table, /Duration changes, hourly: 0\.75 h → 0\.80 h over 2 entries\.\nDuration changes, flat-rate: 1\.00 h → 0\.75 h over 1 entry\./);
  });

  it('shows the stored hours of an update that keeps its duration, and no duration total', () => {
    const table = planTable(plan({ update: [{ ...update(1, 'hourly', 1800, 1800), from: { billable: false }, to: { billable: true } }] }));
    assert.match(table, /\| PR #1: Work \| 0\.50 \| hourly \|/);
    assert.doesNotMatch(table, /Duration changes/);
  });

  it('lists every entry whose duration it keeps, with the reason', () => {
    const table = planTable(plan({ kept: [
      { key: 'acme/widgets:2026-10-04', id: 1, hours: 0.5, reason: 'no line' },
      { key: 'acme/widgets#3:2026-10-06', id: 3, hours: null, reason: 'no line' },
    ] }));
    assert.match(table, /Duration kept as FreshBooks holds it: 2 entries\.\n- entry 1 `acme\/widgets:2026-10-04` \(0\.50 h, no line holds its time\)\n- entry 3 `acme\/widgets#3:2026-10-06` \(unknown h, no line holds its time\)/);
  });

  it('lists the deletions in their own section by date and id, with their count, known hours and service change, and offers the code', () => {
    const table = planTable(plan({ delete: [removal(5, 0.5, { from: 11, to: 9 }), removal(4, null), removal(3, 0.25)] }));
    assert.match(table, /## Existing entries to delete\n\n\| Date \| Note \| Hours \| Entry \| Match \| Time moves into \| Service \|\n\|---\|---\|---:\|---:\|---\|---:\|---\|\n\| 2026-10-14 \| PR #3: Work \| 0\.25 \| 3 \| ledger \| entry 1 \| unchanged \|\n\| 2026-10-14 \| PR #4: Work \| unknown \| 4 \| ledger \| entry 1 \| unchanged \|\n\| 2026-10-14 \| PR #5: Work \| 0\.50 \| 5 \| ledger \| entry 1 \| 11 → 9 \|\n/);
    assert.match(table, /To delete: 3 existing entries, 0\.75 h and 1 entry of unknown hours\./);
    assert.doesNotMatch(table, /Nothing to create or update/);
    assert.match(table, /Approval code: abc/);
  });

  it('sums the hours the lines bill per rate', () => {
    const table = planTable(plan({ totals: [{ rate: 'hourly', entries: 2, hours: 33.75 }, { rate: 'flat-rate', entries: 1, hours: 0.25 }] }));
    assert.match(table, /The lines bill 33\.75 h hourly over 2 entries and 0\.25 h flat-rate over 1 entry: one entry per issue or PR, repo, day and rate\./);
  });
});
