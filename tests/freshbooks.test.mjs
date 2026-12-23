import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:https';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { freshbooksSettings, normalizeConfig, updateConfig } from '../lib/config.mjs';
import { billableHours } from '../lib/estimate.mjs';
import { apiBase, createClient, pickBusiness, updateTimeEntry } from '../lib/freshbooks/api.mjs';
import { run } from '../lib/freshbooks/cli.mjs';
import { ACCESS_TOKEN, CLIENT_SECRET as SECRET_ACCOUNT, REFRESH_TOKEN, SERVICE, systemKeychain } from '../lib/freshbooks/keychain.mjs';
import { selfSignedCert, waitForCode } from '../lib/freshbooks/login.mjs';
import { approvalCode, lastBilledDate, push as pushPlan } from '../lib/freshbooks/plan.mjs';
import { localDate, rangeChoices, zonedMidnight } from '../lib/time.mjs';
import { CLIENT_ID, CLIENT_SECRET, fakeFreshbooks } from './lib/fake-freshbooks.mjs';
import { TZ, at, config, sandbox } from './lib/fixtures.mjs';

const FAKE_SECURITY = fileURLToPath(new URL('./lib/fake-security.mjs', import.meta.url));
const MAPPING = { client_id: 5, project_id: 40, service_id: 9 };

const line = ({ date, pr = null, hours = 0.25, first = `${date} 10:00:00`, repo = 'acme/widgets', label = null }) => ({
  repo,
  date,
  kind: pr ? 'pr' : 'general',
  pr,
  label: label ?? (pr ? `PR #${pr}: Work` : 'Work on branch main'),
  billable_hours: hours,
  active_seconds: Math.round(hours * 3600 * 3),
  first_work: at(first),
  key: pr ? `${repo.toLowerCase()}#${pr}:${date}` : `${repo.toLowerCase()}:${date}`,
  former: null,
});

const held = (id, startedAt, note, extra = {}) => ({
  id, started_at: startedAt, note, is_logged: true, duration: 900, billable: true, billed: false, service_id: 9, client_id: 5, project_id: 40, ...extra,
});

const HOURS = { human_minutes_per_ai_hour: config().human_minutes_per_ai_hour, rounding_step_hours: config().rounding_step_hours };

const estimateOf = (lines, timezone = TZ) => ({ range: { from: '2026-10-01', to: '2026-10-31', timezone }, settings: HOURS, repos: [{ repo: 'acme/widgets', lines }] });

function memoryKeychain(events, items = {}) {
  return {
    items,
    get: (account) => items[account] ?? null,
    set: (account, value) => {
      events.push(`set ${account}`);
      items[account] = value;
    },
  };
}

describe('freshbooks', () => {
  let box;
  let server;
  let events;
  let keychain;
  let sleeps;
  let configPath;

  beforeEach(async () => {
    box = sandbox();
    events = [];
    sleeps = [];
    server = await fakeFreshbooks({ events });
    const tokens = server.state.seedTokens();
    keychain = memoryKeychain(events, {
      [SECRET_ACCOUNT]: CLIENT_SECRET,
      [REFRESH_TOKEN]: tokens.refresh,
      [ACCESS_TOKEN]: JSON.stringify({ token: tokens.access, expires_at: Date.now() + 3600000 }),
    });
    configPath = join(box.root, 'config.json');
    writeFileSync(configPath, JSON.stringify({
      ...config(),
      freshbooks: { client_id: CLIENT_ID, business_id: 77, account_id: 'acct9', repos: { 'acme/widgets': MAPPING } },
    }));
  });

  afterEach(async () => {
    await server.close();
    box.cleanup();
  });

  const cli = (...args) => run([...args, '--config', configPath], { keychain, base: server.url, sleep: async (ms) => sleeps.push(ms), log: () => {} });
  const linesFile = (lines, timezone) => {
    const path = join(box.root, `lines-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(path, JSON.stringify(estimateOf(lines, timezone)));
    return path;
  };
  const plan = async (lines) => JSON.parse(await cli('plan', '--lines', linesFile(lines)));
  const push = async (lines, approve) => JSON.parse(await cli('push', '--lines', linesFile(lines), '--approve', approve));
  const planAndPush = async (lines) => push(lines, (await plan(lines)).approval);
  const tokenCalls = () => server.state.log.filter((r) => r.path === '/auth/oauth/token');

  describe('entries', () => {
    it('builds each entry from its line, with the mapped ids and only the label as the note', async () => {
      const lines = [line({ date: '2026-10-14', pr: 12, hours: 0.75, first: '2026-10-14 23:52:00' }), line({ date: '2026-10-15' })];
      const result = await plan(lines);
      assert.deepEqual(result.create[0].time_entry, {
        is_logged: true,
        duration: 2700,
        started_at: '2026-10-15T06:52:00.000Z',
        note: 'PR #12: Work',
        billable: true,
        ...MAPPING,
      });
      assert.equal(result.create[1].time_entry.note, 'Work on branch main');
      assert.equal(localDate(Date.parse(result.create[0].time_entry.started_at), TZ), '2026-10-14');
      assert.equal(result.create[1].time_entry.duration, 900);
      await push(lines, result.approval);
      assert.deepEqual(server.posts().map((p) => p.body.time_entry), result.create.map((e) => e.time_entry));
    });

    it('refuses a line whose first work is not on its work day', async () => {
      await assert.rejects(plan([line({ date: '2026-10-14', first: '2026-10-15 00:10:00' })]), /not on 2026-10-14 in America\/Phoenix/);
    });

    it('refuses lines estimated in another timezone', async () => {
      await assert.rejects(cli('plan', '--lines', linesFile([line({ date: '2026-10-14' })], 'UTC')), /estimated in UTC.*America\/Phoenix/);
    });

    it('refuses hours that are not whole seconds, and a key that does not match its line', async () => {
      await assert.rejects(plan([line({ date: '2026-10-14', hours: 0.0001 })]), /not whole seconds/);
      await assert.rejects(plan([{ ...line({ date: '2026-10-14' }), key: 'acme/widgets:2026-10-15' }]), /invalid key/);
      await assert.rejects(plan([{ ...line({ date: '2026-10-14' }), key: undefined, tag: '[wbi:acme/widgets:2026-10-14]' }]), /invalid key.*estimate again/);
      await assert.rejects(plan([line({ date: '2026-10-14' }), line({ date: '2026-10-14' })]), /appears twice/);
    });

    it('refuses a key whose repo name only starts with the line repo', async () => {
      await assert.rejects(plan([{ ...line({ date: '2026-10-14' }), key: 'acme/widgets-x:2026-10-14' }]), /invalid key/);
      await assert.rejects(plan([{ ...line({ date: '2026-10-14', pr: 3 }), key: 'acme/widgets.old#3:2026-10-14' }]), /invalid key/);
    });

    it('refuses a label that holds an internal key, and a former mark on a branch line', async () => {
      await assert.rejects(plan([line({ date: '2026-10-14', pr: 3, label: 'PR #3: Work [wbi:acme/widgets#3:2026-10-14]' })]), /label that holds an internal key/);
      await assert.rejects(plan([{ ...line({ date: '2026-10-14' }), former: 'primary' }]), /invalid former/);
      await assert.rejects(plan([{ ...line({ date: '2026-10-14', pr: 3 }), former: 'yes' }]), /invalid former/);
    });

    it('names every repo that has no mapping', async () => {
      await assert.rejects(plan([line({ date: '2026-10-14', repo: 'acme/gadgets' })]), /no FreshBooks mapping for acme\/gadgets/);
    });
  });

  describe('approval', () => {
    const lines = [line({ date: '2026-10-14', pr: 12 }), line({ date: '2026-10-15' })];

    it('makes no POST without an approval code', async () => {
      await assert.rejects(cli('push', '--lines', linesFile(lines)), /needs --approve/);
      assert.equal(server.posts().length, 0);
    });

    it('makes no POST with a wrong code', async () => {
      await assert.rejects(push(lines, 'deadbeefdeadbeef'), /does not match the current plan; nothing was created/);
      assert.equal(server.posts().length, 0);
    });

    it('makes no POST when the line set changed after review', async () => {
      const { approval } = await plan(lines);
      await assert.rejects(push([...lines, line({ date: '2026-10-16' })], approval), /does not match/);
      await assert.rejects(push([lines[0], { ...lines[1], billable_hours: 0.5 }], approval), /does not match/);
      await assert.rejects(push([lines[0]], approval), /does not match/);
      assert.equal(server.posts().length, 0);
    });

    it('creates exactly the reviewed set with the matching code', async () => {
      const report = await planAndPush(lines);
      assert.deepEqual(report.created.map((c) => c.key), lines.map((l) => l.key));
      assert.equal(server.posts().length, 2);
    });
  });

  describe('dedup', () => {
    const ledgerFile = () => join(box.root, 'ledger.json');
    const ledger = () => JSON.parse(readFileSync(ledgerFile(), 'utf8'));

    it('relabels an entry that carries a legacy tag in any case, and strips the tag of a near miss without matching it', async () => {
      server.state.entries.push(
        held(501, '2026-10-14T17:00:00.000Z', 'Billed by hand [WBI:Acme/Widgets#12:2026-10-14]'),
        held(502, '2026-10-14T18:00:00.000Z', 'Near miss [wbi:acme/widgets#123:2026-10-14]', { billable: false, service_id: 11 }),
      );
      const lines = [line({ date: '2026-10-14', pr: 12 }), line({ date: '2026-10-14', pr: 1 }), line({ date: '2026-10-14' })];
      const result = await plan(lines);
      assert.deepEqual(result.update.map((u) => [u.id, u.key, u.rate, u.from, u.to]), [
        [501, 'acme/widgets#12:2026-10-14', 'hourly', { note: 'Billed by hand [WBI:Acme/Widgets#12:2026-10-14]' }, { note: 'PR #12: Work' }],
        [502, 'acme/widgets#123:2026-10-14', 'as stored', { note: 'Near miss [wbi:acme/widgets#123:2026-10-14]' }, { note: 'Near miss' }],
      ]);
      assert.deepEqual(result.skip, []);
      assert.deepEqual(result.create.map((e) => e.key), [lines[1].key, lines[2].key]);
      assert.deepEqual(ledger().entries, { 'acme/widgets#12:2026-10-14': [501], 'acme/widgets#123:2026-10-14': [502] });
    });

    it('creates no duplicate when a second run overlaps the first, and records each entry in the ledger', async () => {
      const first = [line({ date: '2026-10-14', pr: 12 }), line({ date: '2026-10-15' })];
      await planAndPush(first);
      assert.deepEqual(ledger(), { business_id: 77, entries: { 'acme/widgets#12:2026-10-14': [1000], 'acme/widgets:2026-10-15': [1001] } });
      const second = [...first, line({ date: '2026-10-16', pr: 12 })];
      const report = await planAndPush(second);
      assert.deepEqual(report.created.map((c) => c.key), ['acme/widgets#12:2026-10-16']);
      assert.deepEqual(report.skipped.map((s) => s.key), first.map((l) => l.key));
      assert.equal(server.posts().length, 3);
      assert.equal(server.state.entries.length, 3);
      assert.ok(server.state.entries.every((e) => !e.note.includes('[wbi:')));
    });

    it('creates no duplicate when the ledger is lost, matching on date, project and exact note', async () => {
      const first = [line({ date: '2026-10-14', pr: 12 }), line({ date: '2026-10-15' })];
      await planAndPush(first);
      rmSync(ledgerFile());
      const report = await planAndPush([...first, line({ date: '2026-10-16', pr: 12 })]);
      assert.deepEqual(report.created.map((c) => c.key), ['acme/widgets#12:2026-10-16']);
      assert.deepEqual(report.skipped.map((s) => [s.key, s.existing_id, s.via]), [['acme/widgets#12:2026-10-14', 1000, 'note'], ['acme/widgets:2026-10-15', 1001, 'note']]);
      assert.equal(server.state.entries.length, 3);
      assert.deepEqual(ledger().entries, { 'acme/widgets#12:2026-10-16': [1002] });
    });

    it('creates no duplicate and keeps the note when a note was edited in FreshBooks while the ledger holds the entry', async () => {
      const lines = [line({ date: '2026-10-14', pr: 12 })];
      await planAndPush(lines);
      server.state.entries[0].note = 'Login page, reviewed with the client';
      const result = await plan(lines);
      assert.deepEqual(result.create, []);
      assert.deepEqual(result.update, []);
      assert.deepEqual(result.skip.map((s) => s.existing_id), [1000]);
    });

    it('matches a fallback note without the emoji FreshBooks strips', async () => {
      server.state.entries.push(held(700, '2026-10-14T17:00:00.000Z', 'PR #12: Work  done'));
      const result = await plan([line({ date: '2026-10-14', pr: 12, label: 'PR #12: Work ✨ done' })]);
      assert.deepEqual(result.create, []);
      assert.deepEqual(result.skip.map((s) => [s.existing_id, s.via]), [[700, 'note']]);
      assert.throws(() => readFileSync(ledgerFile()), /ENOENT/);
    });

    it('never falls back to an entry of another day or project, with another note, or that the ledger holds for another key', async () => {
      writeFileSync(ledgerFile(), JSON.stringify({ business_id: 77, entries: { 'acme/widgets#99:2026-10-14': [704] } }));
      server.state.entries.push(
        held(701, '2026-10-15T17:00:00.000Z', 'PR #12: Work'),
        held(702, '2026-10-14T17:00:00.000Z', 'PR #12: Work', { project_id: 41 }),
        held(703, '2026-10-14T17:00:00.000Z', 'PR #12: Work, by hand'),
        held(704, '2026-10-14T17:00:00.000Z', 'PR #12: Work'),
      );
      const result = await plan([line({ date: '2026-10-14', pr: 12 })]);
      assert.deepEqual(result.create.map((e) => e.key), ['acme/widgets#12:2026-10-14']);
      assert.deepEqual(result.skip, []);
      assert.deepEqual(result.update, []);
    });

    it('takes no fallback once the ledger holds the key, even when a matching entry exists', async () => {
      writeFileSync(ledgerFile(), JSON.stringify({ business_id: 77, entries: { 'acme/widgets#12:2026-10-14': [705] } }));
      server.state.entries.push(held(705, '2026-10-14T17:00:00.000Z', 'Edited'), held(706, '2026-10-14T18:00:00.000Z', 'PR #12: Work'));
      const result = await plan([line({ date: '2026-10-14', pr: 12 })]);
      assert.deepEqual(result.skip.map((s) => s.existing_id), [705]);
    });

    it('blocks when the ledger records an entry that FreshBooks does not list, and creates nothing', async () => {
      writeFileSync(ledgerFile(), JSON.stringify({ business_id: 77, entries: { 'acme/widgets#12:2026-10-14': [999] } }));
      const result = await plan([line({ date: '2026-10-14', pr: 12 })]);
      assert.equal(result.approval, null);
      assert.match(result.blocked[0].reason, /ledger records entry 999 for acme\/widgets#12:2026-10-14, but FreshBooks lists no such entry/);
      assert.deepEqual(result.create, []);
    });

    it('refuses a ledger of another business, or one that holds an invalid record', async () => {
      writeFileSync(ledgerFile(), JSON.stringify({ business_id: 78, entries: {} }));
      await assert.rejects(plan([line({ date: '2026-10-14' })]), /belongs to business 78, not 77/);
      writeFileSync(ledgerFile(), JSON.stringify({ business_id: 77, entries: { 'acme/widgets:2026-10-14': ['1'] } }));
      await assert.rejects(plan([line({ date: '2026-10-14' })]), /invalid record/);
      writeFileSync(ledgerFile(), 'not json');
      await assert.rejects(plan([line({ date: '2026-10-14' })]), /not valid JSON/);
    });

    it('records nothing in the ledger while the plan is blocked', async () => {
      server.state.entries.push(held(707, '2026-10-14T17:00:00.000Z', 'x [wbi:acme/widgets:2026-10-14] [wbi:acme/widgets#12:2026-10-14]'));
      const result = await plan([line({ date: '2026-10-14' }), line({ date: '2026-10-14', pr: 12 })]);
      assert.match(result.blocked[0].reason, /ambiguous/);
      assert.throws(() => readFileSync(ledgerFile()), /ENOENT/);
    });

    it('reads every page of existing entries, with no Content-Type on a GET', async () => {
      for (let i = 0; i < 150; i++) server.state.entries.push({ id: i, started_at: '2026-10-14T15:00:00.000Z', note: `other ${i}` });
      server.state.entries.push(held(900, '2026-10-14T16:00:00.000Z', 'Work on branch main'));
      const result = await plan([line({ date: '2026-10-14' })]);
      assert.deepEqual(result.skip.map((s) => s.existing_id), [900]);
      const gets = server.state.log.filter((r) => r.method === 'GET');
      assert.deepEqual(gets.map((r) => new URL(r.url, 'http://x').searchParams.get('page')), ['1', '2']);
      assert.equal(new URL(gets[0].url, 'http://x').searchParams.get('per_page'), '100');
      assert.ok(gets.every((r) => r.headers['content-type'] === undefined));
    });

    it('reads until a short page when the response carries no page count', async () => {
      server.state.omitPages = true;
      for (let i = 0; i < 150; i++) server.state.entries.push({ id: i, started_at: '2026-10-14T15:00:00.000Z', note: `other ${i}` });
      server.state.entries.push(held(900, '2026-10-14T16:00:00.000Z', 'Work on branch main'));
      const result = await plan([line({ date: '2026-10-14' })]);
      assert.deepEqual(result.skip.map((s) => s.existing_id), [900]);
      const pages = server.state.log.filter((r) => r.method === 'GET').map((r) => new URL(r.url, 'http://x').searchParams.get('page'));
      assert.deepEqual(pages, ['1', '2']);
    });

    it('searches a window that covers the range and every line day in the configured zone', async () => {
      await plan([line({ date: '2026-10-14' }), line({ date: '2026-10-20' })]);
      const params = new URL(server.state.log.find((r) => r.method === 'GET').url, 'http://x').searchParams;
      assert.equal(params.get('started_from'), '2026-09-30T07:00:00.000Z');
      assert.equal(params.get('started_to'), '2026-11-02T07:00:00.000Z');
    });
  });

  describe('errors', () => {
    const lines = [line({ date: '2026-10-14', pr: 12 }), line({ date: '2026-10-15' }), line({ date: '2026-10-16' })];

    it('refreshes once on a 401, saves the rotated refresh token first, then retries', async () => {
      const { approval } = await plan(lines);
      server.state.failures.push({ method: 'POST', path: 'time_entries', status: 401 });
      events.length = 0;
      const report = await push(lines, approval);
      assert.equal(report.created.length, 3);
      const fresh = server.state.issued.at(-1);
      assert.equal(keychain.items[REFRESH_TOKEN], fresh.refresh_token);
      const firstUse = events.findIndex((e) => e.endsWith(`Bearer ${fresh.access_token}`));
      assert.ok(events.indexOf('set refresh_token') < events.indexOf('set access_token'));
      assert.ok(events.indexOf('set access_token') < firstUse);
      assert.equal(tokenCalls().length, 1);
    });

    it('stops after one refresh when the 401 persists, and reports what was not created', async () => {
      const { approval } = await plan(lines);
      server.state.failures.push({ method: 'POST', path: 'time_entries', status: 401 }, { method: 'POST', path: 'time_entries', status: 401 });
      await assert.rejects(push(lines, approval), (error) => {
        assert.deepEqual(error.report.failed, { action: 'create', key: lines[0].key, created: 'no', error: error.report.failed.error });
        assert.match(error.report.failed.error, /HTTP 401/);
        assert.deepEqual(error.report.not_attempted, [lines[1].key, lines[2].key]);
        return true;
      });
      assert.equal(tokenCalls().length, 1);
    });

    it('backs off on a 429, honoring Retry-After', async () => {
      const { approval } = await plan(lines);
      server.state.failures.push(
        { method: 'POST', path: 'time_entries', status: 429, headers: { 'Retry-After': '3' } },
        { method: 'POST', path: 'time_entries', status: 429 },
      );
      const report = await push(lines, approval);
      assert.equal(report.created.length, 3);
      assert.deepEqual(sleeps, [3000, 2000]);
    });

    it('stops on any other error and reports created, failed and not attempted entries', async () => {
      const { approval } = await plan(lines);
      server.state.failures.push({ method: 'POST', path: 'time_entries', status: 200, body: { time_entry: { id: 1, note: lines[0].label } } });
      server.state.failures.push({ method: 'POST', path: 'time_entries', status: 500, body: { error: 'boom' } });
      await assert.rejects(push(lines, approval), (error) => {
        assert.match(error.message, /stopped at acme\/widgets:2026-10-15: .*HTTP 500/);
        assert.deepEqual(error.report.created, [{ key: lines[0].key, id: 1 }]);
        assert.equal(error.report.failed.created, 'unknown');
        assert.deepEqual(error.report.not_attempted, [lines[2].key]);
        return true;
      });
      assert.equal(server.posts().length, 2);
    });

    it('reports a 408 as possibly created, and another 4xx as not created', async () => {
      const { approval } = await plan(lines);
      server.state.failures.push({ method: 'POST', path: 'time_entries', status: 408 });
      await assert.rejects(push(lines, approval), (error) => {
        assert.equal(error.report.failed.created, 'unknown');
        return true;
      });
      server.state.failures.push({ method: 'POST', path: 'time_entries', status: 422 });
      await assert.rejects(push(lines, approval), (error) => {
        assert.equal(error.report.failed.created, 'no');
        return true;
      });
    });

    it('records each created entry in the ledger before the next step, so a rerun after a failure creates no duplicate', async () => {
      const { approval } = await plan(lines);
      server.state.failures.push({ method: 'POST', path: 'time_entries', status: 200, body: { time_entry: { id: 1, note: 'Stored differently' } } });
      server.state.failures.push({ method: 'POST', path: 'time_entries', status: 500, body: { error: 'boom' } });
      await assert.rejects(push(lines, approval));
      server.state.entries.push(held(1, at('2026-10-14 10:00:00'), 'Stored differently'));
      const again = await plan(lines);
      assert.deepEqual(again.create.map((e) => e.key), [lines[1].key, lines[2].key]);
      assert.deepEqual(again.skip.map((s) => [s.key, s.existing_id]), [[lines[0].key, 1]]);
    });

    it('reports a created entry the ledger could not record as created, and stops', async () => {
      const { approval } = await plan(lines);
      const file = linesFile(lines);
      chmodSync(box.root, 0o555);
      try {
        await assert.rejects(cli('push', '--lines', file, '--approve', approval), (error) => {
          assert.equal(error.report.failed.created, 'yes');
          assert.match(error.report.failed.error, /entry 1000 exists, but the ledger could not record it/);
          assert.equal(error.report.not_attempted.length, 2);
          return true;
        });
      } finally {
        chmodSync(box.root, 0o755);
      }
    });

    it('refreshes an expired access token before the first call', async () => {
      keychain.items[ACCESS_TOKEN] = JSON.stringify({ token: 'stale', expires_at: Date.now() - 1 });
      await plan(lines);
      assert.equal(tokenCalls().length, 1);
      assert.ok(server.state.log.filter((r) => r.method === 'GET').every((r) => r.headers.authorization !== 'Bearer stale'));
    });

    it('reports a failed refresh without echoing any token', async () => {
      keychain.items[ACCESS_TOKEN] = JSON.stringify({ token: 'stale', expires_at: Date.now() - 1 });
      keychain.items[REFRESH_TOKEN] = 'refresh-used-up';
      await assert.rejects(plan(lines), (error) => {
        assert.equal(error.message, 'freshbooks: the token endpoint answered HTTP 400 invalid_grant');
        return true;
      });
    });
  });

  describe('choices and mapping', () => {
    it('lists clients, projects and active services as choices', async () => {
      const choices = JSON.parse(await cli('choices'));
      assert.deepEqual(choices.clients, [{ id: 5, label: 'Acme Corp', description: 'ap@acme.test' }, { id: 6, label: 'Jo Doe', description: '' }]);
      assert.deepEqual(choices.projects[0], { id: 40, label: 'Widgets', description: 'client 5', client_id: 5, service_ids: [9] });
      assert.deepEqual(choices.services, [{ id: 9, label: 'Development' }]);
      const clientsCall = server.state.log.find((r) => r.path.includes('/clients'));
      assert.equal(new URL(clientsCall.url, 'http://x').searchParams.get('search[vis_state]'), '0');
    });

    it('refreshes an expired token once for parallel list calls', async () => {
      keychain.items[ACCESS_TOKEN] = JSON.stringify({ token: 'stale', expires_at: Date.now() - 1 });
      const choices = JSON.parse(await cli('choices'));
      assert.equal(choices.clients.length, 2);
      assert.equal(tokenCalls().length, 1);
      assert.equal(keychain.items[REFRESH_TOKEN], server.state.refresh);
    });

    it('reuses the rotated token when a slow call gets its 401 after the refresh', async () => {
      const fetch = async (url, init) => {
        const res = await globalThis.fetch(url, init);
        if (url.includes('/projects') && res.status === 401) {
          while (!events.includes('set access_token')) await new Promise((resolve) => setTimeout(resolve, 5));
        }
        return res;
      };
      server.state.failures.push({ method: 'GET', path: '/clients', status: 401 }, { method: 'GET', path: '/projects', status: 401 });
      const client = createClient({ settings: { client_id: CLIENT_ID, redirect_uri: 'https://localhost:8443' }, keychain, fetch, base: server.url });
      await Promise.all([client.request('GET', '/accounting/account/acct9/users/clients'), client.request('GET', '/projects/business/77/projects')]);
      assert.equal(tokenCalls().length, 1);
    });

    it('refreshes once when parallel list calls all get a 401', async () => {
      for (const path of ['/clients', '/projects', '/services']) server.state.failures.push({ method: 'GET', path, status: 401 });
      const choices = JSON.parse(await cli('choices'));
      assert.equal(choices.services.length, 1);
      assert.equal(tokenCalls().length, 1);
      assert.equal(keychain.items[REFRESH_TOKEN], server.state.refresh);
    });

    it('saves a repo mapping under its lower-case name and keeps the rest of the config', async () => {
      const out = JSON.parse(await cli('map', '--repo', 'Acme/Gadgets', '--client', '6', '--project', '41', '--service', '9'));
      assert.deepEqual(out.saved, { repo: 'acme/gadgets', client_id: 6, project_id: 41, service_id: 9 });
      const saved = JSON.parse(readFileSync(configPath, 'utf8'));
      assert.deepEqual(saved.freshbooks.repos, { 'acme/widgets': MAPPING, 'acme/gadgets': { client_id: 6, project_id: 41, service_id: 9 } });
      assert.deepEqual(saved.authors, ['mikebronner']);
    });

    it('refuses an unknown id, a hidden service or a project of another client, and leaves the config alone', async () => {
      const before = readFileSync(configPath, 'utf8');
      const map = (client, project, service) => cli('map', '--repo', 'acme/gadgets', '--client', client, '--project', project, '--service', service);
      await assert.rejects(map('99', '40', '9'), /client 99 is not an active client/);
      await assert.rejects(map('5', '99', '9'), /project 99 is not a project/);
      await assert.rejects(map('5', '40', '10'), /service 10 is not an active service/);
      await assert.rejects(map('6', '40', '9'), /project 40 belongs to client 5, not 6/);
      await assert.rejects(map('0', '40', '9'), /--client must be a positive integer/);
      assert.equal(readFileSync(configPath, 'utf8'), before);
    });

    it('reports which repos in a selection have no mapping', async () => {
      const out = JSON.parse(await cli('unmapped', '--repo', 'Acme/Widgets', '--repo', 'acme/gadgets'));
      assert.deepEqual(out, { mapped: [{ repo: 'Acme/Widgets', ...MAPPING }], unmapped: ['acme/gadgets'] });
    });
  });

  describe('review table', () => {
    it('groups by repo in order of first work, marks git lines, and lists skipped entries', async () => {
      updateConfig(configPath, (raw) => {
        raw.freshbooks.repos['acme/gadgets'] = { client_id: 6, project_id: 41, service_id: 9 };
      });
      const lines = [
        { ...line({ date: '2026-10-13', repo: 'acme/gadgets', first: '2026-10-13 09:00:00' }), source: 'git' },
        { ...line({ date: '2026-10-15', pr: 4, hours: 0.5 }), source: 'session' },
        { ...line({ date: '2026-10-12', first: '2026-10-12 08:00:00' }), source: 'session' },
        { ...line({ date: '2026-10-16' }), source: 'session' },
      ];
      server.state.entries.push(held(501, at('2026-10-16 10:00:00'), 'Work on branch main'));
      const table = await cli('plan', '--lines', linesFile(lines), '--format', 'table');
      const widgets = table.indexOf('## acme/widgets');
      const gadgets = table.indexOf('## acme/gadgets');
      assert.ok(widgets !== -1 && gadgets !== -1 && widgets < gadgets, table);
      const widgetRows = table.slice(widgets, gadgets).split('\n').filter((r) => r.startsWith('| 2026'));
      assert.deepEqual(widgetRows.map((r) => r.slice(2, 12)), ['2026-10-12', '2026-10-15']);
      assert.ok(widgetRows.every((r) => r.includes('| hourly | session |')));
      assert.match(table.slice(gadgets), /\| 2026-10-13 \| .* \| 0\.25 \| hourly \| git \(fallback\) \| 6 \| 41 \| 9 \|/);
      assert.match(table.slice(widgets, gadgets), /\| \| \*\*Total\*\* \| 0\.75 \|/);
      assert.match(table, /To create: 3 entries, 1\.00 h, all billable: 1\.00 h hourly, 0\.00 h flat-rate\./);
      assert.match(table, /Already in FreshBooks and unchanged, skipped: 1 entry\.\n\n- Work on branch main `acme\/widgets:2026-10-16` \(entry 501, matched by note only, as stored\)/);
      assert.doesNotMatch(table, /\[wbi:/);
      assert.doesNotMatch(table, /To update|Existing entries to update/);
      assert.match(table, /Approval code: [0-9a-f]{16}/);
    });
  });

  describe('flat rate', () => {
    const FLAT = 11;
    const lines = [line({ date: '2026-10-14', pr: 12, hours: 0.75 }), line({ date: '2026-10-15', pr: 12, hours: 0.5 }), line({ date: '2026-10-15', pr: 13, first: '2026-10-15 11:00:00' }), line({ date: '2026-10-16' })];
    const withFlatService = () => updateConfig(configPath, (raw) => {
      raw.freshbooks.repos['acme/widgets'] = { ...MAPPING, flat_rate_service_id: FLAT };
    });
    const flatRate = async (...args) => JSON.parse(await cli('flat-rate', '--lines', linesFile(lines), ...args));
    const savedMarks = () => JSON.parse(readFileSync(configPath, 'utf8')).freshbooks.flat_rate_prs;

    beforeEach(() => {
      server.state.services.push({ id: FLAT, name: 'Milestone', vis_state: 0 });
    });

    it('maps an hourly and a flat-rate service, both checked against FreshBooks', async () => {
      const out = JSON.parse(await cli('map', '--repo', 'acme/gadgets', '--client', '5', '--project', '40', '--service', '9', '--flat-rate-service', String(FLAT)));
      assert.deepEqual(out.saved, { repo: 'acme/gadgets', client_id: 5, project_id: 40, service_id: 9, flat_rate_service_id: FLAT });
      assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')).freshbooks.repos['acme/gadgets'], { client_id: 5, project_id: 40, service_id: 9, flat_rate_service_id: FLAT });
      const unmapped = JSON.parse(await cli('unmapped', '--repo', 'acme/gadgets'));
      assert.equal(unmapped.mapped[0].flat_rate_service_id, FLAT);
    });

    it('refuses a hidden, unknown or hourly flat-rate service, and leaves the config alone', async () => {
      const before = readFileSync(configPath, 'utf8');
      const map = (flat) => cli('map', '--repo', 'acme/gadgets', '--client', '5', '--project', '40', '--service', '9', '--flat-rate-service', flat);
      await assert.rejects(map('10'), /service 10 is not an active service/);
      await assert.rejects(map('99'), /service 99 is not an active service/);
      await assert.rejects(map('9'), /flat-rate service must differ from the hourly service/);
      await assert.rejects(map('x'), /--flat-rate-service must be a positive integer/);
      assert.equal(readFileSync(configPath, 'utf8'), before);
    });

    it('lists the PRs, issues and general days of the lines as hourly until one is marked', async () => {
      const out = await flatRate();
      assert.deepEqual(out.items, [
        { ref: 'acme/widgets#12', kind: 'pr', repo: 'acme/widgets', label: 'PR #12: Work', flat_rate: false, lines: 2, billable_hours: 1.25, description: 'hourly, 2 line(s), 1.25 h' },
        { ref: 'acme/widgets#13', kind: 'pr', repo: 'acme/widgets', label: 'PR #13: Work', flat_rate: false, lines: 1, billable_hours: 0.25, description: 'hourly, 1 line(s), 0.25 h' },
        { ref: 'acme/widgets:2026-10-16', kind: 'general', repo: 'acme/widgets', label: 'Work on branch main on 2026-10-16', flat_rate: false, lines: 1, billable_hours: 0.25, description: 'hourly, 1 line(s), 0.25 h' },
      ]);
      assert.equal(savedMarks(), undefined);
    });

    it('saves a mark per PR, applies it on a later run, and clears it', async () => {
      withFlatService();
      const marked = await flatRate('--mark', 'Acme/Widgets#13', '--mark', 'acme/widgets#12');
      assert.deepEqual(marked.marked, ['acme/widgets#13', 'acme/widgets#12']);
      assert.deepEqual(savedMarks(), { 'acme/widgets': [12, 13] });
      assert.deepEqual(marked.items.map((p) => [p.ref, p.flat_rate, p.description]), [
        ['acme/widgets#12', true, 'flat-rate (saved mark), 2 line(s), 1.25 h'],
        ['acme/widgets#13', true, 'flat-rate (saved mark), 1 line(s), 0.25 h'],
        ['acme/widgets:2026-10-16', false, 'hourly, 1 line(s), 0.25 h'],
      ]);
      const later = await plan(lines);
      assert.deepEqual(later.create.map((e) => [e.key, e.rate, e.time_entry.billable, e.time_entry.service_id]), [
        ['acme/widgets#12:2026-10-14', 'flat-rate', true, FLAT],
        ['acme/widgets#12:2026-10-15', 'flat-rate', true, FLAT],
        ['acme/widgets#13:2026-10-15', 'flat-rate', true, FLAT],
        ['acme/widgets:2026-10-16', 'hourly', true, 9],
      ]);
      const cleared = await flatRate('--clear', 'acme/widgets#13');
      assert.deepEqual(cleared.cleared, ['acme/widgets#13']);
      assert.deepEqual(savedMarks(), { 'acme/widgets': [12] });
      assert.deepEqual((await plan(lines)).create.map((e) => e.rate), ['flat-rate', 'flat-rate', 'hourly', 'hourly']);
      await flatRate('--clear', 'acme/widgets#12');
      assert.deepEqual(savedMarks(), {});
      assert.ok((await plan(lines)).create.every((e) => e.rate === 'hourly' && e.time_entry.billable));
    });

    it('refuses a mark for a ref that is not a line, a clear with no saved mark, or a bad ref, and saves nothing', async () => {
      await flatRate('--mark', 'acme/widgets#12');
      const before = readFileSync(configPath, 'utf8');
      await assert.rejects(flatRate('--mark', 'acme/widgets#99'), /acme\/widgets#99 is not a PR, issue or general line in .*; nothing was saved/);
      await assert.rejects(flatRate('--mark', 'acme/widgets#13', '--mark', 'acme/gadgets#13'), /acme\/gadgets#13 is not a PR, issue or general line/);
      await assert.rejects(flatRate('--mark', 'acme/widgets:2026-10-17'), /acme\/widgets:2026-10-17 is not a PR, issue or general line/);
      await assert.rejects(flatRate('--clear', 'acme/widgets#13'), /acme\/widgets#13 has no saved flat-rate mark; nothing was saved/);
      await assert.rejects(flatRate('--clear', 'acme/widgets:2026-10-16'), /acme\/widgets:2026-10-16 has no saved flat-rate mark/);
      await assert.rejects(flatRate('--mark', 'acme/widgets#13', '--clear', 'acme/widgets#13'), /both marked and cleared/);
      for (const ref of ['acme/widgets', 'acme/widgets#0', 'acme/widgets:2026-02-30', 'acme/widgets:20261016', 'acme/widgets#12:2026-10-14']) {
        await assert.rejects(flatRate('--mark', ref), /owner\/name#number or owner\/name:YYYY-MM-DD/);
      }
      assert.equal(readFileSync(configPath, 'utf8'), before);
    });

    it('treats only PR lines as flat-rate, even when another line carries a marked number', async () => {
      withFlatService();
      await flatRate('--mark', 'acme/widgets#12');
      const issue = { ...line({ date: '2026-10-17', pr: 12 }), kind: 'issue', issue: 12, label: 'Issue #12: Work' };
      const result = await plan([lines[0], issue]);
      assert.deepEqual(result.create.map((e) => [e.rate, e.pr]), [['flat-rate', 12], ['hourly', null]]);
    });

    it('posts a flat-rate line as billable under the flat-rate service, and an hourly line as before, each with only its label as the note', async () => {
      withFlatService();
      await flatRate('--mark', 'acme/widgets#12');
      const reviewed = [lines[0], lines[3]];
      await push(reviewed, (await plan(reviewed)).approval);
      assert.deepEqual(server.posts().map((p) => p.body), [
        { time_entry: { is_logged: true, duration: 2700, started_at: '2026-10-14T17:00:00.000Z', note: 'PR #12: Work', billable: true, client_id: 5, project_id: 40, service_id: FLAT } },
        { time_entry: { is_logged: true, duration: 900, started_at: '2026-10-16T17:00:00.000Z', note: 'Work on branch main', billable: true, client_id: 5, project_id: 40, service_id: 9 } },
      ]);
    });

    it('voids an approval when a line is marked or unmarked after it', async () => {
      withFlatService();
      const hourly = (await plan(lines)).approval;
      await flatRate('--mark', 'acme/widgets#12');
      await assert.rejects(push(lines, hourly), /does not match the current plan; nothing was created/);
      const flat = (await plan(lines)).approval;
      assert.notEqual(flat, hourly);
      await flatRate('--clear', 'acme/widgets#12');
      await assert.rejects(push(lines, flat), /does not match the current plan; nothing was created/);
      assert.equal(server.posts().length, 0);
    });

    it('shows the rate of each line and splits hourly from flat-rate hours in the table', async () => {
      withFlatService();
      await flatRate('--mark', 'acme/widgets#12');
      const table = await cli('plan', '--lines', linesFile(lines), '--format', 'table');
      const rows = table.split('\n').filter((r) => r.startsWith('| 2026'));
      assert.deepEqual(rows.map((r) => r.split(' | ').slice(3, 4).concat(r.split(' | ').at(-1))), [
        ['flat-rate (saved mark)', '11 |'],
        ['flat-rate (saved mark)', '11 |'],
        ['hourly', '9 |'],
        ['hourly', '9 |'],
      ]);
      assert.match(table, /To create: 4 entries, 1\.75 h, all billable: 0\.50 h hourly, 1\.25 h flat-rate\./);
      assert.match(table, /Approval code: [0-9a-f]{16}/);
    });

    it('blocks a repo with flat-rate lines but no flat-rate service, says why, and creates nothing', async () => {
      const before = (await plan(lines)).approval;
      await flatRate('--mark', 'acme/widgets#13');
      const blocked = await plan(lines);
      assert.equal(blocked.approval, null);
      assert.deepEqual(blocked.blocked.map((b) => b.repo), ['acme/widgets']);
      const table = await cli('plan', '--lines', linesFile(lines), '--format', 'table');
      assert.match(table, /\| 2026-10-15 \| PR #13: Work .* \| flat-rate \(saved mark\) \| session \| 5 \| 40 \| none \|/);
      assert.match(table, /Cannot create: acme\/widgets has lines marked flat-rate but no flat-rate service mapped\. Map one with map\.sh --flat-rate-service, or clear the marks with flat-rate\.sh\./);
      assert.match(table, /No approval code until every "Cannot" line above is fixed\./);
      assert.doesNotMatch(table, /Approval code:/);
      for (const code of [before, 'null', 'deadbeefdeadbeef']) {
        await assert.rejects(push(lines, code), /no flat-rate service mapped.*; nothing was created, updated or deleted/);
      }
      assert.equal(server.posts().length, 0);
    });

    it('blocks a flat-rate line that FreshBooks holds as hourly while its repo has no flat-rate service', async () => {
      await flatRate('--mark', 'acme/widgets#13');
      server.state.entries.push({ id: 502, started_at: at('2026-10-15 11:00:00'), note: 'PR #13: Work [wbi:acme/widgets#13:2026-10-15]', billable: true, billed: false, service_id: 9, duration: 900 });
      const result = await plan(lines);
      assert.equal(result.approval, null);
      assert.deepEqual(result.blocked.map((b) => [b.action, b.repo]), [['update', 'acme/widgets']]);
      assert.deepEqual([result.update, result.skip], [[], []]);
      const table = await cli('plan', '--lines', linesFile(lines), '--format', 'table');
      assert.match(table, /Cannot update: acme\/widgets has lines marked flat-rate but no flat-rate service mapped\./);
      assert.doesNotMatch(table, /Approval code:/);
      await assert.rejects(push(lines, 'deadbeefdeadbeef'), /no flat-rate service mapped.*; nothing was created, updated or deleted/);
      assert.deepEqual([server.posts().length, server.puts().length], [0, 0]);
    });

    it('refuses a PR line whose pr does not match its key, or is not a positive integer', async () => {
      await assert.rejects(plan([{ ...line({ date: '2026-10-14', pr: 12 }), pr: 13 }]), /invalid key/);
      await assert.rejects(plan([{ ...line({ date: '2026-10-14', pr: 12 }), pr: '12' }]), /PR line in acme\/widgets on 2026-10-14 has no valid pr/);
      await assert.rejects(plan([{ ...line({ date: '2026-10-14', pr: 12 }), pr: 0, key: 'acme/widgets#0:2026-10-14' }]), /has no valid pr/);
    });

    it('accepts a PR line whose repo is not lower case', async () => {
      const result = await plan([line({ date: '2026-10-14', pr: 12, repo: 'Acme/Widgets' })]);
      assert.deepEqual(result.create.map((e) => [e.key, e.pr]), [['acme/widgets#12:2026-10-14', 12]]);
    });
  });

  describe('flat-rate marks for issue and general lines', () => {
    const FLAT = 11;
    const issueLine = (date, issue, hours = 0.25) => ({ ...line({ date, hours }), kind: 'issue', issue, label: `Issue #${issue}: LXXVAR`, key: `acme/widgets#${issue}:${date}` });
    const lines = [line({ date: '2026-10-14', pr: 12 }), issueLine('2026-10-14', 36, 0.5), issueLine('2026-10-15', 36), line({ date: '2026-10-15' }), line({ date: '2026-10-16' })];
    const flatRate = async (...args) => JSON.parse(await cli('flat-rate', '--lines', linesFile(lines), ...args));
    const saved = () => JSON.parse(readFileSync(configPath, 'utf8')).freshbooks;
    const rates = async () => (await plan(lines)).create.map((e) => [e.key, e.rate, e.time_entry.billable, e.time_entry.service_id]);

    beforeEach(() => {
      server.state.services.push({ id: FLAT, name: 'Milestone', vis_state: 0 });
      updateConfig(configPath, (raw) => {
        raw.freshbooks.repos['acme/widgets'] = { ...MAPPING, flat_rate_service_id: FLAT };
        raw.freshbooks.flat_rate_prs = { 'acme/widgets': [12] };
      });
    });

    it('lists each issue once and each general line by day, beside the PRs', async () => {
      const out = await flatRate();
      assert.deepEqual(out.items.map((i) => [i.ref, i.kind, i.label, i.flat_rate, i.description]), [
        ['acme/widgets#12', 'pr', 'PR #12: Work', true, 'flat-rate (saved mark), 1 line(s), 0.25 h'],
        ['acme/widgets#36', 'issue', 'Issue #36: LXXVAR', false, 'hourly, 2 line(s), 0.75 h'],
        ['acme/widgets:2026-10-15', 'general', 'Work on branch main on 2026-10-15', false, 'hourly, 1 line(s), 0.25 h'],
        ['acme/widgets:2026-10-16', 'general', 'Work on branch main on 2026-10-16', false, 'hourly, 1 line(s), 0.25 h'],
      ]);
    });

    it('remembers an issue mark by issue, keeps the PR marks, and clears it', async () => {
      const marked = await flatRate('--mark', 'Acme/Widgets#36');
      assert.deepEqual(marked.marked, ['acme/widgets#36']);
      assert.deepEqual(saved().flat_rate_issues, { 'acme/widgets': [36] });
      assert.deepEqual(saved().flat_rate_prs, { 'acme/widgets': [12] });
      assert.deepEqual(saved().flat_rate_days, {});
      assert.deepEqual(await rates(), [
        ['acme/widgets#12:2026-10-14', 'flat-rate', true, FLAT],
        ['acme/widgets#36:2026-10-14', 'flat-rate', true, FLAT],
        ['acme/widgets#36:2026-10-15', 'flat-rate', true, FLAT],
        ['acme/widgets:2026-10-15', 'hourly', true, 9],
        ['acme/widgets:2026-10-16', 'hourly', true, 9],
      ]);
      await flatRate('--clear', 'acme/widgets#36');
      assert.deepEqual(saved().flat_rate_issues, {});
      assert.deepEqual(saved().flat_rate_prs, { 'acme/widgets': [12] });
      assert.deepEqual((await rates()).map((r) => r[1]), ['flat-rate', 'hourly', 'hourly', 'hourly', 'hourly']);
    });

    it('remembers a general mark per repo and day, leaving other days and other lines of that day hourly', async () => {
      await flatRate('--mark', 'acme/widgets:2026-10-15');
      assert.deepEqual(saved().flat_rate_days, { 'acme/widgets': ['2026-10-15'] });
      assert.deepEqual((await rates()).map((r) => r[1]), ['flat-rate', 'hourly', 'hourly', 'flat-rate', 'hourly']);
      const out = await flatRate('--mark', 'acme/widgets:2026-10-16');
      assert.deepEqual(saved().flat_rate_days, { 'acme/widgets': ['2026-10-15', '2026-10-16'] });
      assert.deepEqual(out.items.filter((i) => i.kind === 'general').map((i) => i.flat_rate), [true, true]);
      const cleared = await flatRate('--clear', 'acme/widgets:2026-10-15');
      assert.deepEqual(cleared.cleared, ['acme/widgets:2026-10-15']);
      assert.deepEqual(saved().flat_rate_days, { 'acme/widgets': ['2026-10-16'] });
      assert.deepEqual((await rates()).map((r) => r[1]), ['flat-rate', 'hourly', 'hourly', 'hourly', 'flat-rate']);
    });

    it('does not let a PR mark and an issue mark of the same number cross', async () => {
      await flatRate('--clear', 'acme/widgets#12');
      updateConfig(configPath, (raw) => {
        raw.freshbooks.flat_rate_prs = { 'acme/widgets': [36] };
        raw.freshbooks.flat_rate_issues = { 'acme/widgets': [12] };
      });
      assert.ok((await rates()).every((r) => r[1] === 'hourly'));
      await assert.rejects(flatRate('--clear', 'acme/widgets:2026-10-14'), /has no saved flat-rate mark/);
    });

    it('refuses an issue line whose issue does not match its key, a general line with a numbered key, and an unknown kind', async () => {
      await assert.rejects(plan([{ ...issueLine('2026-10-14', 36), issue: 37 }]), /invalid key/);
      await assert.rejects(plan([{ ...issueLine('2026-10-14', 36), issue: null }]), /issue line in acme\/widgets on 2026-10-14 has no valid issue/);
      await assert.rejects(plan([{ ...line({ date: '2026-10-14' }), key: 'acme/widgets#5:2026-10-14' }]), /invalid key/);
      await assert.rejects(plan([{ ...line({ date: '2026-10-14' }), kind: 'misc' }]), /unknown kind "misc"/);
    });
  });

  describe('reconcile', () => {
    const FLAT = 11;
    const lines = [line({ date: '2026-10-14', pr: 12, hours: 0.75 }), line({ date: '2026-10-15' }), line({ date: '2026-10-16' }), line({ date: '2026-10-17' })];
    const entry = (id, l, fields) => ({ id, is_logged: true, duration: Math.round(l.billable_hours * 3600), started_at: l.first_work, note: l.label, billed: false, client_id: 5, project_id: 40, ...fields });
    const ledgerFile = () => join(box.root, 'ledger.json');
    const writeLedger = (entries) => writeFileSync(ledgerFile(), JSON.stringify({ business_id: 77, entries }));
    const seed = () => {
      writeLedger({ [lines[0].key]: [601], [lines[1].key]: [602], [lines[2].key]: [603] });
      server.state.entries.push(
        entry(601, lines[0], { billable: false, service_id: FLAT }),
        entry(602, lines[1], { billable: true, service_id: 9 }),
        entry(603, lines[2], { billable: true, service_id: 9 }),
        { id: 604, is_logged: true, duration: 3600, started_at: lines[1].first_work, note: 'Mike by hand on the same day', billable: false, service_id: FLAT, client_id: 5, project_id: 40 },
        { id: 605, is_logged: true, duration: 900, started_at: lines[0].first_work, note: 'PR #12: Work, by hand', billable: false, service_id: FLAT, client_id: 5, project_id: 40 },
      );
    };
    const snapshot = (id) => structuredClone(server.state.entries.find((e) => e.id === id));

    beforeEach(() => {
      server.state.services.push({ id: FLAT, name: 'Milestone', vis_state: 0 });
      updateConfig(configPath, (raw) => {
        raw.freshbooks.repos['acme/widgets'] = { ...MAPPING, flat_rate_service_id: FLAT };
        raw.freshbooks.flat_rate_prs = { 'acme/widgets': [12] };
        raw.freshbooks.flat_rate_days = { 'acme/widgets': ['2026-10-15'] };
      });
      seed();
    });

    it('lists each recorded entry whose billable flag or service differs as to update, with old and new values', async () => {
      const result = await plan(lines);
      assert.deepEqual(result.create.map((e) => e.key), [lines[3].key]);
      assert.deepEqual(result.update.map(({ key, id, rate, from, to, hours }) => ({ key, id, rate, from, to, hours })), [
        { key: lines[0].key, id: 601, rate: 'flat-rate', from: { billable: false }, to: { billable: true }, hours: 0.75 },
        { key: lines[1].key, id: 602, rate: 'flat-rate', from: { service_id: 9 }, to: { service_id: FLAT }, hours: 0.25 },
      ]);
      assert.deepEqual(result.skip, [{ key: lines[2].key, label: 'Work on branch main', rate: 'hourly', existing_id: 603 }]);
      assert.match(result.approval, /^[0-9a-f]{16}$/);
    });

    it('shows updates apart from new and unchanged entries in the table, and counts them', async () => {
      Object.assign(server.state.entries.find((e) => e.id === 602), { client_id: 6, project_id: 41 });
      const table = await cli('plan', '--lines', linesFile(lines), '--format', 'table');
      const section = table.slice(table.indexOf('## Existing entries to update'), table.indexOf('To create:'));
      assert.match(section, /\| Date \| Note \| Hours \| Rate \| Entry \| Match \| Client \| Project \| Billable \| Service \|/);
      assert.match(section, /\| 2026-10-14 \| PR #12: Work \| 0\.75 \| flat-rate \(saved mark\) \| 601 \| ledger \| 5 \| 40 \| false → true \| unchanged \|/);
      assert.match(section, /\| 2026-10-15 \| Work on branch main \| 0\.25 \| flat-rate \(saved mark\) \| 602 \| ledger \| 6 \| 41 \| unchanged \| 9 → 11 \|/);
      assert.doesNotMatch(section, /604|605|603|2026-10-17/);
      assert.match(table, /## acme\/widgets\n\n.*\n.*\n\| 2026-10-17 \|/);
      assert.match(table, /To create: 1 entry, 0\.25 h, all billable: 0\.25 h hourly, 0\.00 h flat-rate\./);
      assert.match(table, /To update: 2 existing entries, 0 note changes, 1 billable change, 1 service change and 0 duration changes\. The date stays as it is\./);
      assert.match(table, /Already in FreshBooks and unchanged, skipped: 1 entry\.\n\n- Work on branch main `acme\/widgets:2026-10-16` \(entry 603, hourly\)/);
      assert.match(table, /Approval code: [0-9a-f]{16}/);
    });

    it('offers a code for updates alone, and says nothing is left once they are applied', async () => {
      const only = lines.slice(0, 3);
      const table = await cli('plan', '--lines', linesFile(only), '--format', 'table');
      assert.doesNotMatch(table, /To create:/);
      assert.match(table, /Approval code: [0-9a-f]{16}/);
      await push(only, (await plan(only)).approval);
      const after = await cli('plan', '--lines', linesFile(only), '--format', 'table');
      assert.match(after, /Nothing to create or update\./);
      assert.match(after, /skipped: 3 entries\./);
      assert.doesNotMatch(after, /Approval code/);
    });

    it('PUTs each update as the full listed entry with only the changed keys new, under a matching code, after the creates', async () => {
      Object.assign(server.state.entries.find((e) => e.id === 602), {
        is_logged: false,
        duration: 5400,
        started_at: '2026-10-15T14:30:00Z',
        note: 'Edited by Mike later',
        client_id: 6,
        project_id: 41,
        billable: true,
        service_id: '9',
      });
      const result = await plan(lines);
      const report = await push(lines, result.approval);
      assert.deepEqual(server.puts().map((r) => [r.path, r.body]), [
        ['/timetracking/business/77/time_entries/601', { time_entry: {
          is_logged: true, started_at: lines[0].first_work, duration: 2700, note: 'PR #12: Work', client_id: 5, project_id: 40, service_id: FLAT, billable: true,
        } }],
        ['/timetracking/business/77/time_entries/602', { time_entry: {
          is_logged: false, started_at: '2026-10-15T14:30:00Z', duration: 900, note: 'Edited by Mike later', client_id: 6, project_id: 41, service_id: FLAT, billable: true,
        } }],
      ]);
      const order = server.state.log.filter((r) => r.path.includes('time_entries') && r.method !== 'GET').map((r) => r.method);
      assert.deepEqual(order, ['POST', 'PUT', 'PUT']);
      assert.deepEqual(report.created.map((c) => c.key), [lines[3].key]);
      assert.deepEqual(report.updated, [
        { key: lines[0].key, id: 601, from: { billable: false }, to: { billable: true } },
        { key: lines[1].key, id: 602, from: { service_id: 9, duration: 5400 }, to: { service_id: FLAT, duration: 900 } },
      ]);
      assert.deepEqual(report.skipped.map((s) => s.existing_id), [603]);
      assert.equal(report.failed, null);
      assert.deepEqual(report.not_attempted, []);
      const again = await plan(lines);
      assert.deepEqual([again.create.length, again.update.length], [0, 0]);
    });

    it('makes no PUT without a code, with a wrong code, or after FreshBooks, a mark or the lines change', async () => {
      const { approval } = await plan(lines);
      await assert.rejects(cli('push', '--lines', linesFile(lines)), /needs --approve/);
      await assert.rejects(push(lines, 'deadbeefdeadbeef'), /does not match the current plan; nothing was created, updated or deleted/);
      server.state.entries.find((e) => e.id === 602).service_id = 12;
      await assert.rejects(push(lines, approval), /does not match/);
      server.state.entries.find((e) => e.id === 602).service_id = 9;
      server.state.entries.find((e) => e.id === 601).billable = true;
      await assert.rejects(push(lines, approval), /does not match/);
      server.state.entries.find((e) => e.id === 601).billable = false;
      await cli('flat-rate', '--lines', linesFile(lines), '--clear', 'acme/widgets:2026-10-15');
      await assert.rejects(push(lines, approval), /does not match/);
      assert.equal(server.puts().length, 0);
      assert.equal(server.posts().length, 0);
    });

    it('never updates an entry that is neither in the ledger nor matched by the fallback, never changes a date or untagged note, and keeps a duration equal to its line', async () => {
      const before = [601, 602, 604, 605].map(snapshot);
      await push(lines, (await plan(lines)).approval);
      assert.deepEqual(server.puts().map((r) => r.path.split('/').at(-1)), ['601', '602']);
      for (const old of before) {
        const now = snapshot(old.id);
        assert.deepEqual([now.duration, now.started_at, now.note], [old.duration, old.started_at, old.note]);
      }
      assert.deepEqual(snapshot(604), before[2]);
      assert.deepEqual(snapshot(605), before[3]);
      for (const [old, put] of [[before[0], server.puts()[0]], [before[1], server.puts()[1]]]) {
        const changed = Object.keys(put.body.time_entry).filter((k) => put.body.time_entry[k] !== old[k]);
        assert.ok(changed.length && changed.every((k) => ['billable', 'service_id'].includes(k)), `entry ${old.id} changed ${changed}`);
      }
    });

    it('lets the fake FreshBooks refuse the old partial PUT body with the 422 the real API returned', async () => {
      const settings = freshbooksSettings(normalizeConfig(JSON.parse(readFileSync(configPath, 'utf8'))));
      const client = createClient({ settings, keychain, base: server.url, sleep: async () => {} });
      const before = snapshot(601);
      await assert.rejects(updateTimeEntry(client, 77, 601, { billable: true }), (error) => {
        assert.equal(error.status, 422);
        assert.match(error.message, /PUT \/timetracking\/business\/77\/time_entries\/601 answered HTTP 422: \{"errno":2001,"error":\{"started_at":"Field required","is_logged":"Field required"\}\}/);
        return true;
      });
      await assert.rejects(updateTimeEntry(client, 77, 601, { billable: true, started_at: before.started_at }), /HTTP 422: \{"errno":2001,"error":\{"is_logged":"Field required"\}\}/);
      await assert.rejects(updateTimeEntry(client, 77, 601, { billable: true, is_logged: true }), /HTTP 422: \{"errno":2001,"error":\{"started_at":"Field required"\}\}/);
      assert.deepEqual(snapshot(601), before);
    });

    for (const field of ['is_logged', 'client_id', 'project_id']) {
      it(`blocks an update when the list leaves out ${field}, which the full PUT body needs, and sends no PUT`, async () => {
        delete server.state.entries.find((e) => e.id === 601)[field];
        const result = await plan(lines);
        assert.equal(result.approval, null);
        assert.deepEqual(result.update.map((u) => u.id), [602]);
        assert.deepEqual(result.blocked.map((b) => [b.action, b.reason]), [
          ['update', `the FreshBooks list did not return ${field} for entry 601, so the plan cannot send the full entry that a FreshBooks update requires`],
        ]);
        const table = await cli('plan', '--lines', linesFile(lines), '--format', 'table');
        assert.match(table, new RegExp(`Cannot update: the FreshBooks list did not return ${field} for entry 601, so the plan cannot send the full entry that a FreshBooks update requires\\.`));
        await assert.rejects(push(lines, 'deadbeefdeadbeef'), /did not return.*; nothing was created, updated or deleted/);
        assert.deepEqual([server.posts().length, server.puts().length], [0, 0]);
      });
    }

    it('names every missing field and entry in one block, and still skips an unchanged entry that lacks one', async () => {
      delete server.state.entries.find((e) => e.id === 601).client_id;
      delete server.state.entries.find((e) => e.id === 602).is_logged;
      delete server.state.entries.find((e) => e.id === 603).project_id;
      const result = await plan(lines);
      assert.deepEqual(result.blocked.map((b) => b.reason), ['the FreshBooks list did not return client_id, is_logged for entry 601, entry 602, so the plan cannot send the full entry that a FreshBooks update requires']);
      assert.deepEqual(result.skip.map((s) => s.existing_id), [603]);
      assert.deepEqual(result.update, []);
    });

    it('binds every value of the full PUT body in the approval code', async () => {
      const { approval } = await plan(lines);
      const listed = server.state.entries.find((e) => e.id === 601);
      for (const [key, value] of [['client_id', 6], ['project_id', 41], ['is_logged', false], ['note', `Edited ${listed.note}`], ['started_at', '2026-10-14T18:00:00.000Z'], ['duration', 1234]]) {
        const old = listed[key];
        listed[key] = value;
        assert.notEqual((await plan(lines)).approval, approval, key);
        await assert.rejects(push(lines, approval), /does not match the current plan/);
        listed[key] = old;
      }
      assert.equal((await plan(lines)).approval, approval);
      assert.equal(server.puts().length, 0);
    });

    it('refuses at push an update that targets an unmatched entry, changes another field or writes an internal key, and changes nothing', async () => {
      const settings = freshbooksSettings(normalizeConfig(JSON.parse(readFileSync(configPath, 'utf8'))));
      const client = createClient({ settings, keychain, base: server.url, sleep: async () => {} });
      const listed = snapshot(601);
      const { id, billed, ...body } = listed;
      const good = { key: lines[0].key, id, repo: 'acme/widgets', from: { billable: false }, to: { billable: true }, time_entry: { ...body, billable: true } };
      const attempt = (u) => {
        const crafted = { business_id: 77, blocked: [], create: [], update: [u], delete: [], skip: [], matched: [{ key: lines[0].key, id: 601 }] };
        return pushPlan({ client, plan: { ...crafted, approval: approvalCode(77, [], [u]) }, approval: approvalCode(77, [], [u]) });
      };
      const without = (key) => Object.fromEntries(Object.entries(good.time_entry).filter(([k]) => k !== key));
      for (const bad of [
        { ...good, id: 604, time_entry: { ...good.time_entry, note: 'Mike by hand on the same day' } },
        { ...good, time_entry: { ...good.time_entry, billable: false } },
        { ...good, time_entry: { ...good.time_entry, rate: 0 } },
        { ...good, time_entry: without('started_at') },
        { ...good, time_entry: without('is_logged') },
        { ...good, time_entry: { ...without('client_id'), stray: 5 } },
        { ...good, time_entry: undefined },
        { ...good, key: 'mike' },
        { ...good, key: lines[1].key },
        { ...good, to: { billable: true, note: 'PR #12 [wbi:acme/widgets#12:2026-10-14]' }, time_entry: { ...good.time_entry, note: 'PR #12 [wbi:acme/widgets#12:2026-10-14]' } },
        { ...good, to: { billable: true, duration: 60 } },
        { ...good, to: { billable: true, duration: 0 }, time_entry: { ...good.time_entry, duration: 0 } },
        { ...good, to: { billable: true, duration: 450.5 }, time_entry: { ...good.time_entry, duration: 450.5 } },
        { ...good, to: { billable: true, duration: -60 }, time_entry: { ...good.time_entry, duration: -60 } },
        { ...good, to: { billable: true, duration: '60' }, time_entry: { ...good.time_entry, duration: '60' } },
        { ...good, to: { billable: true, duration: null }, time_entry: { ...good.time_entry, duration: null } },
        { ...good, to: { note: 'x' } },
        { ...good, to: {} },
        { ...good, id: '601' },
      ]) {
        await assert.rejects(attempt(bad), /does not change only the billable flag, service, note or duration of a matched entry, or its note holds an internal key; nothing was created, updated or deleted/);
      }
      assert.equal(server.puts().length, 0);
      const report = await attempt(good);
      assert.deepEqual(report.updated.map((u) => u.id), [601]);
    });

    it('reports a failed PUT, whether the entry may have changed, and what was not attempted', async () => {
      const { approval } = await plan(lines);
      server.state.failures.push({ method: 'PUT', path: '/601', status: 500 });
      await assert.rejects(push(lines, approval), (error) => {
        assert.match(error.message, /stopped at acme\/widgets#12:2026-10-14: .*HTTP 500/);
        assert.deepEqual(error.report.created.map((c) => c.key), [lines[3].key]);
        assert.deepEqual(error.report.updated, []);
        assert.deepEqual({ ...error.report.failed, error: null }, { action: 'update', key: lines[0].key, id: 601, changed: 'unknown', error: null });
        assert.deepEqual(error.report.not_attempted, [lines[1].key]);
        assert.deepEqual(error.report.skipped.map((s) => s.existing_id), [603]);
        return true;
      });
      const second = await plan(lines);
      server.state.failures.push({ method: 'PUT', path: '/602', status: 422 });
      await assert.rejects(push(lines, second.approval), (error) => {
        assert.deepEqual(error.report.updated.map((u) => u.id), [601]);
        assert.equal(error.report.failed.changed, 'no');
        assert.deepEqual(error.report.not_attempted, []);
        return true;
      });
    });

    it('reports a PUT whose response does not show the new values as possibly changed', async () => {
      const { approval } = await plan(lines);
      server.state.failures.push({ method: 'PUT', path: '/601', status: 200, body: { time_entry: { id: 601, billable: false } } });
      await assert.rejects(push(lines, approval), (error) => {
        assert.equal(error.report.failed.changed, 'unknown');
        assert.match(error.report.failed.error, /does not show entry 601 with the new values/);
        return true;
      });
      const next = await plan(lines);
      server.state.failures.push({ method: 'PUT', path: '/601', status: 200, body: { time_entry: { id: 999, billable: true } } });
      await assert.rejects(push(lines, next.approval), (error) => error.report.failed.changed === 'unknown');
    });

    it('lists the updates as not attempted when a create fails first', async () => {
      const { approval } = await plan(lines);
      server.state.failures.push({ method: 'POST', path: 'time_entries', status: 422 });
      await assert.rejects(push(lines, approval), (error) => {
        assert.equal(error.report.failed.action, 'create');
        assert.deepEqual(error.report.not_attempted, [lines[0].key, lines[1].key]);
        return true;
      });
      assert.equal(server.puts().length, 0);
    });

    it('reads a service id sent as a string as the same service', async () => {
      server.state.entries.find((e) => e.id === 603).service_id = '9';
      const result = await plan(lines);
      assert.deepEqual(result.skip.map((s) => s.existing_id), [603]);
    });

    it('blocks an update whose tagged entry has no valid id, and an entry the ledger records for two lines', async () => {
      server.state.entries.push(entry(null, lines[3], { note: `Work on branch main [wbi:${lines[3].key}]`, billable: true, service_id: 9 }));
      const noId = await plan(lines);
      assert.equal(noId.approval, null);
      assert.match(noId.blocked[0].reason, /an entry matched to acme\/widgets:2026-10-17 has no valid id null/);
      const table = await cli('plan', '--lines', linesFile(lines), '--format', 'table');
      assert.match(table, /Cannot update: an entry matched to .* has no valid id null, so it cannot be updated\./);
      assert.match(table, /No approval code until every "Cannot" line above is fixed\./);
      server.state.entries.pop();
      writeLedger({ [lines[0].key]: [602], [lines[1].key]: [602], [lines[2].key]: [603] });
      const twice = await plan(lines);
      assert.equal(twice.approval, null);
      assert.deepEqual(twice.blocked.map((b) => b.reason), [`entry 602 matches more than one line (${lines[0].key}, ${lines[1].key}), so it is ambiguous`]);
      await assert.rejects(push(lines, 'deadbeefdeadbeef'), /ambiguous; nothing was created, updated or deleted/);
      assert.equal(server.puts().length, 0);
    });

    it('blocks an entry that the ledger records for one line and whose legacy tag names another', async () => {
      server.state.entries.find((e) => e.id === 603).note += ` [wbi:${lines[1].key}]`;
      const result = await plan(lines);
      assert.equal(result.approval, null);
      assert.deepEqual(result.blocked.map((b) => b.reason), [`entry 603 matches more than one line (${lines[1].key}, ${lines[2].key}), so it is ambiguous`]);
      await assert.rejects(push(lines, 'deadbeefdeadbeef'), /ambiguous; nothing was created, updated or deleted/);
      assert.deepEqual([server.posts().length, server.puts().length], [0, 0]);
    });

    it('blocks existing flat-rate lines, billable or not, when the marked repo has no flat-rate service', async () => {
      updateConfig(configPath, (raw) => {
        raw.freshbooks.repos['acme/widgets'] = MAPPING;
      });
      const result = await plan(lines.slice(0, 3));
      assert.equal(result.approval, null);
      assert.deepEqual(result.blocked.map((b) => [b.action, b.repo]), [['update', 'acme/widgets']]);
      assert.deepEqual(result.update, []);
      assert.deepEqual(result.skip.map((s) => s.existing_id), [603]);
      const table = await cli('plan', '--lines', linesFile(lines.slice(0, 3)), '--format', 'table');
      assert.match(table, /Cannot update: acme\/widgets has lines marked flat-rate but no flat-rate service mapped\./);
      assert.doesNotMatch(table, /601|602/);
      assert.equal(server.puts().length, 0);
    });

    it('blocks instead of guessing when the list leaves out billable or service_id', async () => {
      updateConfig(configPath, (raw) => {
        raw.freshbooks.flat_rate_prs = {};
        raw.freshbooks.flat_rate_days = {};
      });
      for (const e of server.state.entries) {
        delete e.billable;
        delete e.service_id;
      }
      const result = await plan(lines.slice(1, 3));
      assert.deepEqual([result.update, result.skip], [[], []]);
      assert.equal(result.approval, null);
      assert.deepEqual(result.blocked.map((b) => b.reason), ['the FreshBooks list did not return billable, service_id for entry 602, entry 603, so the plan cannot compare them with the lines']);
      const table = await cli('plan', '--lines', linesFile(lines.slice(1, 3)), '--format', 'table');
      assert.doesNotMatch(table, /none →|Existing entries to update/);
      assert.match(table, /Cannot update: the FreshBooks list did not return billable, service_id for entry 602, entry 603/);
      await assert.rejects(push(lines.slice(1, 3), 'deadbeefdeadbeef'), /did not return.*; nothing was created, updated or deleted/);
      assert.equal(server.puts().length, 0);
    });

    for (const [field, value] of [['is_logged', null], ['is_logged', 'true'], ['duration', null], ['started_at', '2026-10-14T99:99:99Z']]) {
      it(`blocks an update whose listed ${field} is ${JSON.stringify(value)}, and sends no PUT`, async () => {
        server.state.entries.find((e) => e.id === 601)[field] = value;
        const result = await plan(lines);
        assert.equal(result.approval, null);
        assert.deepEqual(result.update.map((u) => u.id), [602]);
        assert.deepEqual(result.blocked.map((b) => [b.action, b.reason]), [
          ['update', `the FreshBooks list returned no valid ${field} for entry 601, so the plan cannot send the full entry that a FreshBooks update requires`],
        ]);
        const table = await cli('plan', '--lines', linesFile(lines), '--format', 'table');
        assert.match(table, new RegExp(`Cannot update: the FreshBooks list returned no valid ${field} for entry 601`));
        await assert.rejects(push(lines, 'deadbeefdeadbeef'), /returned no valid.*; nothing was created, updated or deleted/);
        assert.deepEqual([server.posts().length, server.puts().length], [0, 0]);
      });
    }

    it('stops at an update whose PUT response leaves out a field it sent, as possibly changed', async () => {
      const { approval } = await plan(lines);
      const { client_id: dropped, ...listed } = snapshot(601);
      server.state.failures.push({ method: 'PUT', path: '/601', status: 200, body: { time_entry: { ...listed, billable: true } } });
      await assert.rejects(push(lines, approval), (error) => {
        assert.equal(dropped, 5);
        assert.equal(error.report.failed.changed, 'unknown');
        assert.match(error.report.failed.error, /shows entry 601 with a changed client_id; check FreshBooks before a rerun/);
        assert.deepEqual(error.report.not_attempted, [lines[1].key]);
        return true;
      });
      assert.deepEqual(server.puts().map((r) => r.path.split('/').at(-1)), ['601']);
    });

    it('allows a null client_id or project_id on an entry to update, and sends it back as null', async () => {
      Object.assign(server.state.entries.find((e) => e.id === 601), { client_id: null, project_id: null });
      await push(lines, (await plan(lines)).approval);
      const put = server.puts().find((r) => r.path.endsWith('/601'));
      assert.deepEqual([put.body.time_entry.client_id, put.body.time_entry.project_id], [null, null]);
    });

    it('blocks when the list leaves out duration or started_at, which the PUT check needs', async () => {
      delete server.state.entries.find((e) => e.id === 601).duration;
      const result = await plan(lines);
      assert.equal(result.approval, null);
      assert.match(result.blocked[0].reason, /did not return duration for entry 601/);
    });

    for (const [field, mangle] of [
      ['note', (e) => ({ ...e, note: undefined })],
      ['duration', (e) => ({ ...e, duration: 0 })],
      ['started_at', (e) => ({ ...e, started_at: '2026-10-14T00:00:00.000Z' })],
      ['client_id', (e) => ({ ...e, client_id: 6 })],
      ['project_id', (e) => ({ ...e, project_id: 41 })],
      ['is_logged', (e) => ({ ...e, is_logged: false })],
      ['service_id', (e) => ({ ...e, service_id: 9 })],
    ]) {
      it(`stops at an update whose PUT response shows a changed ${field}, as possibly changed`, async () => {
        const { approval } = await plan(lines);
        const listed = snapshot(601);
        server.state.failures.push({ method: 'PUT', path: '/601', status: 200, body: { time_entry: mangle({ ...listed, billable: true }) } });
        await assert.rejects(push(lines, approval), (error) => {
          assert.deepEqual({ ...error.report.failed, error: null }, { action: 'update', key: lines[0].key, id: 601, changed: 'unknown', error: null });
          assert.match(error.report.failed.error, new RegExp(`shows entry 601 with a changed ${field}; check FreshBooks before a rerun`));
          assert.deepEqual(error.report.updated, []);
          assert.deepEqual(error.report.not_attempted, [lines[1].key]);
          return true;
        });
        assert.deepEqual(server.puts().map((r) => r.path.split('/').at(-1)), ['601']);
      });
    }

    const ID_FIELDS = ['client_id', 'project_id', 'service_id'];

    for (const [types, listed, returned] of [['strings where it sent numbers', Number, String], ['numbers where it sent strings', String, Number]]) {
      it(`completes an update whose PUT response returns the unchanged id fields as ${types}`, async () => {
        const held601 = server.state.entries.find((e) => e.id === 601);
        for (const field of ID_FIELDS) held601[field] = listed(held601[field]);
        const { approval } = await plan(lines);
        const sent = snapshot(601);
        const response = { ...sent, billable: true, ...Object.fromEntries(ID_FIELDS.map((field) => [field, returned(sent[field])])) };
        server.state.failures.push({ method: 'PUT', path: '/601', status: 200, body: { time_entry: response } });
        const report = await push(lines, approval);
        const put = server.puts().find((r) => r.path.endsWith('/601')).body.time_entry;
        for (const field of ID_FIELDS) {
          assert.equal(typeof put[field], typeof listed(1));
          assert.notEqual(typeof response[field], typeof put[field]);
          assert.equal(String(response[field]), String(put[field]));
        }
        assert.equal(report.failed, null);
        assert.deepEqual(report.updated.map((u) => u.id), [601, 602]);
      });
    }

    for (const field of ID_FIELDS) {
      for (const [what, value] of [['another value of the other type', (v) => String(v + 1)], ['null', () => null]]) {
        it(`stops at an update whose PUT response returns the unchanged ${field} as ${what}, as possibly changed`, async () => {
          const { approval } = await plan(lines);
          const listed = snapshot(601);
          assert.equal(typeof listed[field], 'number');
          server.state.failures.push({ method: 'PUT', path: '/601', status: 200, body: { time_entry: { ...listed, billable: true, [field]: value(listed[field]) } } });
          await assert.rejects(push(lines, approval), (error) => {
            assert.deepEqual({ ...error.report.failed, error: null }, { action: 'update', key: lines[0].key, id: 601, changed: 'unknown', error: null });
            assert.match(error.report.failed.error, new RegExp(`shows entry 601 with a changed ${field}; check FreshBooks before a rerun`));
            assert.deepEqual(error.report.updated, []);
            assert.deepEqual(error.report.not_attempted, [lines[1].key]);
            return true;
          });
          assert.deepEqual(server.puts().map((r) => r.path.split('/').at(-1)), ['601']);
        });
      }
    }
  });

  describe('correcting tagged entries', () => {
    const FLAT = 11;
    const pr = (date, number, title, former, hours = 0.25, repo = 'acme/widgets') => ({
      ...line({ date, pr: number, repo, hours, label: `PR #${number}: ${title}` }), former,
    });
    const lines = [
      pr('2026-10-04', 45, 'Import', 'primary', 0.5),
      pr('2026-10-06', 46, 'New', 'primary'),
      pr('2026-10-06', 47, 'Old', 'shared', 0.5),
      pr('2026-10-06', 48, 'Small', 'shared'),
      line({ date: '2026-10-05', repo: 'acme/gadgets' }),
    ];
    const ledgerFile = () => join(box.root, 'ledger.json');
    const ids = () => server.state.entries.map((e) => e.id).sort();
    const ledger = () => JSON.parse(readFileSync(ledgerFile(), 'utf8'));
    const surplus = () => server.state.entries.push(held(802, at('2026-10-04 15:00:00'), 'General development [wbi:acme/widgets:2026-10-04]', { service_id: FLAT }));

    beforeEach(() => {
      server.state.services.push({ id: FLAT, name: 'Milestone', vis_state: 0 });
      updateConfig(configPath, (raw) => {
        raw.freshbooks.repos['acme/widgets'] = { ...MAPPING, flat_rate_service_id: FLAT };
        raw.freshbooks.repos['acme/gadgets'] = { ...MAPPING, flat_rate_service_id: FLAT };
        raw.freshbooks.flat_rate_days = { 'acme/widgets': ['2026-10-04'] };
      });
      server.state.entries.push(
        held(801, at('2026-10-04 10:00:00'), 'PR #45: Import ✨ [wbi:acme/widgets#45:2026-10-04]'),
        held(803, at('2026-10-06 09:00:00'), 'General development [wbi:acme/widgets:2026-10-06]', { duration: 2700 }),
        held(804, at('2026-10-06 10:00:00'), 'PR #47: Old [wbi:acme/widgets#47:2026-10-06]'),
        held(806, at('2026-10-05 10:00:00'), 'General development [wbi:acme/gadgets:2026-10-05]'),
        held(807, at('2026-10-06 11:00:00'), 'A call I logged by hand'),
      );
    });

    it('relabels every tagged entry, sets each to its line, and deletes a former general entry beside its line entry, under one approval', async () => {
      surplus();
      const result = await plan(lines);
      assert.deepEqual(result.blocked, []);
      assert.match(result.approval, /^[0-9a-f]{16}$/);
      assert.deepEqual(result.create.map((e) => e.key), ['acme/widgets#48:2026-10-06']);
      assert.deepEqual(result.update.map((u) => [u.id, u.rate, u.to]), [
        [801, 'hourly', { note: 'PR #45: Import', duration: 1800 }],
        [803, 'hourly', { note: 'PR #46: New', duration: 900 }],
        [804, 'hourly', { note: 'PR #47: Old', duration: 1800 }],
        [806, 'hourly', { note: 'Work on branch main' }],
      ]);
      assert.deepEqual(result.delete, [{
        key: 'acme/widgets:2026-10-04', id: 802, repo: 'acme/widgets', date: '2026-10-04', note: 'General development [wbi:acme/widgets:2026-10-04]', hours: 0.25, into: 801, via: 'tag', rate: 'hourly', billed: false, service: { from: FLAT, to: 9 },
      }]);
      assert.deepEqual(result.skip, []);
      const day = (date) => [...result.create.filter((e) => e.date === date).map((e) => e.time_entry.duration), ...result.update.filter((u) => u.date === date).map((u) => u.time_entry.duration)];
      assert.deepEqual(day('2026-10-06').reduce((sum, s) => sum + s, 0), [lines[1], lines[2], lines[3]].reduce((sum, l) => sum + l.billable_hours * 3600, 0));
      assert.match(await cli('plan', '--lines', linesFile(lines.slice(0, 1)), '--format', 'table'), /\| 801 \| ledger \|/);
      rmSync(ledgerFile());
      assert.match(await cli('plan', '--lines', linesFile(lines.slice(0, 1)), '--format', 'table'), /\| 801 \| older tag \|/);
      const table = await cli('plan', '--lines', linesFile(lines), '--format', 'table');
      assert.match(table, /## Existing entries to delete\n\n\| Date \| Note \| Hours \| Entry \| Match \| Time moves into \| Service \|\n\|---\|---\|---:\|---:\|---\|---:\|---\|\n\| 2026-10-04 \| General development \[wbi:acme\/widgets:2026-10-04\] \| 0\.25 \| 802 \| ledger \| entry 801 \| 11 → 9 \|/);
      assert.match(table, /To update: 4 existing entries, 4 note changes, 0 billable changes, 0 service changes and 3 duration changes\./);
      assert.match(table, /To delete: 1 existing entry, 0\.25 h\. Each one bills work that another entry of its day now bills in full, so its time moves into that entry\./);
      assert.match(table, /The lines bill 1\.75 h hourly over 5 entries and 0\.00 h flat-rate over 0 entries: one entry per issue or PR, repo, day and rate\./);
      assert.match(table, /Approval code: [0-9a-f]{16}/);
    });

    it('creates, then updates, then deletes after approval, reports each deleted entry with its key and id, and leaves nothing to do', async () => {
      surplus();
      const result = await plan(lines);
      const report = await push(lines, result.approval);
      const calls = server.state.log.filter((r) => r.path.includes('time_entries') && r.method !== 'GET');
      assert.deepEqual(calls.map((r) => r.method), ['POST', 'PUT', 'PUT', 'PUT', 'PUT', 'DELETE']);
      assert.equal(calls.at(-1).path, '/timetracking/business/77/time_entries/802');
      assert.deepEqual(report.deleted, [{ key: 'acme/widgets:2026-10-04', id: 802, into: 801 }]);
      assert.deepEqual([report.failed, report.not_attempted, report.deletions_not_attempted], [null, [], []]);
      assert.ok(!ids().includes(802));
      assert.ok(!Object.values(ledger().entries).flat().includes(802));
      const again = await plan(lines);
      assert.deepEqual([again.create, again.update, again.delete, again.blocked], [[], [], [], []]);
    });

    it('applies the correction in place, records every entry in the ledger, and leaves nothing to do after it', async () => {
      const before = ids();
      const report = await planAndPush(lines);
      assert.deepEqual(report.created.map((c) => c.key), ['acme/widgets#48:2026-10-06']);
      assert.deepEqual(report.updated.map((u) => u.id), [801, 803, 804, 806]);
      assert.ok(server.state.log.every((r) => r.method !== 'DELETE'));
      assert.deepEqual(ids(), [...before, report.created[0].id].sort());
      assert.ok(server.state.entries.every((e) => !/\[wbi:/i.test(e.note)));
      assert.equal(server.state.entries.find((e) => e.id === 807).note, 'A call I logged by hand');
      assert.deepEqual(JSON.parse(readFileSync(ledgerFile(), 'utf8')).entries, {
        'acme/gadgets:2026-10-05': [806],
        'acme/widgets#45:2026-10-04': [801],
        'acme/widgets#46:2026-10-06': [803],
        'acme/widgets#47:2026-10-06': [804],
        'acme/widgets#48:2026-10-06': [report.created[0].id],
      });
      const again = await plan(lines);
      assert.deepEqual([again.create, again.update, again.delete, again.blocked], [[], [], [], []]);
      assert.deepEqual(again.skip.map((s) => s.existing_id), [801, 803, 804, report.created[0].id, 806]);
      assert.equal(again.approval, approvalCode(77, [], []));
    });

    it('moves a former general entry to the rate of the line it now bills, and shows the service change', async () => {
      updateConfig(configPath, (raw) => {
        raw.freshbooks.flat_rate_prs = { 'acme/widgets': [46] };
      });
      const result = await plan(lines);
      assert.deepEqual(result.update.filter((u) => u.id === 803).map((u) => [u.rate, u.to]), [['flat-rate', { note: 'PR #46: New', service_id: FLAT, duration: 900 }]]);
      assert.match(await cli('plan', '--lines', linesFile(lines), '--format', 'table'), /\| 803 \| ledger \| 5 \| 40 \| unchanged \| 9 → 11 \|/);
    });

    it('creates nothing, changes nothing and records no guess when the ledger is lost after the correction', async () => {
      const report = await planAndPush(lines);
      rmSync(ledgerFile());
      const first = await plan(lines);
      assert.deepEqual([first.create, first.update, first.delete, first.blocked], [[], [], [], []]);
      assert.deepEqual(first.skip.map((s) => [s.existing_id, s.via, s.rate]), [801, 803, 804, report.created[0].id, 806].map((id) => [id, 'note', 'as stored']));
      assert.throws(() => readFileSync(ledgerFile()), /ENOENT/);
      assert.deepEqual(await plan(lines), first);
      assert.throws(() => readFileSync(ledgerFile()), /ENOENT/);
    });

    it('creates no shared line that an unrecorded former general entry of an earlier release may still bill', async () => {
      server.state.entries.length = 0;
      server.state.entries.push(held(900, at('2026-10-06 09:00:00'), 'PR #46: New', { duration: 2700 }));
      const result = await plan([lines[1], lines[3]]);
      assert.deepEqual([result.create, result.update, result.delete], [[], [], []]);
      assert.deepEqual(result.skip, [
        { key: 'acme/widgets#46:2026-10-06', label: 'PR #46: New', rate: 'as stored', existing_id: 900, via: 'note' },
        { key: 'acme/widgets#48:2026-10-06', label: 'PR #48: Small', rate: 'hourly', existing_id: 900, reason: 'unrecorded entry' },
      ]);
      const table = await cli('plan', '--lines', linesFile([lines[1], lines[3]]), '--format', 'table');
      assert.match(table, /- PR #48: Small `acme\/widgets#48:2026-10-06` \(may be billed in entry 900, which the ledger does not record; not created, hourly\)/);
    });

    it('records no note-only guess when a later push creates an entry beside it', async () => {
      await planAndPush(lines);
      rmSync(ledgerFile());
      await plan(lines);
      const more = [...lines, pr('2026-10-04', 49, 'Extra', null)];
      const report = await planAndPush(more);
      assert.deepEqual(report.created.map((c) => c.key), ['acme/widgets#49:2026-10-04']);
      assert.deepEqual(ledger().entries, { 'acme/widgets#49:2026-10-04': [report.created[0].id] });
      const after = await plan(more);
      assert.deepEqual([after.create, after.update, after.blocked], [[], [], []]);
      assert.deepEqual(after.skip.filter((s) => [801, 803].includes(s.existing_id)).map((s) => [s.existing_id, s.via]), [[801, 'note'], [803, 'note']]);
    });

    it('still creates a shared line whose former general time no unrecorded entry can bill', async () => {
      server.state.entries.length = 0;
      writeFileSync(ledgerFile(), JSON.stringify({ business_id: 77, entries: { 'acme/widgets#46:2026-10-06': [900] } }));
      server.state.entries.push(held(900, at('2026-10-06 09:00:00'), 'PR #46: New'), held(901, at('2026-10-06 12:00:00'), 'A call I logged by hand'));
      const result = await plan([lines[1], lines[3]]);
      assert.deepEqual(result.create.map((e) => e.key), ['acme/widgets#48:2026-10-06']);
    });

    it('keeps an issue-marked entry on the flat-rate service while its tag is dropped', async () => {
      updateConfig(configPath, (raw) => {
        raw.freshbooks.flat_rate_issues = { 'acme/widgets': [36] };
      });
      server.state.entries.push(held(820, at('2026-10-05 09:00:00'), 'Issue #36: Pages [wbi:acme/widgets#36:2026-10-05]', { service_id: FLAT }));
      const issueLine = { ...line({ date: '2026-10-05' }), kind: 'issue', issue: 36, label: 'Issue #36: Pages', key: 'acme/widgets#36:2026-10-05' };
      const all = [...lines, issueLine];
      const result = await plan(all);
      assert.deepEqual(result.update.filter((u) => u.id === 820).map((u) => [u.rate, u.via, u.to]), [['flat-rate', 'tag', { note: 'Issue #36: Pages' }]]);
      await push(all, result.approval);
      const stored = server.state.entries.find((e) => e.id === 820);
      assert.deepEqual([stored.note, stored.service_id, stored.billable], ['Issue #36: Pages', FLAT, true]);
      const table = await cli('plan', '--lines', linesFile(all), '--format', 'table');
      assert.match(table, /Nothing to create or update\./);
    });

    it('blocks a general tag that no line of the estimate can relabel, instead of leaving it on the invoice', async () => {
      server.state.entries.push(held(808, at('2026-10-07 09:00:00'), 'General development [wbi:acme/widgets:2026-10-07]'));
      const result = await plan(lines);
      assert.equal(result.approval, null);
      assert.deepEqual(result.blocked.map((b) => b.reason), ['entry 808 still carries the internal key acme/widgets:2026-10-07, but this estimate holds no work in that repo on that day to relabel it with']);
    });

    for (const [what, source] of [['no entry can lend a note', false], ['a same-day entry could lend its note', true]]) {
      it(`leaves an invoiced general tag that no line matches alone when ${what}, and lists it as left alone`, async () => {
        server.state.entries.push(held(808, at('2026-10-07 09:00:00'), 'General development [wbi:acme/widgets:2026-10-07]', { service_id: FLAT, billed: true }));
        if (source) server.state.entries.push(held(830, at('2026-10-07 11:00:00'), 'PR #50: Fix ✨ [wbi:acme/widgets#50:2026-10-07]'));
        const before = structuredClone(server.state.entries.find((e) => e.id === 808));
        const result = await plan(lines);
        assert.deepEqual(result.blocked, []);
        assert.ok(result.update.every((u) => u.id !== 808));
        assert.deepEqual(result.kept.filter((k) => k.id === 808), [{ key: 'acme/widgets:2026-10-07', id: 808, hours: 0.25, reason: 'invoiced' }]);
        assert.match(await cli('plan', '--lines', linesFile(lines), '--format', 'table'), /- entry 808 `acme\/widgets:2026-10-07` \(0\.25 h, on an invoice, so the plan leaves its note and service as they are\)/);
        await push(lines, result.approval);
        assert.ok(server.puts().every((p) => !p.path.endsWith('/808')));
        assert.deepEqual(server.state.entries.find((e) => e.id === 808), before);
      });
    }

    it('leaves an invoiced tagged PR entry that no line matches alone, and blocks one with no boolean billed field', async () => {
      server.state.entries.push(held(830, at('2026-10-07 11:00:00'), 'PR #50: Fix ✨ [wbi:acme/widgets#50:2026-10-07]', { billed: true }));
      const result = await plan(lines);
      assert.deepEqual(result.blocked, []);
      assert.ok(result.update.every((u) => u.id !== 830));
      assert.deepEqual(result.kept.filter((k) => k.id === 830), [{ key: 'acme/widgets#50:2026-10-07', id: 830, hours: 0.25, reason: 'invoiced' }]);
      delete server.state.entries.find((e) => e.id === 830).billed;
      const unknown = await plan(lines);
      assert.equal(unknown.approval, null);
      assert.deepEqual(unknown.blocked.map((b) => b.reason), ['the FreshBooks list returned no boolean billed field for entry 830, which carries or is recorded for acme/widgets#50:2026-10-07, so the plan cannot tell whether it is on an invoice and cannot change it']);
    });

    it('relabels a general tag that no line can relabel from a tagged PR entry of the same repo and day, and keeps everything else', async () => {
      updateConfig(configPath, (raw) => {
        raw.freshbooks.flat_rate_days = { 'acme/widgets': ['2026-10-04', '2026-10-07'] };
      });
      server.state.entries.push(
        held(808, at('2026-10-07 09:00:00'), 'General development [wbi:acme/widgets:2026-10-07]', { service_id: FLAT, billable: false, duration: 5400 }),
        held(830, at('2026-10-07 11:00:00'), 'PR #50: Fix ✨ [wbi:acme/widgets#50:2026-10-07]'),
      );
      const result = await plan(lines);
      assert.deepEqual(result.blocked, []);
      assert.match(result.approval, /^[0-9a-f]{16}$/);
      const relabel = result.update.find((u) => u.id === 808);
      assert.deepEqual(
        [relabel.key, relabel.rate, relabel.via, relabel.relabelled_from, relabel.from, relabel.to],
        ['acme/widgets:2026-10-07', 'flat-rate', 'same-day', 830, { note: 'General development [wbi:acme/widgets:2026-10-07]' }, { note: 'PR #50: Fix ✨' }],
      );
      assert.deepEqual(relabel.time_entry, {
        is_logged: true, started_at: at('2026-10-07 09:00:00'), duration: 5400, note: 'PR #50: Fix ✨', client_id: 5, project_id: 40, service_id: FLAT, billable: false,
      });
      assert.equal(result.update.find((u) => u.id === 830).via, 'tag');
      const table = await cli('plan', '--lines', linesFile(lines), '--format', 'table');
      assert.match(table, /\| 808 \| relabelled from same-day entry 830 \|/);
      await push(lines, result.approval);
      const stored = server.state.entries.find((e) => e.id === 808);
      assert.deepEqual([stored.note, stored.billable, stored.service_id, stored.duration, stored.started_at], ['PR #50: Fix ✨', false, FLAT, 5400, at('2026-10-07 09:00:00')]);
      assert.ok(server.state.entries.every((e) => !/\[wbi:|acme\/widgets[#:]/.test(e.note)));
      assert.deepEqual(ledger().entries['acme/widgets:2026-10-07'], [808]);
      assert.deepEqual(ledger().entries['acme/widgets#50:2026-10-07'], [830]);
    });

    it('moves a relabelled former general entry on an unmarked day from the flat-rate service to the hourly one', async () => {
      server.state.entries.push(
        held(808, at('2026-10-07 09:00:00'), 'General development [wbi:acme/widgets:2026-10-07]', { service_id: FLAT }),
        held(830, at('2026-10-07 11:00:00'), 'PR #50: Fix ✨ [wbi:acme/widgets#50:2026-10-07]'),
      );
      const result = await plan(lines);
      const relabel = result.update.find((u) => u.id === 808);
      assert.deepEqual([relabel.rate, relabel.from.service_id, relabel.to], ['hourly', FLAT, { note: 'PR #50: Fix ✨', service_id: 9 }]);
      await push(lines, result.approval);
      const stored = server.state.entries.find((e) => e.id === 808);
      assert.deepEqual([stored.note, stored.service_id, stored.billable], ['PR #50: Fix ✨', 9, true]);
      const again = await plan(lines);
      assert.deepEqual([again.update, again.blocked], [[], []]);
    });

    it('still blocks when the only PR entries are untagged, of another repo, or of another day', async () => {
      server.state.entries.push(
        held(808, at('2026-10-07 09:00:00'), 'General development [wbi:acme/widgets:2026-10-07]'),
        held(840, at('2026-10-07 10:00:00'), 'PR #50: Hand', { duration: 7200 }),
        held(841, at('2026-10-07 11:00:00'), 'PR #50: Other [wbi:acme/gadgets#50:2026-10-07]', { duration: 7200 }),
        held(842, at('2026-10-07 12:00:00'), 'PR #50: Later [wbi:acme/widgets#50:2026-10-08]', { duration: 7200 }),
        held(843, at('2026-10-07 13:00:00'), 'General development [wbi:acme/widgets:2026-10-07]', { duration: 7200 }),
      );
      const result = await plan(lines);
      assert.equal(result.approval, null);
      assert.deepEqual(result.blocked.map((b) => b.reason), [
        'entry 808 still carries the internal key acme/widgets:2026-10-07, but this estimate holds no work in that repo on that day to relabel it with',
        'entry 843 still carries the internal key acme/widgets:2026-10-07, but this estimate holds no work in that repo on that day to relabel it with',
      ]);
      assert.ok(result.update.every((u) => ![808, 843].includes(u.id)));
      assert.throws(() => readFileSync(ledgerFile()), /ENOENT/);
    });

    it('relabels from the longest same-day entry, and the lowest id on a tie', async () => {
      server.state.entries.push(
        held(808, at('2026-10-07 09:00:00'), 'General development [wbi:acme/widgets:2026-10-07]'),
        held(831, at('2026-10-07 10:00:00'), 'PR #50: Short [wbi:acme/widgets#50:2026-10-07]', { duration: 900 }),
        held(833, at('2026-10-07 11:00:00'), 'PR #52: Tie [wbi:acme/widgets#52:2026-10-07]', { duration: 1800 }),
        held(832, at('2026-10-07 12:00:00'), 'Issue #7: Docs [wbi:acme/widgets#7:2026-10-07]', { duration: 1800 }),
      );
      const result = await plan(lines);
      assert.deepEqual(result.blocked, []);
      assert.match(result.approval, /^[0-9a-f]{16}$/);
      const relabel = result.update.find((u) => u.id === 808);
      assert.deepEqual([relabel.rate, relabel.relabelled_from, relabel.to], ['hourly', 832, { note: 'Issue #7: Docs' }]);
      await push(lines, result.approval);
      assert.equal(server.state.entries.find((e) => e.id === 808).note, 'Issue #7: Docs');
      assert.ok(server.state.entries.every((e) => !/\[wbi:/i.test(e.note)));
    });

    it('blocks a tagged entry whose note without its key is empty or still holds an internal key, and lends neither note', async () => {
      server.state.entries.push(
        held(808, at('2026-10-07 09:00:00'), 'General development [wbi:acme/widgets:2026-10-07]'),
        held(832, at('2026-10-07 12:00:00'), 'Issue #7: Docs [wbi:acme/widgets#7:2026-10-07]', { duration: 1800 }),
        held(834, at('2026-10-07 13:00:00'), '[wbi:acme/widgets#53:2026-10-07]', { duration: 3600 }),
        held(835, at('2026-10-07 14:00:00'), 'PR #54: Odd [wbi:acme] [wbi:acme/widgets#54:2026-10-07]', { duration: 3600 }),
      );
      const result = await plan(lines);
      assert.equal(result.approval, null);
      assert.deepEqual(result.blocked.map((b) => b.reason), [
        'entry 834 still carries the internal key acme/widgets#53:2026-10-07, but its note without that key is empty or still holds an internal key, so the plan has no label to give it',
        'entry 835 still carries the internal key acme/widgets#54:2026-10-07, but its note without that key is empty or still holds an internal key, so the plan has no label to give it',
      ]);
      assert.ok(result.update.every((u) => ![834, 835].includes(u.id)));
      const relabel = result.update.find((u) => u.id === 808);
      assert.deepEqual([relabel.rate, relabel.relabelled_from, relabel.to], ['hourly', 832, { note: 'Issue #7: Docs' }]);
    });

    it('still blocks when the only same-day entry belongs to another project', async () => {
      server.state.entries.push(
        held(808, at('2026-10-07 09:00:00'), 'General development [wbi:acme/widgets:2026-10-07]'),
        held(850, at('2026-10-07 10:00:00'), 'PR #50: Elsewhere [wbi:acme/widgets#50:2026-10-07]', { project_id: 41, client_id: 6 }),
      );
      const result = await plan(lines);
      assert.equal(result.approval, null);
      assert.deepEqual(result.blocked.map((b) => b.reason), ['entry 808 still carries the internal key acme/widgets:2026-10-07, but this estimate holds no work in that repo on that day to relabel it with']);
      assert.ok(result.update.every((u) => u.id !== 808));
    });

    it('never lends the note of an entry with no valid id or no finite duration', async () => {
      server.state.entries.push(
        held(808, at('2026-10-07 09:00:00'), 'General development [wbi:acme/widgets:2026-10-07]'),
        held(832, at('2026-10-07 12:00:00'), 'Issue #7: Docs [wbi:acme/widgets#7:2026-10-07]', { duration: 1800 }),
        held(0, at('2026-10-07 13:00:00'), 'PR #60: Zero [wbi:acme/widgets#60:2026-10-07]', { duration: 7200 }),
        held(829, at('2026-10-07 14:00:00'), 'PR #61: Text [wbi:acme/widgets#61:2026-10-07]', { duration: '9999' }),
      );
      const result = await plan(lines);
      assert.equal(result.approval, null);
      const relabel = result.update.find((u) => u.id === 808);
      assert.deepEqual([relabel.via, relabel.relabelled_from, relabel.to], ['same-day', 832, { note: 'Issue #7: Docs' }]);
    });

    it('leaves a tagged entry of a repo or day outside the estimate alone', async () => {
      server.state.entries.push(
        held(809, at('2026-10-06 12:00:00'), 'PR #9: Else [wbi:acme/other#9:2026-10-06]'),
        held(810, at('2026-10-06 12:30:00'), 'PR #9: Late [wbi:acme/widgets#9:2026-11-01]'),
        held(811, at('2026-10-06 13:00:00'), 'PR #9: Early [wbi:acme/widgets#9:2026-09-30]'),
      );
      const result = await plan(lines);
      assert.ok(result.update.every((u) => ![809, 810, 811].includes(u.id)));
      assert.deepEqual(result.blocked, []);
    });
  });

  describe('flat-rate marks for former general entries', () => {
    const FLAT = 11;
    const DAY = 'acme/widgets:2026-10-23';
    const lines = [line({ date: '2026-10-22', pr: 12 }), line({ date: '2026-10-24', pr: 13 })];
    const ledgerFile = () => join(box.root, 'ledger.json');
    const flatRate = async (...args) => JSON.parse(await cli('flat-rate', '--lines', linesFile(lines), ...args));
    const days = () => JSON.parse(readFileSync(configPath, 'utf8')).freshbooks.flat_rate_days;
    const entry = (id) => server.state.entries.find((e) => e.id === id);

    beforeEach(() => {
      server.state.services.push({ id: FLAT, name: 'Milestone', vis_state: 0 });
      updateConfig(configPath, (raw) => {
        raw.freshbooks.repos['acme/widgets'] = { ...MAPPING, flat_rate_service_id: FLAT };
      });
      writeFileSync(ledgerFile(), JSON.stringify({
        business_id: 77,
        entries: {
          'acme/widgets#12:2026-10-22': [860],
          'acme/widgets#13:2026-10-24': [861],
          [DAY]: [870],
          'acme/other:2026-10-23': [872],
          'acme/widgets:2026-09-30': [873],
          'acme/widgets:2026-10-25': [999],
        },
      }));
      server.state.entries.push(
        held(860, at('2026-10-22 10:00:00'), 'PR #12: Work'),
        held(861, at('2026-10-24 10:00:00'), 'PR #13: Work'),
        held(870, at('2026-10-23 09:00:00'), 'PR #45: LXXVAR import', { duration: 5400, billable: false }),
        held(872, at('2026-10-23 10:00:00'), 'Other repo'),
        held(873, at('2026-10-23 11:00:00'), 'Before the range'),
      );
    });

    it('offers each former general entry that FreshBooks holds by ledger or tag, with its note, day and hours', async () => {
      server.state.entries.push(held(871, at('2026-10-22 09:00:00'), 'General development [wbi:acme/widgets:2026-10-22]', { duration: 1800 }));
      const out = await flatRate();
      assert.deepEqual(out.items.map((i) => i.ref), ['acme/widgets#12', 'acme/widgets#13', DAY, 'acme/widgets:2026-10-22']);
      assert.deepEqual(out.items.slice(2), [
        { ref: DAY, kind: 'general', repo: 'acme/widgets', entries: [870], label: 'PR #45: LXXVAR import on 2026-10-23', flat_rate: false, billable_hours: 1.5, description: 'hourly, former general entry 870, 1.50 h' },
        { ref: 'acme/widgets:2026-10-22', kind: 'general', repo: 'acme/widgets', entries: [871], label: 'General development [wbi:acme/widgets:2026-10-22] on 2026-10-22', flat_rate: false, billable_hours: 0.5, description: 'hourly, former general entry 871, 0.50 h' },
      ]);
      const before = readFileSync(configPath, 'utf8');
      for (const ref of ['acme/widgets:2026-10-25', 'acme/other:2026-10-23', 'acme/widgets:2026-09-30']) {
        await assert.rejects(flatRate('--mark', ref), /nor a former general entry that FreshBooks holds for it; nothing was saved/);
      }
      assert.equal(readFileSync(configPath, 'utf8'), before);
    });

    it('lists a day once, as its general line, when the lines still hold one', async () => {
      const withLine = [...lines, line({ date: '2026-10-23' })];
      const out = JSON.parse(await cli('flat-rate', '--lines', linesFile(withLine)));
      assert.deepEqual(out.items.filter((i) => i.ref === DAY).map((i) => [i.label, i.description]), [['Work on branch main on 2026-10-23', 'hourly, 1 line(s), 0.25 h']]);
    });

    it('moves a marked former general entry to the flat-rate service, keeps its billable flag and note, and leaves nothing to do after the push', async () => {
      const hourly = await plan(lines);
      assert.deepEqual([hourly.update, hourly.blocked], [[], []]);
      assert.deepEqual(hourly.skip.find((s) => s.existing_id === 870), { key: DAY, label: 'PR #45: LXXVAR import', rate: 'hourly', existing_id: 870 });
      const marked = await flatRate('--mark', DAY);
      assert.deepEqual(days(), { 'acme/widgets': ['2026-10-23'] });
      assert.deepEqual(marked.items.find((i) => i.ref === DAY).description, 'flat-rate (saved mark), former general entry 870, 1.50 h');
      const result = await plan(lines);
      assert.notEqual(result.approval, hourly.approval);
      assert.deepEqual(result.create, []);
      assert.deepEqual(result.update.map(({ key, id, rate, via, from, to, hours }) => ({ key, id, rate, via, from, to, hours })), [
        { key: DAY, id: 870, rate: 'flat-rate', via: 'ledger', from: { service_id: 9 }, to: { service_id: FLAT }, hours: 1.5 },
      ]);
      const table = await cli('plan', '--lines', linesFile(lines), '--format', 'table');
      assert.match(table, /\| 2026-10-23 \| PR #45: LXXVAR import \| 1\.50 \| flat-rate \(saved mark\) \| 870 \| ledger \| 5 \| 40 \| unchanged \| 9 → 11 \|/);
      await push(lines, result.approval);
      assert.deepEqual(server.puts().map((p) => p.body.time_entry), [
        { is_logged: true, started_at: at('2026-10-23 09:00:00'), duration: 5400, note: 'PR #45: LXXVAR import', client_id: 5, project_id: 40, service_id: FLAT, billable: false },
      ]);
      assert.deepEqual([entry(870).service_id, entry(870).billable, entry(870).note], [FLAT, false, 'PR #45: LXXVAR import']);
      const again = await plan(lines);
      assert.deepEqual([again.create, again.update, again.blocked], [[], [], []]);
      assert.deepEqual(again.skip.find((s) => s.existing_id === 870).rate, 'flat-rate');
      assert.ok([872, 873].every((id) => entry(id).service_id === 9));
    });

    it('moves the entry back to the hourly service when the mark is cleared', async () => {
      await flatRate('--mark', DAY);
      await planAndPush(lines);
      const flat = await plan(lines);
      const cleared = await flatRate('--clear', DAY);
      assert.deepEqual(cleared.cleared, [DAY]);
      assert.deepEqual(days(), {});
      const result = await plan(lines);
      assert.notEqual(result.approval, flat.approval);
      assert.deepEqual(result.update.map(({ id, rate, from, to }) => ({ id, rate, from, to })), [{ id: 870, rate: 'hourly', from: { service_id: FLAT }, to: { service_id: 9 } }]);
      await push(lines, result.approval);
      assert.deepEqual([entry(870).service_id, entry(870).billable, entry(870).note], [9, false, 'PR #45: LXXVAR import']);
      const again = await plan(lines);
      assert.deepEqual([again.create, again.update, again.blocked], [[], [], []]);
    });

    it('leaves a marked former general entry on an invoice on its service, lists it as left alone, and blocks one with no boolean billed field', async () => {
      entry(870).billed = true;
      const before = structuredClone(entry(870));
      await flatRate('--mark', DAY);
      const result = await plan(lines);
      assert.deepEqual([result.create, result.update, result.blocked], [[], [], []]);
      assert.deepEqual(result.kept.filter((k) => k.id === 870), [{ key: DAY, id: 870, hours: 1.5, reason: 'invoiced' }]);
      assert.ok(result.skip.every((s) => s.existing_id !== 870));
      assert.match(await cli('plan', '--lines', linesFile(lines), '--format', 'table'), /- entry 870 `acme\/widgets:2026-10-23` \(1\.50 h, on an invoice, so the plan leaves its note and service as they are\)/);
      await push(lines, result.approval);
      assert.deepEqual([server.puts().length, entry(870)], [0, before]);
      delete entry(870).billed;
      const unknown = await plan(lines);
      assert.equal(unknown.approval, null);
      assert.deepEqual(unknown.blocked.map((b) => b.reason), [`the FreshBooks list returned no boolean billed field for entry 870, which carries or is recorded for ${DAY}, so the plan cannot tell whether it is on an invoice and cannot change it`]);
    });

    it('blocks a marked former general entry while its repo has no flat-rate service', async () => {
      await flatRate('--mark', DAY);
      updateConfig(configPath, (raw) => {
        raw.freshbooks.repos['acme/widgets'] = MAPPING;
      });
      const result = await plan(lines);
      assert.equal(result.approval, null);
      assert.deepEqual(result.blocked.map((b) => [b.action, b.reason]), [['update', 'acme/widgets has lines marked flat-rate but no flat-rate service mapped. Map one with map.sh --flat-rate-service, or clear the marks with flat-rate.sh']]);
      await assert.rejects(push(lines, 'deadbeefdeadbeef'), /no flat-rate service mapped/);
      assert.equal(server.puts().length, 0);
    });

    it('blocks a marked former general entry that still carries its tag while its repo has no flat-rate service', async () => {
      updateConfig(configPath, (raw) => {
        raw.freshbooks.repos['acme/widgets'] = MAPPING;
        raw.freshbooks.flat_rate_days = { 'acme/widgets': ['2026-10-22'] };
      });
      server.state.entries.push(
        held(871, at('2026-10-22 09:00:00'), 'General development [wbi:acme/widgets:2026-10-22]', { duration: 1800 }),
        held(876, at('2026-10-22 11:00:00'), 'PR #46: LXX variant [wbi:acme/widgets#46:2026-10-22]', { duration: 3600 }),
      );
      const result = await plan(lines);
      assert.equal(result.approval, null);
      assert.deepEqual(result.blocked.map((b) => b.reason), ['acme/widgets has lines marked flat-rate but no flat-rate service mapped. Map one with map.sh --flat-rate-service, or clear the marks with flat-rate.sh']);
      assert.ok(result.update.every((u) => u.id !== 871));
    });

    it('blocks a former general entry to update when the list leaves out a field of the full entry or of the compare', async () => {
      await flatRate('--mark', DAY);
      delete entry(870).client_id;
      assert.match((await plan(lines)).blocked.map((b) => b.reason).join('\n'), /did not return client_id for entry 870, so the plan cannot send the full entry/);
      entry(870).client_id = 5;
      delete entry(870).service_id;
      const result = await plan(lines);
      assert.equal(result.approval, null);
      assert.match(result.blocked.map((b) => b.reason).join('\n'), /did not return service_id for entry 870/);
    });

    it('blocks a former general entry to move whose stored note holds a malformed internal key, and gives no approval code', async () => {
      entry(870).note = 'PR #45: LXXVAR [wbi:Acme Widgets:2026-10-23]';
      assert.deepEqual((await plan(lines)).blocked, []);
      await flatRate('--mark', DAY);
      const result = await plan(lines);
      assert.equal(result.approval, null);
      assert.deepEqual(result.blocked.map((b) => b.reason), ['entry 870, recorded for acme/widgets:2026-10-23, has no note or a note that holds an internal key, so the plan cannot send it back to FreshBooks as it is']);
      assert.ok(result.update.every((u) => u.id !== 870));
      await assert.rejects(push(lines, 'deadbeefdeadbeef'), /holds an internal key.*nothing was created, updated or deleted/);
      assert.equal(server.puts().length, 0);
    });

    it('blocks a former general entry to move whose stored note is null, names the entry, and gives no approval code', async () => {
      entry(870).note = null;
      assert.deepEqual((await plan(lines)).blocked, []);
      await flatRate('--mark', DAY);
      const result = await plan(lines);
      assert.equal(result.approval, null);
      assert.deepEqual(result.blocked.map((b) => b.reason), ['entry 870, recorded for acme/widgets:2026-10-23, has no note or a note that holds an internal key, so the plan cannot send it back to FreshBooks as it is']);
      assert.ok(result.update.every((u) => u.id !== 870));
      await assert.rejects(push(lines, 'deadbeefdeadbeef'), /entry 870.*has no note.*nothing was created, updated or deleted/);
      assert.equal(server.puts().length, 0);
    });

    it('offers and plans a former general entry on a day of the range that holds no line', async () => {
      const EARLY = 'acme/widgets:2026-10-02';
      const ledger = JSON.parse(readFileSync(ledgerFile(), 'utf8'));
      writeFileSync(ledgerFile(), JSON.stringify({ ...ledger, entries: { ...ledger.entries, [EARLY]: [880] } }));
      server.state.entries.push(held(880, at('2026-10-02 09:00:00'), 'Issue #7: Early work', { duration: 1800 }));
      const out = await flatRate('--mark', EARLY);
      assert.deepEqual(out.items.find((i) => i.ref === EARLY).description, 'flat-rate (saved mark), former general entry 880, 0.50 h');
      const result = await plan(lines);
      assert.deepEqual(result.update.map(({ id, rate, to }) => ({ id, rate, to })), [{ id: 880, rate: 'flat-rate', to: { service_id: FLAT } }]);
      await push(lines, result.approval);
      assert.equal(entry(880).service_id, FLAT);
    });

    it('relabels a marked former general entry that still carries its tag and moves it to the flat-rate service in one update', async () => {
      updateConfig(configPath, (raw) => {
        raw.freshbooks.flat_rate_days = { 'acme/widgets': ['2026-10-22'] };
      });
      server.state.entries.push(
        held(871, at('2026-10-22 09:00:00'), 'General development [wbi:acme/widgets:2026-10-22]', { duration: 1800 }),
        held(876, at('2026-10-22 11:00:00'), 'PR #46: LXX variant [wbi:acme/widgets#46:2026-10-22]', { duration: 3600 }),
      );
      const result = await plan(lines);
      const relabel = result.update.find((u) => u.id === 871);
      assert.deepEqual([relabel.rate, relabel.via, relabel.from, relabel.to], [
        'flat-rate', 'same-day', { note: 'General development [wbi:acme/widgets:2026-10-22]', service_id: 9 }, { note: 'PR #46: LXX variant', service_id: FLAT },
      ]);
      await push(lines, result.approval);
      assert.deepEqual([entry(871).note, entry(871).service_id, entry(871).billable], ['PR #46: LXX variant', FLAT, true]);
      const again = await plan(lines);
      assert.deepEqual([again.update, again.blocked], [[], []]);
    });
  });

  describe('durations', () => {
    const FLAT = 11;
    const ledgerFile = () => join(box.root, 'ledger.json');
    const writeLedger = (entries) => writeFileSync(ledgerFile(), JSON.stringify({ business_id: 77, entries }));
    const entryOf = (id) => server.state.entries.find((e) => e.id === id);
    const pr = (date, number, hours, former = null) => ({ ...line({ date, pr: number, hours }), former });
    const durations = (result) => Object.fromEntries(result.update.filter((u) => 'duration' in u.to).map((u) => [u.id, [u.from.duration, u.to.duration]]));

    beforeEach(() => {
      server.state.services.push({ id: FLAT, name: 'Milestone', vis_state: 0 });
      updateConfig(configPath, (raw) => {
        raw.freshbooks.repos['acme/widgets'] = { ...MAPPING, flat_rate_service_id: FLAT };
      });
    });

    it('sets a ledger or tag matched entry to the hours of its line, shows the old and new hours, and binds them in the code', async () => {
      const lines = [pr('2026-10-14', 12, 0.3), pr('2026-10-15', 13, 0.5)];
      writeLedger({ [lines[0].key]: [901] });
      server.state.entries.push(
        held(901, lines[0].first_work, 'PR #12: Work', { duration: 1800 }),
        held(902, lines[1].first_work, 'PR #13: Work [wbi:acme/widgets#13:2026-10-15]', { duration: 900 }),
      );
      const result = await plan(lines);
      assert.deepEqual(result.update.map(({ id, via, from, to }) => [id, via, from, to]), [
        [901, 'ledger', { duration: 1800 }, { duration: 1080 }],
        [902, 'tag', { note: 'PR #13: Work [wbi:acme/widgets#13:2026-10-15]', duration: 900 }, { note: 'PR #13: Work', duration: 1800 }],
      ]);
      const table = await cli('plan', '--lines', linesFile(lines), '--format', 'table');
      assert.match(table, /\| 2026-10-14 \| PR #12: Work \| 0\.50 → 0\.30 \| hourly \| 901 \| ledger \|/);
      assert.match(table, /\| 0\.25 → 0\.50 \| hourly \| 902 \| ledger \|/);
      assert.match(table, /To update: 2 existing entries, 1 note change, 0 billable changes, 0 service changes and 2 duration changes\. The date stays as it is\./);
      assert.match(table, /Duration changes, hourly: 0\.75 h → 0\.80 h over 2 entries\./);
      assert.doesNotMatch(table, /Duration changes, flat-rate/);
      entryOf(901).duration = 1200;
      await assert.rejects(push(lines, result.approval), /does not match the current plan/);
      entryOf(901).duration = 1800;
      const report = await push(lines, result.approval);
      assert.deepEqual(server.puts().map((r) => [r.path.split('/').at(-1), r.body.time_entry.duration, r.body.time_entry.started_at]), [
        ['901', 1080, lines[0].first_work], ['902', 1800, lines[1].first_work],
      ]);
      assert.deepEqual(report.updated.map((u) => [u.id, u.to.duration]), [[901, 1080], [902, 1800]]);
      const again = await plan(lines);
      assert.deepEqual([again.update, again.blocked], [[], []]);
    });

    it('never changes the duration of an entry matched by note only, or of an entry neither recorded nor tagged', async () => {
      const lines = [pr('2026-10-14', 12, 0.3), pr('2026-10-15', 13, 0.5)];
      server.state.entries.push(
        held(911, lines[0].first_work, 'PR #12: Work', { duration: 1800 }),
        held(912, lines[1].first_work, 'PR #13 by hand', { duration: 7200 }),
      );
      const result = await plan(lines);
      assert.deepEqual(result.update, []);
      assert.deepEqual(result.skip.map((s) => [s.existing_id, s.via]), [[911, 'note']]);
      assert.deepEqual(result.create.map((e) => e.key), [lines[1].key]);
      await push(lines, result.approval);
      assert.deepEqual([entryOf(911).duration, entryOf(912).duration, server.puts().length], [1800, 7200, 0]);
    });

    it('bills each line of a former general day once: its own entry keeps the whole time, the former general entry goes, and a line with no entry gets one', async () => {
      const lines = [pr('2026-10-20', 20, 0.5, 'primary'), pr('2026-10-20', 21, 0.4, 'shared'), pr('2026-10-20', 22, 0.1, 'shared')];
      writeLedger({ [lines[0].key]: [921], [lines[1].key]: [922], 'acme/widgets:2026-10-20': [923] });
      server.state.entries.push(
        held(921, lines[0].first_work, 'PR #20: Work', { duration: 3600 }),
        held(922, lines[1].first_work, 'PR #21: Work', { duration: 900 }),
        held(923, at('2026-10-20 15:00:00'), 'PR #20: Work', { duration: 2700 }),
      );
      const result = await plan(lines);
      assert.deepEqual(durations(result), { 921: [3600, 1800], 922: [900, 1440] });
      assert.deepEqual(result.delete.map((d) => [d.id, d.key, d.into, d.hours, d.via]), [[923, 'acme/widgets:2026-10-20', 921, 0.75, 'ledger']]);
      assert.deepEqual(result.create.map((e) => [e.key, e.time_entry.duration]), [[lines[2].key, 360]]);
      const planned = [...result.create.map((e) => e.time_entry.duration), ...result.update.map((u) => u.time_entry.duration)];
      assert.equal(planned.reduce((sum, s) => sum + s, 0), lines.reduce((sum, l) => sum + l.billable_hours * 3600, 0));
      assert.deepEqual([result.skip, result.kept, result.blocked], [[], [], []]);
    });

    it('makes the former general entry the entry of a primary line that has none of its own', async () => {
      const lines = [pr('2026-10-21', 30, 0.5, 'primary'), pr('2026-10-21', 31, 0.5, 'shared')];
      writeLedger({ [lines[1].key]: [932], 'acme/widgets:2026-10-21': [931] });
      server.state.entries.push(
        held(931, at('2026-10-21 15:00:00'), 'PR #30: Work', { duration: 3600 }),
        held(932, lines[1].first_work, 'PR #31: Work', { duration: 900 }),
      );
      const result = await plan(lines);
      assert.deepEqual(durations(result), { 931: [3600, 1800], 932: [900, 1800] });
      assert.deepEqual(result.update.map((u) => [u.id, u.key]), [[931, 'acme/widgets:2026-10-21'], [932, lines[1].key]]);
      assert.deepEqual([result.create, result.delete, result.skip], [[], [], []]);
    });

    it('gives a former line its whole hours when its day has no former general entry', async () => {
      const lines = [pr('2026-10-22', 40, 0.5, 'primary')];
      writeLedger({ [lines[0].key]: [941] });
      server.state.entries.push(held(941, lines[0].first_work, 'PR #40: Work', { duration: 900 }));
      assert.deepEqual(durations(await plan(lines)), { 941: [900, 1800] });
    });

    it('keeps the duration of a former general entry that no line bills, and lists it', async () => {
      const lines = [pr('2026-10-14', 12, 0.25)];
      writeLedger({ 'acme/widgets:2026-10-04': [951] });
      server.state.entries.push(
        held(951, at('2026-10-04 10:00:00'), 'PR #45: Import', { duration: 1800 }),
        held(952, at('2026-10-05 10:00:00'), 'General development [wbi:acme/widgets:2026-10-05]', { duration: 2700 }),
        held(953, at('2026-10-05 11:00:00'), 'PR #50: Side [wbi:acme/widgets#50:2026-10-05]', { duration: 3600 }),
      );
      const result = await plan(lines);
      assert.deepEqual(result.blocked, []);
      assert.deepEqual(result.update.map((u) => [u.id, Object.keys(u.to)]), [[952, ['note']], [953, ['note']]]);
      assert.deepEqual(result.kept, [
        { key: 'acme/widgets:2026-10-05', id: 952, hours: 0.75, reason: 'no line' },
        { key: 'acme/widgets#50:2026-10-05', id: 953, hours: 1, reason: 'no line' },
        { key: 'acme/widgets:2026-10-04', id: 951, hours: 0.5, reason: 'no line' },
      ]);
      const table = await cli('plan', '--lines', linesFile(lines), '--format', 'table');
      assert.match(table, /Duration kept as FreshBooks holds it: 3 entries\.\n- entry 952 `acme\/widgets:2026-10-05` \(0\.75 h, no line holds its time\)\n/);
      await push(lines, result.approval);
      assert.deepEqual([951, 952, 953].map((id) => entryOf(id).duration), [1800, 2700, 3600]);
    });

    it('keeps and lists a recorded PR entry that no line matches, but never an unrecorded one or one outside the range', async () => {
      const lines = [pr('2026-10-14', 12, 0.25)];
      writeLedger({ 'acme/widgets#779:2026-10-05': [955], 'acme/widgets#12:2026-10-14': [956], 'acme/widgets#9:2026-09-30': [957] });
      server.state.entries.push(
        held(955, at('2026-10-05 10:00:00'), 'Issue #779: Cache', { duration: 900 }),
        held(956, lines[0].first_work, 'PR #12: Work', { duration: 900 }),
        held(957, at('2026-09-30 10:00:00'), 'PR #9: Old', { duration: 900 }),
        held(958, at('2026-10-06 10:00:00'), 'Mike by hand', { duration: 3600 }),
      );
      const result = await plan(lines);
      assert.deepEqual(result.kept, [{ key: 'acme/widgets#779:2026-10-05', id: 955, hours: 0.25, reason: 'no line' }]);
      assert.deepEqual([result.update, result.blocked], [[], []]);
    });

    it('lists no orphan as kept when the plan blocks it as incomplete', async () => {
      const lines = [pr('2026-10-14', 12, 0.25)];
      server.state.entries.push(
        held(981, at('2026-10-05 10:00:00'), 'General development [wbi:acme/widgets:2026-10-05]'),
        held(982, at('2026-10-05 11:00:00'), 'PR #50: Side [wbi:acme/widgets#50:2026-10-05]'),
      );
      delete entryOf(981).client_id;
      const result = await plan(lines);
      assert.equal(result.approval, null);
      assert.match(result.blocked.map((b) => b.reason).join('\n'), /did not return client_id for entry 981/);
      assert.deepEqual(result.kept.map((k) => k.id), [982]);
    });

    it('keeps the line entry of a day that holds several former general entries, and deletes those entries into it', async () => {
      const lines = [pr('2026-10-20', 20, 0.5, 'primary')];
      writeLedger({ [lines[0].key]: [999], 'acme/widgets:2026-10-20': [992, 993] });
      server.state.entries.push(
        held(999, lines[0].first_work, 'PR #20: Work', { duration: 3600 }),
        held(992, at('2026-10-20 15:00:00'), 'PR #20: Work', { duration: 900 }),
        held(993, at('2026-10-20 16:00:00'), 'PR #20: Work', { duration: 900 }),
      );
      const result = await plan(lines);
      assert.deepEqual(durations(result), { 999: [3600, 1800] });
      assert.deepEqual(result.delete.map((d) => [d.id, d.into]), [[992, 999], [993, 999]]);
      assert.deepEqual(result.kept, []);
    });

    it('keeps the former general entry with the lowest id when the line has none of its own', async () => {
      const lines = [pr('2026-10-20', 20, 0.5, 'primary')];
      writeLedger({ 'acme/widgets:2026-10-20': [995, 994] });
      server.state.entries.push(
        held(995, at('2026-10-20 15:00:00'), 'PR #20: Work', { duration: 900 }),
        held(994, at('2026-10-20 16:00:00'), 'PR #20: Work', { duration: 900 }),
      );
      const result = await plan(lines);
      assert.deepEqual(durations(result), { 994: [900, 1800] });
      assert.deepEqual(result.delete.map((d) => [d.id, d.into]), [[995, 994]]);
    });

    it('keeps the entry with the lowest id of a line that has several, and deletes the others into it', async () => {
      const lines = [pr('2026-10-14', 12, 0.3)];
      writeLedger({ [lines[0].key]: [962, 961] });
      server.state.entries.push(
        held(962, at('2026-10-14 15:00:00'), 'PR #12: Work', { duration: 900, billable: false }),
        held(961, lines[0].first_work, 'PR #12: Work', { duration: 1800 }),
      );
      const result = await plan(lines);
      assert.deepEqual(result.update.map((u) => [u.id, u.to]), [[961, { duration: 1080 }]]);
      assert.deepEqual(result.delete.map((d) => [d.id, d.into, d.hours]), [[962, 961, 0.25]]);
      delete entryOf(961).client_id;
      const incomplete = await plan(lines);
      assert.equal(incomplete.approval, null);
      assert.match(incomplete.blocked.map((b) => b.reason).join('\n'), /did not return client_id for entry 961/);
    });

    for (const [what, spoil] of [
      ['missing its billed field', (e) => delete e.billed],
      ['carrying billed as a string', (e) => { e.billed = 'false'; }],
      ['carrying billed as null', (e) => { e.billed = null; }],
    ]) {
      for (const [role, id, action] of [['surplus', 972, 'delete'], ['surviving', 971, 'update']]) {
        it(`blocks a ${role} entry ${what}, names the entry, repo and date, and gives no approval code`, async () => {
          const lines = [pr('2026-10-23', 70, 0.25, 'primary')];
          writeLedger({ [lines[0].key]: [971], 'acme/widgets:2026-10-23': [972] });
          server.state.entries.push(held(971, lines[0].first_work, 'PR #70: Work'), held(972, at('2026-10-23 15:00:00'), 'PR #70: Work', { duration: 1800 }));
          spoil(entryOf(id));
          const reason = `the FreshBooks list returned no boolean billed field for entry ${id}, matched to acme/widgets#70:2026-10-23 in acme/widgets on 2026-10-23, so the plan cannot tell whether it is on an invoice and cannot change or delete it`;
          const result = await plan(lines);
          assert.equal(result.approval, null);
          assert.deepEqual(result.blocked, [{ action, repo: 'acme/widgets', reason }]);
          assert.deepEqual(result.settled, []);
          assert.ok((await cli('plan', '--lines', linesFile(lines), '--format', 'table')).includes(`Cannot ${action}: ${reason}.`));
          await assert.rejects(push(lines, 'deadbeefdeadbeef'), /nothing was created, updated or deleted/);
          assert.deepEqual([server.puts().length, server.deletes().length, entryOf(972).duration], [0, 0, 1800]);
        });
      }
    }

    it('still blocks a combination with an invoiced entry when another of its entries has no boolean billed field', async () => {
      const lines = [pr('2026-10-23', 70, 0.25, 'primary')];
      writeLedger({ [lines[0].key]: [971], 'acme/widgets:2026-10-23': [972] });
      server.state.entries.push(held(971, lines[0].first_work, 'PR #70: Work', { billed: true }), held(972, at('2026-10-23 15:00:00'), 'PR #70: Work', { duration: 1800, billed: null }));
      const result = await plan(lines);
      assert.equal(result.approval, null);
      assert.deepEqual(result.blocked.map((b) => b.action), ['delete']);
      assert.match(result.blocked[0].reason, /no boolean billed field for entry 972, matched to acme\/widgets#70:2026-10-23 in acme\/widgets on 2026-10-23/);
      assert.deepEqual(result.settled.map((s) => s.ids), [[971, 972]]);
    });

    it('plans the deletion of an entry that is on no invoice', async () => {
      const lines = [pr('2026-10-23', 70, 0.25, 'primary')];
      writeLedger({ [lines[0].key]: [971], 'acme/widgets:2026-10-23': [972] });
      server.state.entries.push(held(971, lines[0].first_work, 'PR #70: Work'), held(972, at('2026-10-23 15:00:00'), 'PR #70: Work', { duration: 1800 }));
      const result = await plan(lines);
      assert.deepEqual([result.blocked, result.update], [[], []]);
      assert.deepEqual(result.delete.map((d) => [d.id, d.into, d.hours]), [[972, 971, 0.5]]);
      assert.match(result.approval, /^[0-9a-f]{16}$/);
    });

    it('refuses a line without whole active seconds, a PR line with an invalid issue, and lines estimated with other hour settings', async () => {
      await assert.rejects(plan([{ ...pr('2026-10-14', 12, 0.5), active_seconds: undefined }]), /has no valid active_seconds; estimate again/);
      await assert.rejects(plan([{ ...pr('2026-10-14', 12, 0.5), active_seconds: 1.5 }]), /has no valid active_seconds/);
      await assert.rejects(plan([{ ...pr('2026-10-14', 12, 0.5), active_seconds: -1 }]), /has no valid active_seconds/);
      await assert.rejects(plan([{ ...pr('2026-10-14', 12, 0.5), issue: 0, issue_repo: 'acme/widgets' }]), /has an invalid issue 0/);
      await assert.rejects(plan([{ ...pr('2026-10-14', 12, 0.5), issue: 7 }]), /has an invalid issue_repo undefined; estimate again/);
      await assert.rejects(plan([{ ...pr('2026-10-14', 12, 0.5), issue: 7, issue_repo: 'not a repo' }]), /has an invalid issue_repo "not a repo"/);
      for (const settings of [{ ...HOURS, rounding_step_hours: 0 }, { ...HOURS, human_minutes_per_ai_hour: 30 }, undefined]) {
        const path = join(box.root, `other-${Math.random().toString(36).slice(2)}.json`);
        writeFileSync(path, JSON.stringify({ ...estimateOf([pr('2026-10-14', 12, 0.5)]), settings }));
        await assert.rejects(cli('plan', '--lines', path), /they were estimated with .*, but the config holds .*; estimate again/);
      }
    });
  });


  describe('combining', () => {
    const FLAT = 11;
    const ledgerFile = () => join(box.root, 'ledger.json');
    const writeLedger = (entries) => writeFileSync(ledgerFile(), JSON.stringify({ business_id: 77, entries }));
    const entryOf = (id) => server.state.entries.find((e) => e.id === id);
    const work = ({ date = '2026-10-19', kind = 'pr', number, issue = null, active, first = `${date} 10:00:00`, former = null }) => ({
      repo: 'acme/widgets',
      date,
      kind,
      pr: kind === 'pr' ? number : null,
      issue: kind === 'issue' ? number : issue,
      issue_repo: issue || kind === 'issue' ? 'acme/widgets' : null,
      label: kind === 'issue' ? `Issue #${number}: Search` : `PR #${number}: Search`,
      billable_hours: Math.ceil(active / 3 / 900) * 0.25,
      active_seconds: active,
      first_work: at(first),
      key: `acme/widgets#${number}:${date}`,
      former,
    });
    const created = (result) => result.create.map((e) => [e.key, e.keys, e.rate, e.time_entry.duration, e.time_entry.note, e.time_entry.service_id]);

    beforeEach(() => {
      server.state.services.push({ id: FLAT, name: 'Milestone', vis_state: 0 });
      updateConfig(configPath, (raw) => {
        raw.freshbooks.repos['acme/widgets'] = { ...MAPPING, flat_rate_service_id: FLAT };
      });
    });

    it('makes one entry of an issue and the PR that closes it on one day, rounds their time up once, and takes the PR note on a tie', async () => {
      const lines = [work({ kind: 'issue', number: 858, active: 900, first: '2026-10-19 09:00:00' }), work({ number: 885, issue: 858, active: 900 })];
      assert.deepEqual(lines.map((l) => l.billable_hours), [0.25, 0.25]);
      const result = await plan(lines);
      assert.deepEqual(created(result), [['acme/widgets#885:2026-10-19', ['acme/widgets#858:2026-10-19', 'acme/widgets#885:2026-10-19'], 'hourly', 900, 'PR #885: Search', 9]]);
      assert.equal(result.create[0].time_entry.started_at, at('2026-10-19 09:00:00'));
      assert.deepEqual(result.totals, [{ rate: 'hourly', entries: 1, hours: 0.25 }, { rate: 'flat-rate', entries: 0, hours: 0 }]);
      const bigger = await plan([{ ...lines[0], active_seconds: 1800, billable_hours: 0.25 }, lines[1]]);
      assert.deepEqual(created(bigger).map((c) => [c[0], c[3], c[4]]), [['acme/widgets#858:2026-10-19', 900, 'Issue #858: Search']]);
      const longer = await plan([{ ...lines[0], active_seconds: 2700, billable_hours: 0.25 }, lines[1]]);
      assert.deepEqual(created(longer).map((c) => c[3]), [1800]);
    });

    it('plans a whole number of minutes for every entry at each accepted rounding step', async () => {
      for (const step of [0.016666666666666666, 0.1, 0.25]) {
        updateConfig(configPath, (raw) => {
          raw.rounding_step_hours = step;
        });
        const hours = { human_minutes_per_ai_hour: 20, rounding_step_hours: step };
        const timed = (spec) => ({ ...work(spec), billable_hours: billableHours(spec.active * 1000, hours) });
        const lines = [
          timed({ kind: 'issue', number: 858, active: 677 }),
          timed({ number: 885, issue: 858, active: 2023 }),
          timed({ number: 886, active: 61 }),
          timed({ number: 887, active: 4079, date: '2026-10-20' }),
        ];
        const path = join(box.root, `step-${step}.json`);
        writeFileSync(path, JSON.stringify({ ...estimateOf(lines), settings: hours }));
        const result = JSON.parse(await cli('plan', '--lines', path));
        assert.deepEqual(result.create.map((e) => e.keys.length), [2, 1, 1]);
        for (const { time_entry: { duration } } of result.create) {
          assert.ok(duration > 0 && duration % 60 === 0 && duration % Math.round(step * 3600) === 0, `${duration} s at step ${step}`);
        }
      }
    });

    it('makes one entry of two PRs that close one issue, and keeps a PR without an issue, another issue and another day apart', async () => {
      const lines = [
        work({ number: 30, issue: 7, active: 600 }),
        work({ number: 31, issue: 7, active: 600 }),
        work({ number: 32, active: 600 }),
        work({ number: 33, issue: 8, active: 600 }),
        work({ number: 34, issue: 7, active: 600, date: '2026-10-20' }),
      ];
      const result = await plan(lines);
      assert.deepEqual(created(result).map((c) => [c[0], c[1].length, c[3]]), [
        ['acme/widgets#30:2026-10-19', 2, 900],
        ['acme/widgets#32:2026-10-19', 1, 900],
        ['acme/widgets#33:2026-10-19', 1, 900],
        ['acme/widgets#34:2026-10-20', 1, 900],
      ]);
      assert.equal(result.create.reduce((sum, e) => sum + e.time_entry.duration, 0), 3600);
      assert.equal(lines.reduce((sum, l) => sum + l.billable_hours * 3600, 0), 4500);
    });

    it('keeps the entry of the line that gives the note, deletes the other entry of the combined line, and finds it again when another line grows largest', async () => {
      const issue = work({ kind: 'issue', number: 858, active: 1800 });
      const pull = work({ number: 885, issue: 858, active: 900 });
      writeLedger({ [issue.key]: [1102], [pull.key]: [1101] });
      server.state.entries.push(held(1101, pull.first_work, 'PR #885: Search'), held(1102, issue.first_work, 'Issue #858: Search'));
      const result = await plan([issue, pull]);
      assert.deepEqual(result.update, []);
      assert.deepEqual(result.skip.map((s) => [s.key, s.existing_id]), [[issue.key, 1102]]);
      assert.deepEqual(result.delete.map((d) => [d.id, d.key, d.into, d.date, d.note, d.hours]), [[1101, pull.key, 1102, '2026-10-19', 'PR #885: Search', 0.25]]);

      server.state.entries.length = 0;
      rmSync(ledgerFile());
      const first = await planAndPush([{ ...issue, active_seconds: 900 }, { ...pull, active_seconds: 1800 }]);
      assert.deepEqual(first.created.map((c) => c.key), [pull.key]);
      const again = await plan([{ ...issue, active_seconds: 2700 }, pull]);
      assert.deepEqual([again.create, again.delete], [[], []]);
      assert.deepEqual(again.update.map((u) => [u.id, u.key, u.to]), [[first.created[0].id, pull.key, { duration: 1800 }]]);
    });

    it('never deletes an entry matched by note only, an unrecorded entry, or a recorded entry that no line matches', async () => {
      const lines = [work({ number: 12, active: 5400, date: '2026-10-14' })];
      writeLedger({ [lines[0].key]: [1201], 'acme/widgets#99:2026-10-14': [1203] });
      server.state.entries.push(
        held(1201, lines[0].first_work, 'PR #12: Search'),
        held(1202, at('2026-10-14 11:00:00'), 'PR #12: Search', { duration: 3600 }),
        held(1203, at('2026-10-14 12:00:00'), 'PR #99: Gone'),
      );
      const result = await plan(lines);
      assert.deepEqual(result.delete, []);
      assert.deepEqual(result.update.map((u) => [u.id, u.to]), [[1201, { duration: 1800 }]]);
      assert.deepEqual(result.kept.map((k) => k.id), [1203]);

      rmSync(ledgerFile());
      server.state.entries.length = 0;
      const guessed = [work({ number: 13, active: 2700, date: '2026-10-15' })];
      server.state.entries.push(held(1301, guessed[0].first_work, 'PR #13: Search'), held(1302, at('2026-10-15 11:00:00'), 'PR #13: Search', { duration: 3600 }));
      const guess = await plan(guessed);
      assert.deepEqual([guess.create, guess.update, guess.delete, guess.blocked], [[], [], [], []]);
      assert.deepEqual(guess.skip.map((s) => [s.existing_id, s.via]), [[1301, 'note'], [1302, 'note']]);
    });

    it('binds every deletion in the approval code', async () => {
      const lines = [work({ number: 70, active: 2700, date: '2026-10-23', former: 'primary' })];
      writeLedger({ [lines[0].key]: [971], 'acme/widgets:2026-10-23': [972] });
      server.state.entries.push(held(971, lines[0].first_work, 'PR #70: Search'), held(972, at('2026-10-23 15:00:00'), 'PR #70: Search', { duration: 1800 }));
      const { approval } = await plan(lines);
      assert.match(approval, /^[0-9a-f]{16}$/);
      entryOf(972).note = 'PR #70: Search, edited';
      assert.notEqual((await plan(lines)).approval, approval);
      entryOf(972).note = 'PR #70: Search';
      entryOf(972).duration = 2700;
      assert.notEqual((await plan(lines)).approval, approval);
      entryOf(972).duration = 1800;
      entryOf(972).service_id = FLAT;
      assert.notEqual((await plan(lines)).approval, approval);
      entryOf(972).service_id = 9;
      assert.equal((await plan(lines)).approval, approval);
      const [d] = (await plan(lines)).delete;
      assert.notEqual(approvalCode(77, [], [], [d]), approvalCode(77, [], []));
      assert.notEqual(approvalCode(77, [], [], [d]), approvalCode(77, [], [], [{ ...d, into: 970 }]));
      for (const changed of [{ id: 974 }, { key: 'acme/widgets#71:2026-10-23' }, { date: '2026-10-24' }, { entry: { project_id: 41 } }]) {
        assert.notEqual(approvalCode(77, [], [], [d]), approvalCode(77, [], [], [{ ...d, ...changed }]));
      }

      const path = linesFile(lines);
      await cli('flat-rate', '--lines', path, '--mark', 'acme/widgets#70');
      const marked = JSON.parse(await cli('plan', '--lines', path));
      assert.deepEqual(marked.delete.map((m) => [m.id, m.rate, m.service]), [[972, 'flat-rate', { from: 9, to: FLAT }]]);
      assert.notEqual(marked.approval, approval);
      await cli('flat-rate', '--lines', path, '--clear', 'acme/widgets#70');
      assert.equal((await plan(lines)).approval, approval);
    });

    it('lets a former general entry join its combination when the primary line is not the largest, and keys it under the primary line', async () => {
      const issue = work({ kind: 'issue', number: 858, active: 2700 });
      const pull = work({ number: 885, issue: 858, active: 900, former: 'primary' });
      writeLedger({ 'acme/widgets:2026-10-19': [1150] });
      server.state.entries.push(held(1150, at('2026-10-19 15:00:00'), 'PR #885: Search'));
      const result = await plan([issue, pull]);
      assert.deepEqual([result.create, result.delete], [[], []]);
      assert.deepEqual(result.update.map((u) => [u.id, u.key, u.to]), [[1150, 'acme/widgets:2026-10-19', { duration: 1800 }]]);
      assert.deepEqual(result.rekey, [{ id: 1150, from: 'acme/widgets:2026-10-19', to: pull.key }]);
      await push([issue, pull], result.approval);
      assert.deepEqual(JSON.parse(readFileSync(ledgerFile(), 'utf8')).entries, { [pull.key]: [1150] });

      server.state.entries.length = 0;
      writeLedger({ 'acme/widgets:2026-10-19': [1150], [issue.key]: [1151] });
      server.state.entries.push(held(1150, at('2026-10-19 15:00:00'), 'PR #885: Search'), held(1151, issue.first_work, 'Issue #858: Search', { duration: 1800 }));
      const own = await plan([issue, pull]);
      assert.deepEqual([own.create, own.update, own.rekey], [[], [], []]);
      assert.deepEqual(own.delete.map((d) => [d.id, d.key, d.into]), [[1150, 'acme/widgets:2026-10-19', 1151]]);
    });

    it('keeps lines of one issue apart when their rates differ, and follows a changed mark on the next plan of the same lines', async () => {
      const path = linesFile([work({ kind: 'issue', number: 858, active: 900 }), work({ number: 885, issue: 858, active: 900 })]);
      const planOf = async () => JSON.parse(await cli('plan', '--lines', path));
      assert.deepEqual(created(await planOf()).map((c) => [c[0], c[2]]), [['acme/widgets#885:2026-10-19', 'hourly']]);
      await cli('flat-rate', '--lines', path, '--mark', 'acme/widgets#858');
      const apart = await planOf();
      assert.deepEqual(created(apart).map((c) => [c[0], c[2], c[3], c[5]]), [['acme/widgets#858:2026-10-19', 'flat-rate', 900, FLAT], ['acme/widgets#885:2026-10-19', 'hourly', 900, 9]]);
      assert.match(await cli('plan', '--lines', path, '--format', 'table'), /The lines bill 0\.25 h hourly over 1 entry and 0\.25 h flat-rate over 1 entry: one entry per issue or PR, repo, day and rate\./);
      await cli('flat-rate', '--lines', path, '--mark', 'acme/widgets#885');
      assert.deepEqual(created(await planOf()).map((c) => [c[0], c[2], c[3], c[5]]), [['acme/widgets#885:2026-10-19', 'flat-rate', 900, FLAT]]);
    });

    describe('guessed lines', () => {
      const billed = (list) => Math.ceil(list.reduce((sum, l) => sum + l.active_seconds, 0) / 3 / 900) * 900;
      const guessedKeys = (result) => [...new Set(result.skip.filter((s) => s.via === 'note').map((s) => s.key))];

      it('leaves an issue line out of its PR entry when only an unrecorded entry carries its label, and keeps that entry as it is', async () => {
        const issue = work({ kind: 'issue', number: 36, active: 1800 });
        const pull = work({ number: 46, issue: 36, active: 2700 });
        writeLedger({ [pull.key]: [4601] });
        server.state.entries.push(held(4601, pull.first_work, 'PR #46: Search', { duration: 2700 }), held(4602, at('2026-10-19 12:00:00'), 'Issue #36: Search', { duration: 1800 }));
        const result = await plan([issue, pull]);
        assert.deepEqual(result.blocked, []);
        assert.deepEqual(guessedKeys(result), [issue.key]);
        assert.deepEqual(result.skip, [{ key: issue.key, label: 'Issue #36: Search', rate: 'as stored', existing_id: 4602, via: 'note' }]);
        assert.deepEqual(result.update.map((u) => [u.id, u.key, u.to]), [[4601, pull.key, { duration: billed([pull]) }]]);
        assert.deepEqual([result.create, result.delete], [[], []]);
        assert.deepEqual([...guessedKeys(result), ...result.update.map((u) => u.key)], [issue.key, pull.key]);
        assert.deepEqual(result.totals, [{ rate: 'hourly', entries: 1, hours: billed([pull]) / 3600 }, { rate: 'flat-rate', entries: 0, hours: 0 }]);
        const table = await cli('plan', '--lines', linesFile([issue, pull]), '--format', 'table');
        assert.match(table, /- Issue #36: Search `acme\/widgets#36:2026-10-19` \(entry 4602, matched by note only, as stored\)/);
        assert.match(table, /The lines bill 0\.25 h hourly over 1 entry and 0\.00 h flat-rate over 0 entries: one entry per issue or PR, repo, day and rate\. These totals leave out 1 line matched by note only\./);
        await push([issue, pull], result.approval);
        assert.deepEqual([entryOf(4601).duration, entryOf(4602).duration, server.deletes().length], [900, 1800, 0]);
        assert.deepEqual(JSON.parse(readFileSync(ledgerFile(), 'utf8')).entries, { [pull.key]: [4601] });
      });

      it('still bills the larger line when an unrecorded entry carries only the label of the smaller one', async () => {
        const issue = work({ kind: 'issue', number: 36, active: 5400 });
        const pull = work({ number: 46, issue: 36, active: 900 });
        server.state.entries.push(held(4603, at('2026-10-19 12:00:00'), 'PR #46: Search'));
        const result = await plan([issue, pull]);
        assert.deepEqual(guessedKeys(result), [pull.key]);
        assert.deepEqual(result.skip, [{ key: pull.key, label: 'PR #46: Search', rate: 'as stored', existing_id: 4603, via: 'note' }]);
        assert.deepEqual(created(result), [[issue.key, [issue.key], 'hourly', billed([issue]), 'Issue #36: Search', 9]]);
        assert.deepEqual([...result.create.flatMap((e) => e.keys), ...guessedKeys(result)], [issue.key, pull.key]);
        const table = await cli('plan', '--lines', linesFile([issue, pull]), '--format', 'table');
        assert.match(table, /- PR #46: Search `acme\/widgets#46:2026-10-19` \(entry 4603, matched by note only, as stored\)/);
        assert.match(table, /These totals leave out 1 line matched by note only\./);
        const report = await push([issue, pull], result.approval);
        assert.deepEqual(report.created.map((c) => c.key), [issue.key]);
        assert.deepEqual([entryOf(4603).duration, server.puts().length], [900, 0]);
        assert.deepEqual(Object.keys(JSON.parse(readFileSync(ledgerFile(), 'utf8')).entries), [issue.key]);
      });

      it('withholds only the shared line that an unrecorded entry may bill, names it by its own key, and creates the issue line it closes with its own time', async () => {
        const primary = work({ number: 80, active: 2700, date: '2026-10-26', former: 'primary' });
        const shared = work({ number: 81, issue: 9, active: 2700, date: '2026-10-26', former: 'shared' });
        const issue = work({ kind: 'issue', number: 9, active: 1800, date: '2026-10-26' });
        const lines = [primary, shared, issue];
        server.state.entries.push(held(8001, at('2026-10-26 15:00:00'), 'PR #80: Search', { duration: 3600 }));
        const result = await plan(lines);
        assert.deepEqual(result.blocked, []);
        assert.deepEqual(created(result), [[issue.key, [issue.key], 'hourly', billed([issue]), 'Issue #9: Search', 9]]);
        assert.notEqual(billed([issue]), billed([shared, issue]));
        assert.deepEqual(result.skip, [
          { key: primary.key, label: 'PR #80: Search', rate: 'as stored', existing_id: 8001, via: 'note' },
          { key: shared.key, label: 'PR #81: Search', rate: 'hourly', existing_id: 8001, reason: 'unrecorded entry' },
        ]);
        assert.deepEqual(result.totals, [{ rate: 'hourly', entries: 1, hours: billed([issue]) / 3600 }, { rate: 'flat-rate', entries: 0, hours: 0 }]);
        const table = await cli('plan', '--lines', linesFile(lines), '--format', 'table');
        assert.match(table, /- PR #81: Search `acme\/widgets#81:2026-10-26` \(may be billed in entry 8001, which the ledger does not record; not created, hourly\)/);
        assert.doesNotMatch(table, /- Issue #9: Search/);
        assert.match(table, /The lines bill 0\.25 h hourly over 1 entry and 0\.00 h flat-rate over 0 entries: one entry per issue or PR, repo, day and rate\. These totals leave out 1 line matched by note only and 1 line that an unrecorded entry may bill\./);
        const report = await push(lines, result.approval);
        assert.deepEqual(report.created.map((c) => c.key), [issue.key]);
        assert.deepEqual([entryOf(8001).duration, server.puts().length, server.deletes().length], [3600, 0, 0]);
      });

      it('keeps the shared line withheld under its own key after the push records the issue line it closes', async () => {
        const primary = work({ number: 80, active: 2700, date: '2026-10-26', former: 'primary' });
        const shared = work({ number: 81, issue: 9, active: 2700, date: '2026-10-26', former: 'shared' });
        const issue = work({ kind: 'issue', number: 9, active: 1800, date: '2026-10-26' });
        const lines = [primary, shared, issue];
        server.state.entries.push(held(8001, at('2026-10-26 15:00:00'), 'PR #80: Search', { duration: 3600 }));
        const first = await plan(lines);
        const report = await push(lines, first.approval);
        const [{ id }] = report.created;
        assert.deepEqual(JSON.parse(readFileSync(ledgerFile(), 'utf8')).entries, { [issue.key]: [id] });
        const again = await plan(lines);
        assert.deepEqual([again.blocked, again.create, again.update, again.delete, again.rekey], [[], [], [], [], []]);
        assert.deepEqual(again.skip, [
          { key: primary.key, label: 'PR #80: Search', rate: 'as stored', existing_id: 8001, via: 'note' },
          { key: issue.key, label: 'Issue #9: Search', rate: 'hourly', existing_id: id },
          { key: shared.key, label: 'PR #81: Search', rate: 'hourly', existing_id: 8001, reason: 'unrecorded entry' },
        ]);
        assert.deepEqual([entryOf(id).duration, entryOf(8001).duration], [billed([issue]), 3600]);
        assert.deepEqual(again.totals, [{ rate: 'hourly', entries: 1, hours: billed([issue]) / 3600 }, { rate: 'flat-rate', entries: 0, hours: 0 }]);
      });

      it('keeps a line matched by note only out of its entry after the push records the rest of its combination', async () => {
        const issue = work({ kind: 'issue', number: 36, active: 5400 });
        const pull = work({ number: 46, issue: 36, active: 900 });
        server.state.entries.push(held(4603, at('2026-10-19 12:00:00'), 'PR #46: Search'));
        const first = await plan([issue, pull]);
        const [{ id }] = (await push([issue, pull], first.approval)).created;
        const again = await plan([issue, pull]);
        assert.deepEqual([again.blocked, again.create, again.update, again.delete, again.rekey], [[], [], [], [], []]);
        assert.deepEqual(again.skip, [
          { key: pull.key, label: 'PR #46: Search', rate: 'as stored', existing_id: 4603, via: 'note' },
          { key: issue.key, label: 'Issue #36: Search', rate: 'hourly', existing_id: id },
        ]);
        assert.deepEqual([entryOf(id).duration, entryOf(4603).duration], [billed([issue]), 900]);
      });

      it('keeps a primary line out of note-only matching after the push moves its former general entry to its own key', async () => {
        const issue = work({ kind: 'issue', number: 858, active: 2700 });
        const pull = work({ number: 885, issue: 858, active: 900, former: 'primary' });
        writeLedger({ 'acme/widgets:2026-10-19': [1150] });
        server.state.entries.push(held(1150, at('2026-10-19 15:00:00'), 'PR #885: Search'), held(1160, at('2026-10-19 16:00:00'), 'PR #885: Search'));
        const first = await plan([issue, pull]);
        assert.deepEqual(first.update.map((u) => [u.id, u.to]), [[1150, { duration: billed([issue, pull]) }]]);
        await push([issue, pull], first.approval);
        assert.deepEqual(JSON.parse(readFileSync(ledgerFile(), 'utf8')).entries, { [pull.key]: [1150] });
        const again = await plan([issue, pull]);
        assert.deepEqual([again.blocked, again.create, again.update, again.delete, again.rekey], [[], [], [], [], []]);
        assert.deepEqual(again.skip, [{ key: issue.key, label: 'Issue #858: Search', rate: 'hourly', existing_id: 1150 }]);
        assert.deepEqual([entryOf(1150).duration, entryOf(1160).duration], [billed([issue, pull]), 900]);
      });

      it('does not withhold a shared line whose own key the ledger records or a tag carries', async () => {
        const primary = work({ number: 80, active: 2700, date: '2026-10-26', former: 'primary' });
        const shared = work({ number: 81, issue: 9, active: 2700, date: '2026-10-26', former: 'shared' });
        const issue = work({ kind: 'issue', number: 9, active: 1800, date: '2026-10-26' });
        const lines = [primary, shared, issue];
        const unrecorded = held(8001, at('2026-10-26 15:00:00'), 'PR #80: Search', { duration: 3600 });
        for (const [ledger, note, via] of [[{ [shared.key]: [8101] }, 'PR #81: Search', 'ledger'], [{}, 'PR #81: Search [wbi:acme/widgets#81:2026-10-26]', 'tag']]) {
          server.state.entries.length = 0;
          writeLedger(ledger);
          server.state.entries.push(unrecorded, held(8101, at('2026-10-26 11:00:00'), note));
          const result = await plan(lines);
          assert.deepEqual(result.blocked, []);
          assert.deepEqual(result.skip, [{ key: primary.key, label: 'PR #80: Search', rate: 'as stored', existing_id: 8001, via: 'note' }]);
          assert.deepEqual(result.update.map((u) => [u.id, u.key, u.via, u.to.duration]), [[8101, shared.key, via, billed([shared, issue])]]);
          assert.deepEqual([result.create, result.delete], [[], []]);
        }
      });

      it('shows the shared line it withholds and the lower hours of its entry when an unrecorded entry appears after the push', async () => {
        const primary = work({ number: 80, active: 2700, date: '2026-10-26', former: 'primary' });
        const largest = work({ number: 81, issue: 9, active: 2700, date: '2026-10-26', former: 'shared' });
        const smaller = work({ number: 82, issue: 10, active: 900, date: '2026-10-26', former: 'shared' });
        const issues = [work({ kind: 'issue', number: 9, active: 1800, date: '2026-10-26' }), work({ kind: 'issue', number: 10, active: 2700, date: '2026-10-26' })];
        const lines = [primary, largest, smaller, ...issues];
        const report = await push(lines, (await plan(lines)).approval);
        const ids = Object.fromEntries(report.created.map((c) => [c.key, c.id]));
        assert.deepEqual(Object.keys(ids).sort(), [primary.key, largest.key, issues[1].key].sort());
        server.state.entries.push(held(8001, at('2026-10-26 15:00:00'), 'PR #80: Search', { duration: 3600 }));
        const again = await plan(lines);
        assert.deepEqual([again.blocked, again.create, again.delete], [[], [], []]);
        assert.deepEqual(again.update.map((u) => [u.id, u.key, u.from, u.to]), [[ids[issues[1].key], issues[1].key, { duration: billed([smaller, issues[1]]) }, { duration: billed([issues[1]]) }]]);
        assert.deepEqual(again.skip.filter((s) => s.reason), [{ key: smaller.key, label: 'PR #82: Search', rate: 'hourly', existing_id: 8001, reason: 'unrecorded entry' }]);
        const table = await cli('plan', '--lines', linesFile(lines), '--format', 'table');
        assert.match(table, new RegExp(`\\| 2026-10-26 \\| Issue #10: Search \\| ${(billed([smaller, issues[1]]) / 3600).toFixed(2)} → ${(billed([issues[1]]) / 3600).toFixed(2)} \\| hourly \\| ${ids[issues[1].key]} \\| ledger \\|`));
        assert.match(table, /- PR #82: Search `acme\/widgets#82:2026-10-26` \(may be billed in entry 8001, which the ledger does not record; not created, hourly\)/);
      });

      it('sweeps a repo whose only line is matched by note only as it sweeps the same repo with a certain line', async () => {
        const only = work({ number: 5, active: 900, date: '2026-10-10' });
        updateConfig(configPath, (raw) => {
          raw.freshbooks.flat_rate_days = { 'acme/widgets': ['2026-10-12'] };
        });
        const day = () => [
          held(5100, only.first_work, 'PR #5: Search'),
          held(5101, at('2026-10-11 10:00:00'), 'PR #47: Old [wbi:acme/widgets#47:2026-10-11]'),
          held(5102, at('2026-10-12 10:00:00'), 'General development'),
          held(5103, at('2026-10-13 10:00:00'), 'PR #48: Done [wbi:acme/widgets#48:2026-10-13]', { billed: true }),
        ];
        const rows = (result) => [result.update.map((u) => [u.id, u.key, u.rate, u.via, u.to]), result.kept];
        writeLedger({ 'acme/widgets:2026-10-12': [5102] });
        server.state.entries.push(...day());
        const guessed = await plan([only]);
        assert.deepEqual(guessed.skip, [{ key: only.key, label: 'PR #5: Search', rate: 'as stored', existing_id: 5100, via: 'note' }]);
        server.state.entries.length = 0;
        writeLedger({ 'acme/widgets:2026-10-12': [5102], [only.key]: [5100] });
        server.state.entries.push(...day());
        const certain = await plan([only]);
        assert.deepEqual(certain.skip.map((s) => [s.key, s.existing_id, s.via]), [[only.key, 5100, undefined]]);
        assert.deepEqual(rows(certain), [
          [
            [5101, 'acme/widgets#47:2026-10-11', 'as stored', 'tag', { note: 'PR #47: Old' }],
            [5102, 'acme/widgets:2026-10-12', 'flat-rate', 'ledger', { service_id: FLAT }],
          ],
          [
            { key: 'acme/widgets#48:2026-10-13', id: 5103, hours: 0.25, reason: 'invoiced' },
            { key: 'acme/widgets#47:2026-10-11', id: 5101, hours: 0.25, reason: 'no line' },
            { key: 'acme/widgets:2026-10-12', id: 5102, hours: 0.25, reason: 'no line' },
          ],
        ]);
        assert.deepEqual(rows(guessed), rows(certain));
        assert.deepEqual([guessed.blocked, certain.blocked], [[], []]);
      });

      it('keeps a plan with no guessed line as it was, with no note on the totals', async () => {
        const lines = [work({ kind: 'issue', number: 36, active: 5400 }), work({ number: 46, issue: 36, active: 900 })];
        server.state.entries.push(held(4603, at('2026-10-19 12:00:00'), 'PR #46: Search, by hand'));
        const result = await plan(lines);
        assert.deepEqual([result.skip, result.settled], [[], []]);
        assert.deepEqual(created(result).map((c) => [c[0], c[1].length, c[3]]), [[lines[0].key, 2, billed(lines)]]);
        assert.doesNotMatch(await cli('plan', '--lines', linesFile(lines), '--format', 'table'), /leave out|Settled/);
      });
    });

    describe('settled entries', () => {
      const other = work({ number: 90, active: 900, date: '2026-10-25' });
      const settledOf = (result) => result.settled.map((s) => [s.key, s.ids, s.shares, s.held_hours, s.hours]);
      const untouched = async (lines, ids) => {
        const before = ids.map((id) => structuredClone(entryOf(id)));
        const result = await plan(lines);
        assert.deepEqual(result.blocked, []);
        assert.deepEqual([result.update, result.delete, result.rekey], [[], [], []]);
        assert.deepEqual(result.create.map((e) => e.key), [other.key]);
        assert.match(result.approval, /^[0-9a-f]{16}$/);
        assert.deepEqual(result.kept.filter((k) => ids.includes(k.id)), []);
        const report = await push(lines, result.approval);
        assert.deepEqual(report.created.map((c) => c.key), [other.key]);
        assert.deepEqual([server.puts().length, server.deletes().length], [0, 0]);
        assert.deepEqual(ids.map((id) => entryOf(id)), before);
        return result;
      };
      const pair = (billedIds) => {
        const issue = work({ kind: 'issue', number: 858, active: 2700 });
        const pull = work({ number: 885, issue: 858, active: 900 });
        writeLedger({ [issue.key]: [1102], [pull.key]: [1101] });
        server.state.entries.push(held(1101, pull.first_work, 'PR #885: Search'), held(1102, issue.first_work, 'Issue #858: Search', { duration: 1800 }));
        for (const id of billedIds) entryOf(id).billed = true;
        return [issue, pull, other];
      };

      for (const [what, ids] of [['its surviving entry', [1102]], ['its surplus entry', [1101]], ['both of its entries', [1101, 1102]]]) {
        it(`settles an issue with its PR when ${what} ${ids.length > 1 ? 'are' : 'is'} on an invoice, and still plans the other work of the repo`, async () => {
          const lines = pair(ids);
          const result = await untouched(lines, [1101, 1102]);
          assert.deepEqual(settledOf(result), [[lines[0].key, [1102, 1101], [], 0.75, 0.5]]);
          assert.deepEqual(result.settled[0].keys, [lines[0].key, lines[1].key]);
          assert.deepEqual(result.totals, [{ rate: 'hourly', entries: 1, hours: 0.25 }, { rate: 'flat-rate', entries: 0, hours: 0 }]);
        });
      }

      it('settles every line that shares an invoiced former general entry, creates none of them and changes none of their entries', async () => {
        const p30 = work({ number: 30, active: 5400, date: '2026-10-21', former: 'primary' });
        const p31 = work({ number: 31, active: 2700, date: '2026-10-21', former: 'shared' });
        const p32 = work({ number: 32, active: 900, date: '2026-10-21', former: 'shared' });
        writeLedger({ 'acme/widgets:2026-10-21': [2010], [p31.key]: [2012] });
        server.state.entries.push(
          held(2010, at('2026-10-21 15:00:00'), 'General development', { duration: 7200, billed: true }),
          held(2012, p31.first_work, 'PR #31: Search', { duration: 1800 }),
        );
        const result = await untouched([p30, p31, p32, other], [2010, 2012]);
        assert.deepEqual(settledOf(result), [
          [p30.key, [2010], [], 2, 0.5],
          [p31.key, [2012], [2010], 0.5, 0.25],
          [p32.key, [], [2010], 0, 0.25],
        ]);
        assert.deepEqual(JSON.parse(readFileSync(ledgerFile(), 'utf8')).entries['acme/widgets:2026-10-21'], [2010]);
      });

      it('settles a recorded, invoiced former general entry and its shared line when an unrecorded entry carries the label of the primary line', async () => {
        const p30 = work({ number: 30, active: 2700, date: '2026-10-21', former: 'primary' });
        const p31 = work({ number: 31, active: 900, date: '2026-10-21', former: 'shared' });
        writeLedger({ 'acme/widgets:2026-10-21': [2010] });
        server.state.entries.push(
          held(2010, at('2026-10-21 15:00:00'), 'General development', { duration: 3600, billed: true }),
          held(2020, at('2026-10-21 16:00:00'), 'PR #30: Search', { duration: 1800 }),
        );
        const result = await untouched([p30, p31, other], [2010, 2020]);
        assert.deepEqual(settledOf(result), [[p30.key, [2010], [], 1, 0.25], [p31.key, [], [2010], 0, 0.25]]);
        assert.deepEqual(result.skip, []);
      });

      it('bills each line of a day with a guessed, a settled and a former general line exactly once', async () => {
        const date = '2026-10-27';
        const guess = work({ number: 60, active: 900, date });
        const invoiced = work({ number: 61, active: 900, date });
        const primary = work({ number: 62, active: 2700, date, former: 'primary' });
        const shared = work({ number: 63, active: 900, date, former: 'shared' });
        const lines = [guess, invoiced, primary, shared];
        writeLedger({ [invoiced.key]: [6101], [`acme/widgets:${date}`]: [6201] });
        server.state.entries.push(
          held(6001, at(`${date} 12:00:00`), 'PR #60: Search'),
          held(6101, invoiced.first_work, 'PR #61: Search', { billed: true }),
          held(6201, at(`${date} 15:00:00`), 'PR #62: Search'),
        );
        const result = await plan(lines);
        assert.deepEqual([result.blocked, result.update, result.delete], [[], [], []]);
        assert.deepEqual(result.create.map((e) => e.keys), [[shared.key]]);
        assert.deepEqual(result.settled.map((s) => s.keys), [[invoiced.key]]);
        assert.deepEqual(result.skip.map((s) => [s.key, s.existing_id, s.via]), [[guess.key, 6001, 'note'], [primary.key, 6201, undefined]]);
        const keys = [...result.create.flatMap((e) => e.keys), ...result.settled.flatMap((s) => s.keys), ...result.skip.map((s) => s.key)];
        assert.deepEqual([...keys].sort(), lines.map((l) => l.key).sort());
        assert.deepEqual(result.totals, [{ rate: 'hourly', entries: 2, hours: 0.5 }, { rate: 'flat-rate', entries: 0, hours: 0 }]);
        const table = await cli('plan', '--lines', linesFile(lines), '--format', 'table');
        assert.match(table, /The lines bill 0\.50 h hourly over 2 entries and 0\.00 h flat-rate over 0 entries: one entry per issue or PR, repo, day and rate\. These totals leave out 1 settled entry and 1 line matched by note only\./);
        const report = await push(lines, result.approval);
        assert.deepEqual(report.created.map((c) => c.key), [shared.key]);
        assert.deepEqual([server.puts().length, server.deletes().length], [0, 0]);
      });

      it('lists each settled entry in its own table section and says what the totals leave out', async () => {
        const lines = pair([1102]);
        const table = await cli('plan', '--lines', linesFile(lines), '--format', 'table');
        assert.match(table, /## Settled entries on an invoice\n\n\| Date \| Repo \| Note \| Entries \| FreshBooks h \| Lines h now \|\n\|---\|---\|---\|---\|---:\|---:\|\n\| 2026-10-19 \| acme\/widgets \| Issue #858: Search \(also PR #885: Search\) \| 1102, 1101 \| 0\.75 \| 0\.50 \|\n/);
        assert.match(table, /Settled: 1 entry of the plan, whose time is on an invoice\. The plan changes, deletes and creates nothing for them\. Bill any time worked after the invoice by hand\./);
        assert.match(table, /The lines bill 0\.25 h hourly over 1 entry and 0\.00 h flat-rate over 0 entries: one entry per issue or PR, repo, day and rate\. These totals leave out 1 settled entry\./);
        assert.match(table, /Approval code: [0-9a-f]{16}/);
        assert.doesNotMatch(table, /Cannot /);
        server.state.entries.length = 0;
        writeLedger({ 'acme/widgets:2026-10-21': [2010], 'acme/widgets#31:2026-10-21': [2012] });
        server.state.entries.push(held(2010, at('2026-10-21 15:00:00'), 'General development', { billed: true }), held(2012, at('2026-10-21 10:00:00'), 'PR #31: Search', { duration: 1800 }));
        const sharing = [
          work({ number: 30, active: 900, date: '2026-10-21', former: 'primary' }),
          work({ number: 31, active: 900, date: '2026-10-21', former: 'shared' }),
          work({ number: 32, active: 900, date: '2026-10-21', former: 'shared' }),
        ];
        const shared = await cli('plan', '--lines', linesFile(sharing), '--format', 'table');
        assert.match(shared, /\| 2026-10-21 \| acme\/widgets \| PR #31: Search \| 2012; shares entry 2010 \| 0\.50 \+ part of entry 2010 \| 0\.25 \|/);
        assert.match(shared, /\| 2026-10-21 \| acme\/widgets \| PR #32: Search \| none; shares entry 2010 \| part of entry 2010 \| 0\.25 \|/);
        assert.doesNotMatch(shared, /\| 0\.00 \| 0\.25 \|/);
        assert.match(shared, /Nothing to create or update\./);
      });
    });

    describe('deleting', () => {
      const former = (date) => `acme/widgets:${date}`;
      const ledger = () => JSON.parse(readFileSync(ledgerFile(), 'utf8')).entries;
      const surplusDay = () => {
        const lines = [work({ number: 70, active: 2700, date: '2026-10-23', former: 'primary' })];
        writeLedger({ [lines[0].key]: [971], [former('2026-10-23')]: [972, 973] });
        server.state.entries.push(
          held(971, lines[0].first_work, 'PR #70: Search'),
          held(972, at('2026-10-23 15:00:00'), 'PR #70: Search', { duration: 1800 }),
          held(973, at('2026-10-23 16:00:00'), 'PR #70: Search', { duration: 900 }),
        );
        return lines;
      };

      it('pushes a plan whose only change is a deletion, and drops each deleted entry from the ledger', async () => {
        const lines = surplusDay();
        const result = await plan(lines);
        assert.deepEqual([result.create, result.update, result.blocked], [[], [], []]);
        const report = await push(lines, result.approval);
        assert.deepEqual(report.deleted, [{ key: former('2026-10-23'), id: 972, into: 971 }, { key: former('2026-10-23'), id: 973, into: 971 }]);
        assert.deepEqual(server.deletes().map((r) => r.path.split('/').at(-1)), ['972', '973']);
        assert.deepEqual(server.state.entries.map((e) => e.id), [971]);
        assert.deepEqual(ledger(), { [lines[0].key]: [971] });
        const again = await plan(lines);
        assert.deepEqual([again.create, again.update, again.delete, again.blocked], [[], [], [], []]);
      });

      for (const [step, method, path] of [['create', 'POST', 'time_entries'], ['update', 'PUT', 'time_entries/921']]) {
        it(`deletes nothing and lists every deletion as not attempted when a ${step} fails, and a rerun finishes the job`, async () => {
          const lines = [work({ number: 20, active: 5400, date: '2026-10-20', former: 'primary' }), work({ number: 22, active: 900, date: '2026-10-20' })];
          writeLedger({ [lines[0].key]: [921], [former('2026-10-20')]: [923, 924] });
          server.state.entries.push(
            held(921, lines[0].first_work, 'PR #20: Search'),
            held(923, at('2026-10-20 15:00:00'), 'PR #20: Search', { duration: 2700 }),
            held(924, at('2026-10-20 16:00:00'), 'PR #20: Search'),
          );
          const result = await plan(lines);
          assert.deepEqual([result.create.length, result.update.map((u) => u.id), result.delete.map((d) => d.id)], [1, [921], [923, 924]]);
          server.state.failures.push({ method, path, status: 500 });
          await assert.rejects(push(lines, result.approval), (error) => {
            assert.equal(error.report.failed.action, step);
            assert.deepEqual(error.report.deleted, []);
            assert.deepEqual(error.report.deletions_not_attempted, [{ key: former('2026-10-20'), id: 923 }, { key: former('2026-10-20'), id: 924 }]);
            return true;
          });
          assert.deepEqual([server.deletes().length, Boolean(entryOf(923)), Boolean(entryOf(924))], [0, true, true]);
          assert.deepEqual(ledger()[former('2026-10-20')], [923, 924]);
          const report = await planAndPush(lines);
          assert.deepEqual(report.deleted.map((d) => d.id), [923, 924]);
          const again = await plan(lines);
          assert.deepEqual([again.create, again.update, again.delete, again.blocked], [[], [], [], []]);
        });
      }

      const outcome = async (failure, check) => {
        const lines = surplusDay();
        const { approval } = await plan(lines);
        server.state.failures.push({ method: 'DELETE', path: 'time_entries/972', ...failure });
        await assert.rejects(push(lines, approval), (error) => {
          assert.deepEqual({ ...error.report.failed, error: null }, { action: 'delete', key: former('2026-10-23'), id: 972, into: 971, deleted: check.state, error: null });
          assert.match(error.report.failed.error, check.says);
          assert.match(error.message, /^push: stopped at entry 972 of acme\/widgets:2026-10-23: /);
          assert.deepEqual(error.report.deletions_not_attempted, [{ key: former('2026-10-23'), id: 973 }]);
          return true;
        });
        assert.deepEqual(server.deletes().length, 1);
        assert.ok(entryOf(973));
        return lines;
      };

      it('reports a 404 as gone, drops the entry from the ledger, stops, and a rerun plans without it', async () => {
        const lines = await outcome({ status: 404, apply: true }, { state: 'gone', says: /HTTP 404, so entry 972 is gone, and the ledger no longer records it\. A rerun plans again without it/ });
        assert.deepEqual(ledger()[former('2026-10-23')], [973]);
        const again = await plan(lines);
        assert.deepEqual([again.blocked, again.delete.map((d) => d.id)], [[], [973]]);
      });

      it('reports a refusal as still existing, keeps the entry in the ledger, and a rerun deletes it', async () => {
        const lines = await outcome({ status: 403 }, { state: 'no', says: /HTTP 403.*FreshBooks refused, so entry 972 still exists and still bills its time beside entry 971\. A rerun tries the deletion again/ });
        assert.ok(entryOf(972));
        assert.deepEqual(ledger()[former('2026-10-23')], [972, 973]);
        const report = await planAndPush(lines);
        assert.deepEqual(report.deleted.map((d) => d.id), [972, 973]);
      });

      it('never reads a 404 from the token endpoint during a refresh as a deleted entry', async () => {
        const lines = surplusDay();
        const { approval } = await plan(lines);
        server.state.failures.push({ method: 'DELETE', path: 'time_entries/972', status: 401 }, { method: 'POST', path: 'oauth/token', status: 404 });
        await assert.rejects(push(lines, approval), (error) => {
          assert.equal(error.report.failed.deleted, 'no');
          assert.match(error.report.failed.error, /token endpoint answered HTTP 404.*entry 972 still exists/);
          return true;
        });
        assert.ok(entryOf(972));
        assert.deepEqual(ledger()[former('2026-10-23')], [972, 973]);
      });

      for (const [what, failure, says] of [
        ['a dropped connection', { drop: true, apply: true }, /DELETE .* failed: /],
        ['an HTTP 500', { status: 500 }, /HTTP 500/],
        ['an HTTP 408', { status: 408 }, /HTTP 408/],
        ['an HTTP 200 with a body', { status: 200, body: { time_entry: { id: 972 } } }, /answered the deletion of entry 972 with HTTP 200 and a body, not with 204 and no body/],
        ['an HTTP 200 with no body', { status: 200, body: undefined }, /answered the deletion of entry 972 with HTTP 200 and no body, not with 204 and no body/],
      ]) {
        it(`reports ${what} as unknown, keeps the entry in the ledger, and says what to do before a rerun`, async () => {
          await outcome(failure, { state: 'unknown', says: new RegExp(`${says.source}.*Entry 972 may or may not still exist\\. Look it up in FreshBooks before a rerun: if it still exists, a rerun deletes it, and if it is gone, remove 972 from acme/widgets:2026-10-23 in ledger\\.json beside the config first, or the next plan blocks on it`) });
          assert.deepEqual(ledger()[former('2026-10-23')], [972, 973]);
        });
      }

      it('after an unknown outcome on a deleted entry, blocks the next plan with the same way forward, and plans again once the ledger drops it', async () => {
        const lines = await outcome({ drop: true, apply: true }, { state: 'unknown', says: /may or may not still exist/ });
        const blocked = await plan(lines);
        assert.equal(blocked.approval, null);
        assert.match(blocked.blocked.map((b) => b.reason).join('\n'), /the ledger records entry 972 for acme\/widgets:2026-10-23, but FreshBooks lists no such entry .*\. If it was deleted or moved, remove 972 from acme\/widgets:2026-10-23 in ledger\.json beside the config/);
        writeLedger({ ...ledger(), [former('2026-10-23')]: [973] });
        const report = await planAndPush(lines);
        assert.deepEqual(report.deleted.map((d) => d.id), [973]);
      });

      it('reports a deleted entry that the ledger cannot drop as deleted, names it, and stops', async () => {
        const lines = surplusDay();
        const { approval } = await plan(lines);
        const file = linesFile(lines);
        chmodSync(box.root, 0o555);
        try {
          await assert.rejects(cli('push', '--lines', file, '--approve', approval), (error) => {
            assert.deepEqual(error.report.deleted, [{ key: former('2026-10-23'), id: 972, into: 971 }]);
            assert.equal(error.report.failed.deleted, 'yes');
            assert.match(error.report.failed.error, /^entry 972 is deleted, but the ledger could not drop it: .*\. Remove 972 from acme\/widgets:2026-10-23 in ledger\.json beside the config before a rerun, or the next plan blocks on it$/);
            assert.deepEqual(error.report.deletions_not_attempted, [{ key: former('2026-10-23'), id: 973 }]);
            return true;
          });
        } finally {
          chmodSync(box.root, 0o755);
        }
        assert.deepEqual([Boolean(entryOf(972)), Boolean(entryOf(973))], [false, true]);
      });

      it('refuses before any call a deletion with no valid id, no ledger or tag match, no unbilled flag, no survivor, a survivor of another repo or day, or that is also created, updated or kept', async () => {
        const calls = [];
        const client = { request: async (method, path) => { calls.push([method, path]); return { status: 204, empty: true }; } };
        const K = (n) => `acme/widgets#${n}:2026-10-23`;
        const d = { key: K(2), id: 2, repo: 'acme/widgets', date: '2026-10-23', note: 'PR #2: Search', hours: 0.25, into: 1, via: 'ledger', rate: 'hourly', billed: false, service: { from: 9, to: 9 } };
        const base = {
          business_id: 77, blocked: [], create: [], update: [], delete: [d], kept: [],
          skip: [{ key: K(1), label: 'PR #1: Search', rate: 'hourly', existing_id: 1 }, { key: K(3), label: 'PR #3: Search', rate: 'hourly', existing_id: 3 }],
          matched: [1, 2, 3, 4].map((n) => ({ key: K(n), id: n, via: 'ledger' })),
        };
        const attempt = (fields) => {
          const crafted = { ...base, ...fields };
          const approval = approvalCode(77, crafted.create, crafted.update, crafted.delete);
          return pushPlan({ client, plan: { ...crafted, approval }, approval });
        };
        const update = { key: K(2), id: 2, repo: 'acme/widgets', from: { duration: 1800 }, to: { duration: 900 }, time_entry: { is_logged: true, started_at: at('2026-10-23 10:00:00'), duration: 900, note: 'PR #2: Search', client_id: 5, project_id: 40, service_id: 9, billable: true } };
        for (const [fields, says] of [
          [{ delete: [{ ...d, id: 0 }] }, /has no valid entry id or key/],
          [{ delete: [{ ...d, id: '2' }] }, /has no valid entry id or key/],
          [{ delete: [{ ...d, key: 'mike' }] }, /has no valid entry id or key/],
          [{ delete: [{ ...d, via: 'note' }] }, /was not matched by the ledger or a tag/],
          [{ matched: base.matched.filter((m) => m.id !== 2) }, /was not matched by the ledger or a tag/],
          [{ matched: base.matched.map((m) => (m.id === 2 ? { ...m, via: 'note' } : m)) }, /was not matched by the ledger or a tag/],
          [{ delete: [{ ...d, billed: true }] }, /is not listed as unbilled/],
          [{ delete: [{ ...d, billed: undefined }] }, /is not listed as unbilled/],
          [{ delete: [{ ...d, into: 99 }] }, /which is no entry of this plan that keeps its time/],
          [{ delete: [{ ...d, into: 2 }] }, /which is no entry of this plan that keeps its time/],
          [{ delete: [{ ...d, into: 4 }] }, /which is no entry of this plan that keeps its time/],
          [{ delete: [{ ...d, into: 3 }, { ...d, key: K(3), id: 3, into: 1 }] }, /which is no entry of this plan that keeps its time/],
          [{ matched: base.matched.map((m) => (m.id === 1 ? { ...m, via: 'note' } : m)) }, /which is no entry of this plan that keeps its time/],
          [{ skip: [{ ...base.skip[0], via: 'note' }, base.skip[1]] }, /which is no entry of this plan that keeps its time/],
          [{ skip: [{ ...base.skip[0], reason: 'unrecorded entry' }, base.skip[1]] }, /which is no entry of this plan that keeps its time/],
          [{ matched: base.matched.map((m) => (m.id === 1 ? { ...m, key: 'acme/widgets#1:2026-10-24' } : m)) }, /names entry 1, which belongs to another repo or day/],
          [{ matched: base.matched.map((m) => (m.id === 1 ? { ...m, key: 'acme/gadgets#1:2026-10-23' } : m)) }, /names entry 1, which belongs to another repo or day/],
          [{ matched: [...base.matched, { key: 'acme/widgets#1:2026-10-24', id: 1, via: 'ledger' }] }, /names entry 1, which belongs to another repo or day/],
          [{ create: [{ key: K(5), keys: [K(5), K(2)], time_entry: { note: 'PR #5: Search' } }] }, /is also created, updated, kept as the entry of a line or deleted twice/],
          [{ update: [update] }, /is also created, updated, kept as the entry of a line or deleted twice/],
          [{ skip: [...base.skip, { key: K(2), label: 'PR #2: Search', rate: 'hourly', existing_id: 2 }] }, /is also created, updated, kept as the entry of a line or deleted twice/],
          [{ delete: [d, { ...d, key: K(3), id: 3, into: 2 }] }, /is also created, updated, kept as the entry of a line or deleted twice/],
          [{ delete: [d, d] }, /is also created, updated, kept as the entry of a line or deleted twice/],
          [{ delete: undefined }, /the plan holds no list of deletions/],
        ]) {
          await assert.rejects(attempt(fields), (error) => {
            assert.match(error.message, says);
            assert.match(error.message, /nothing was created, updated or deleted/);
            return true;
          });
        }
        assert.deepEqual(calls, []);
        const report = await attempt({});
        assert.deepEqual(report.deleted, [{ key: K(2), id: 2, into: 1 }]);
        assert.deepEqual(calls, [['DELETE', '/timetracking/business/77/time_entries/2']]);
        const general = await attempt({ matched: base.matched.map((m) => (m.id === 1 ? { ...m, key: 'acme/widgets:2026-10-23' } : m)) });
        assert.deepEqual(general.deleted, [{ key: K(2), id: 2, into: 1 }]);
      });

      it('voids the approval code when the project, client, billable flag, start or billed field of a surplus entry changes, and sends no call that writes', async () => {
        const lines = surplusDay();
        const result = await plan(lines);
        const writes = () => server.state.log.filter((r) => r.method !== 'GET' && r.path.includes('time_entries'));
        for (const [field, value] of [['project_id', 41], ['client_id', 6], ['billable', false], ['started_at', at('2026-10-23 17:00:00')], ['billed', true]]) {
          const before = entryOf(972)[field];
          entryOf(972)[field] = value;
          if (field !== 'billed') assert.deepEqual({ ...(await plan(lines)), approval: null }, { ...result, approval: null });
          await assert.rejects(push(lines, result.approval), /the approval code does not match the current plan; nothing was created, updated or deleted/);
          assert.deepEqual(writes(), []);
          entryOf(972)[field] = before;
        }
        const report = await push(lines, result.approval);
        assert.deepEqual(report.deleted.map((d) => d.id), [972, 973]);
      });

      it('voids the approval code when the project or the start of an unchanged survivor changes, and sends no call that writes', async () => {
        const lines = surplusDay();
        const result = await plan(lines);
        assert.deepEqual([result.update, result.skip.map((s) => s.existing_id), result.delete.map((d) => d.into)], [[], [971], [971, 971]]);
        const writes = () => server.state.log.filter((r) => r.method !== 'GET' && r.path.includes('time_entries'));
        for (const [field, value] of [['project_id', 41], ['started_at', at('2026-10-23 11:00:00')]]) {
          const before = entryOf(971)[field];
          entryOf(971)[field] = value;
          assert.deepEqual({ ...(await plan(lines)), approval: null }, { ...result, approval: null });
          await assert.rejects(push(lines, result.approval), /the approval code does not match the current plan; nothing was created, updated or deleted/);
          assert.deepEqual(writes(), []);
          entryOf(971)[field] = before;
        }
        const report = await push(lines, result.approval);
        assert.deepEqual(report.deleted.map((d) => d.id), [972, 973]);
      });

      it('reports a 404 the ledger cannot record as gone, names the ledger edit, and the next plan blocks on it', async () => {
        const lines = surplusDay();
        const { approval } = await plan(lines);
        const file = linesFile(lines);
        server.state.failures.push({ method: 'DELETE', path: 'time_entries/972', status: 404, apply: true });
        chmodSync(box.root, 0o555);
        try {
          await assert.rejects(cli('push', '--lines', file, '--approve', approval), (error) => {
            assert.deepEqual(error.report.deleted, []);
            assert.equal(error.report.failed.deleted, 'gone');
            assert.match(error.report.failed.error, /^FreshBooks answered HTTP 404, so entry 972 is gone, but the ledger could not drop it: .*\. Remove 972 from acme\/widgets:2026-10-23 in ledger\.json beside the config before a rerun, or the next plan blocks on it$/);
            assert.deepEqual(error.report.deletions_not_attempted, [{ key: former('2026-10-23'), id: 973 }]);
            return true;
          });
        } finally {
          chmodSync(box.root, 0o755);
        }
        assert.deepEqual([Boolean(entryOf(972)), Boolean(entryOf(973))], [false, true]);
        assert.deepEqual(ledger()[former('2026-10-23')], [972, 973]);
        const next = await plan(lines);
        assert.equal(next.approval, null);
        assert.match(next.blocked.map((b) => b.reason).join('\n'), /the ledger records entry 972 for acme\/widgets:2026-10-23, but FreshBooks lists no such entry/);
      });

      it('keeps the former key in the ledger at a plan that holds only deletions or only creates, and moves it after the push', async () => {
        const p30 = work({ number: 30, active: 5400, date: '2026-10-21', former: 'primary' });
        writeLedger({ [former('2026-10-21')]: [2010, 2011] });
        server.state.entries.push(held(2010, at('2026-10-21 15:00:00'), 'PR #30: Search', { duration: 1800 }), held(2011, at('2026-10-21 16:00:00'), 'PR #30: Search'));
        const deletes = await plan([p30]);
        assert.deepEqual([deletes.create, deletes.update, deletes.delete.map((d) => d.id)], [[], [], [2011]]);
        assert.deepEqual(deletes.rekey, [{ id: 2010, from: former('2026-10-21'), to: p30.key }]);
        assert.deepEqual(ledger(), { [former('2026-10-21')]: [2010, 2011] });
        await push([p30], deletes.approval);
        assert.deepEqual(ledger(), { [p30.key]: [2010] });

        writeLedger({ [former('2026-10-21')]: [2010] });
        const p50 = work({ number: 50, active: 900, date: '2026-10-22' });
        const creates = await plan([p30, p50]);
        assert.deepEqual([creates.create.map((e) => e.key), creates.update, creates.delete], [[p50.key], [], []]);
        assert.deepEqual(creates.rekey, [{ id: 2010, from: former('2026-10-21'), to: p30.key }]);
        assert.deepEqual(ledger(), { [former('2026-10-21')]: [2010] });
        const report = await push([p30, p50], creates.approval);
        assert.deepEqual(ledger(), { [p30.key]: [2010], [p50.key]: [report.created[0].id] });
      });

      it('leaves nothing to do after a full push for a former general pair, a surviving former general entry, an issue with its PR and a shared general day, also when another line grows largest', async () => {
        const lines = [
          work({ number: 20, active: 2700, date: '2026-10-20', former: 'primary' }),
          work({ number: 30, active: 5400, date: '2026-10-21', former: 'primary' }),
          work({ number: 31, active: 5400, date: '2026-10-21', former: 'shared' }),
          work({ kind: 'issue', number: 858, active: 1800, date: '2026-10-22' }),
          work({ number: 885, issue: 858, active: 900, date: '2026-10-22' }),
          work({ number: 40, active: 2700, date: '2026-10-23', former: 'primary' }),
          work({ number: 41, active: 2700, date: '2026-10-23', former: 'shared' }),
          work({ number: 42, active: 2700, date: '2026-10-23', former: 'shared' }),
        ];
        const [p20, p30, p31, i858, p885, p40, p41, p42] = lines;
        writeLedger({
          [p20.key]: [2001], [former('2026-10-20')]: [2002],
          [former('2026-10-21')]: [2010, 2011], [p31.key]: [2012],
          [i858.key]: [2021], [p885.key]: [2022],
          [p40.key]: [2031], [p41.key]: [2032], [former('2026-10-23')]: [2033],
        });
        server.state.entries.push(
          held(2001, p20.first_work, 'PR #20: Search'),
          held(2002, at('2026-10-20 15:00:00'), 'PR #20: Search', { duration: 1800 }),
          held(2010, at('2026-10-21 15:00:00'), 'PR #30: Search'),
          held(2011, at('2026-10-21 16:00:00'), 'PR #30: Search'),
          held(2012, p31.first_work, 'PR #31: Search'),
          held(2021, i858.first_work, 'Issue #858: Search'),
          held(2022, p885.first_work, 'PR #885: Search'),
          held(2031, p40.first_work, 'PR #40: Search'),
          held(2032, p41.first_work, 'PR #41: Search'),
          held(2033, at('2026-10-23 15:00:00'), 'PR #40: Search', { duration: 2700 }),
        );
        const result = await plan(lines);
        assert.deepEqual(result.delete.map((d) => [d.id, d.into]), [[2002, 2001], [2011, 2010], [2022, 2021], [2033, 2031]]);
        assert.deepEqual(result.create.map((e) => e.key), [p42.key]);
        const report = await push(lines, result.approval);
        assert.deepEqual(report.deleted.map((d) => d.id), [2002, 2011, 2022, 2033]);
        assert.deepEqual(ledger(), {
          [p20.key]: [2001], [p30.key]: [2010], [p31.key]: [2012], [i858.key]: [2021],
          [p40.key]: [2031], [p41.key]: [2032], [p42.key]: [report.created[0].id],
        });
        const again = await plan(lines);
        assert.deepEqual([again.create, again.update, again.delete, again.blocked], [[], [], [], []]);

        const grown = [
          p20,
          { ...p30, former: 'shared', active_seconds: 2700, billable_hours: 0.25 },
          { ...p31, former: 'primary' },
          { ...i858, active_seconds: 900 },
          { ...p885, active_seconds: 1800 },
          { ...p40, former: 'shared' },
          { ...p41, former: 'primary' },
          p42,
        ];
        const later = await plan(grown);
        assert.deepEqual([later.create, later.delete, later.blocked], [[], [], []]);
        assert.deepEqual(later.update.map((u) => [u.id, u.to]), [[2010, { duration: 900 }]]);
      });

      it('moves a surviving former general entry to its line in the ledger only after the push, or at a plan with nothing to change', async () => {
        const lines = [work({ number: 30, active: 5400, date: '2026-10-21', former: 'primary' }), work({ number: 31, active: 5400, date: '2026-10-21', former: 'shared' })];
        const [p30, p31] = lines;
        writeLedger({ [former('2026-10-21')]: [2010], [p31.key]: [2012] });
        server.state.entries.push(held(2010, at('2026-10-21 15:00:00'), 'PR #30: Search'), held(2012, p31.first_work, 'PR #31: Search', { duration: 1800 }));
        const result = await plan(lines);
        assert.deepEqual(result.rekey, [{ id: 2010, from: former('2026-10-21'), to: p30.key }]);
        assert.deepEqual(ledger()[former('2026-10-21')], [2010]);
        assert.equal((await plan(lines)).approval, result.approval);
        const file = linesFile(lines);
        chmodSync(box.root, 0o555);
        try {
          await assert.rejects(cli('push', '--lines', file, '--approve', result.approval), (error) => {
            assert.deepEqual(error.report.updated.map((u) => u.id), [2010]);
            assert.deepEqual(error.report.failed.action, 'ledger');
            assert.match(error.report.failed.error, /^every change is in FreshBooks, but the ledger could not record entry 2010 under acme\/widgets#30:2026-10-21 instead of acme\/widgets:2026-10-21: .*\. A rerun of bin\/plan\.sh records it$/);
            return true;
          });
        } finally {
          chmodSync(box.root, 0o755);
        }
        assert.deepEqual(ledger()[former('2026-10-21')], [2010]);
        const quiet = await plan(lines);
        assert.deepEqual([quiet.create, quiet.update, quiet.delete, quiet.blocked], [[], [], [], []]);
        assert.deepEqual(ledger(), { [p30.key]: [2010], [p31.key]: [2012] });
        const flipped = await plan([{ ...p30, former: 'shared' }, { ...p31, former: 'primary' }]);
        assert.deepEqual([flipped.create, flipped.update, flipped.delete, flipped.blocked], [[], [], [], []]);
      });
    });
  });

  describe('range', () => {
    const range = async (now) => JSON.parse(await run(['range', '--config', configPath], { keychain, base: server.url, log: () => {}, now: () => Date.parse(now) }));

    it('starts the default range at the latest tagged day in FreshBooks', async () => {
      server.state.entries.push(
        { id: 1, started_at: at('2026-10-20 09:00:00'), note: 'PR #3: Work [wbi:acme/widgets#3:2026-10-20]' },
        { id: 2, started_at: at('2026-10-22 09:00:00'), note: 'General [WBI:Acme/Widgets:2026-10-22]' },
        { id: 3, started_at: at('2026-10-25 09:00:00'), note: 'A meeting I logged by hand' },
      );
      const out = await range('2026-11-03T18:00:00Z');
      assert.deepEqual(out, {
        today: '2026-11-03',
        last_billed: '2026-10-22',
        choices: [
          { label: 'Since last billed', description: '2026-10-22 to 2026-11-03', from: '2026-10-22', to: '2026-11-03' },
          { label: 'This month so far', description: '2026-11-01 to 2026-11-03', from: '2026-11-01', to: '2026-11-03' },
          { label: 'Last month', description: '2026-10-01 to 2026-10-31', from: '2026-10-01', to: '2026-10-31' },
        ],
      });
      const query = new URL(server.state.log.find((r) => r.path.endsWith('/time_entries')).url, 'http://x').searchParams;
      assert.equal(query.get('started_from'), new Date(zonedMidnight('2025-11-02', TZ)).toISOString());
      assert.equal(query.get('started_to'), new Date(zonedMidnight('2026-11-04', TZ)).toISOString());
    });

    it('offers no since-last-billed range when no entry carries a tag, and uses the config timezone for today', async () => {
      server.state.entries.push({ id: 3, started_at: at('2026-10-25 09:00:00'), note: 'A meeting I logged by hand' });
      const out = await range('2026-11-01T05:00:00Z');
      assert.equal(out.today, '2026-10-31');
      assert.equal(out.last_billed, null);
      assert.deepEqual(out.choices.map((c) => c.label), ['This month so far', 'Last month']);
      assert.deepEqual(out.choices[1], { label: 'Last month', description: '2026-09-01 to 2026-09-30', from: '2026-09-01', to: '2026-09-30' });
    });

    it('rolls last month back over a year end and never starts after today', () => {
      assert.deepEqual(rangeChoices('2026-01-05', '2026-02-01').choices.map((c) => [c.from, c.to]), [
        ['2026-01-05', '2026-01-05'], ['2026-01-01', '2026-01-05'], ['2025-12-01', '2025-12-31'],
      ]);
    });

    it('reads the latest tag date across several tags in one note', () => {
      assert.equal(lastBilledDate([{ note: 'x [wbi:a/b:2026-01-02] [wbi:a/b#4:2026-03-01]' }, { note: null }, {}]), '2026-03-01');
      assert.equal(lastBilledDate([{ note: '[wbi:a/b:2026-02-30]' }]), null);
    });
  });

  describe('setup', () => {
    it('copies the example config only when none exists', async () => {
      const fresh = join(box.root, 'nested', 'dir', 'config.json');
      const first = JSON.parse(await run(['init', '--config', fresh], { keychain }));
      assert.deepEqual(first, { config_path: fresh, created: true });
      const example = readFileSync(new URL('../assets/config.example.json', import.meta.url), 'utf8');
      assert.equal(readFileSync(fresh, 'utf8'), example);
      writeFileSync(fresh, '{"edited":true}');
      assert.deepEqual(JSON.parse(await run(['init', '--config', fresh], { keychain })), { config_path: fresh, created: false });
      assert.equal(readFileSync(fresh, 'utf8'), '{"edited":true}');
    });

    it('saves the settings, client id and redirect URI, and keeps the mappings and business', async () => {
      const out = JSON.parse(await cli('configure', '--human-minutes-per-ai-hour', '30', '--idle-gap-minutes', '10',
        '--rounding-step-hours', '0.5', '--timezone', 'Europe/Berlin', '--client-id', 'client-xyz', '--redirect-uri', 'https://127.0.0.1:9443/cb', '--business-id', '78'));
      assert.deepEqual(out.saved, {
        human_minutes_per_ai_hour: 30, idle_gap_minutes: 10, rounding_step_hours: 0.5, timezone: 'Europe/Berlin',
        freshbooks: { client_id: 'client-xyz', redirect_uri: 'https://127.0.0.1:9443/cb', business_id: 78 },
      });
      const saved = JSON.parse(readFileSync(configPath, 'utf8'));
      assert.equal(saved.idle_gap_minutes, 10);
      assert.deepEqual(saved.freshbooks, { client_id: 'client-xyz', redirect_uri: 'https://127.0.0.1:9443/cb', business_id: 78, account_id: 'acct9', repos: { 'acme/widgets': MAPPING } });
      await cli('configure', '--timezone', 'system');
      assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).timezone, null);
      await cli('configure', '--rounding-step-hours', '0.016666666666666666');
      assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).rounding_step_hours, 1 / 60);
    });

    it('refuses a bad value and leaves the config alone', async () => {
      const before = readFileSync(configPath, 'utf8');
      await assert.rejects(cli('configure'), /at least one setting/);
      await assert.rejects(cli('configure', '--idle-gap-minutes', 'ten'), /--idle-gap-minutes must be a number/);
      await assert.rejects(cli('configure', '--idle-gap-minutes', ' '), /--idle-gap-minutes must be a number/);
      for (const step of ['0', '-1', '0.025', '0.0167', '0.016667']) {
        await assert.rejects(cli('configure', `--rounding-step-hours=${step}`), (error) => {
          assert.match(error.message, /rounding_step_hours must be a whole number of minutes, at least one, because FreshBooks drops the seconds of a duration/);
          assert.match(error.message, /--rounding-step-hours 0\.016666666666666666 for one minute, or 0\.25 for 15 minutes/);
          return true;
        });
      }
      await assert.rejects(cli('configure', '--timezone', 'Mars/Base'), /not a valid IANA zone/);
      await assert.rejects(cli('configure', '--client-id', 'two words'), /--client-id must be one word/);
      await assert.rejects(cli('configure', '--business-id', 'abc'), /--business-id must be a positive integer/);
      await assert.rejects(cli('configure', '--redirect-uri', 'https://example.com/callback'), /must be on localhost or 127\.0\.0\.1/);
      await assert.rejects(cli('configure', '--redirect-uri', 'not a url'), /must be on localhost or 127\.0\.0\.1/);
      await assert.rejects(cli('configure', '--redirect-uri', 'http://localhost:8080/callback'), /must be an https URL/);
      await assert.rejects(cli('configure', '--redirect-uri', 'https://localhost:8080/callback?x=1'), /must be an https URL/);
      assert.equal(readFileSync(configPath, 'utf8'), before);
    });

    it('reports the setup state without a secret or token', async () => {
      const out = await cli('status');
      assert.deepEqual(JSON.parse(out), {
        config_path: configPath,
        config_exists: true,
        settings: { human_minutes_per_ai_hour: 20, idle_gap_minutes: 15, rounding_step_hours: 0.25, timezone: TZ, timezone_follows_system: false },
        freshbooks: { client_id: CLIENT_ID, redirect_uri: 'https://localhost:8443', business_id: 77, account_id: 'acct9', mapped_repos: ['acme/widgets'] },
        system_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        client_secret_saved: true,
        logged_in: true,
      });
      for (const value of Object.values(keychain.items)) assert.ok(!out.includes(value));
    });

    it('tells a pinned timezone from one that follows the machine, even when both name the same zone', async () => {
      const system = Intl.DateTimeFormat().resolvedOptions().timeZone;
      await cli('configure', '--timezone', system);
      const pinned = JSON.parse(await cli('status')).settings;
      assert.deepEqual([pinned.timezone, pinned.timezone_follows_system], [system, false]);
      await cli('configure', '--timezone', 'system');
      const following = JSON.parse(await cli('status')).settings;
      assert.deepEqual([following.timezone, following.timezone_follows_system], [system, true]);
      updateConfig(configPath, (raw) => {
        delete raw.timezone;
      });
      assert.equal(JSON.parse(await cli('status')).settings.timezone_follows_system, true);
    });

    it('refuses to plan or push on a stored rounding step FreshBooks cannot store, reports it in the status, and lets configure repair it', async () => {
      const lines = [line({ date: '2026-10-14', pr: 12 })];
      const { approval } = await plan(lines);
      for (const step of [0, 0.025, 0.0167]) {
        server.state.log.length = 0;
        const raw = JSON.parse(readFileSync(configPath, 'utf8'));
        writeFileSync(configPath, JSON.stringify({ ...raw, rounding_step_hours: step }));
        const stored = readFileSync(configPath, 'utf8');
        const repair = /rounding_step_hours must be a whole number of minutes.*bin\/configure\.sh --rounding-step-hours 0\.016666666666666666/;
        await assert.rejects(cli('plan', '--lines', linesFile(lines)), repair);
        await assert.rejects(cli('push', '--lines', linesFile(lines), '--approve', approval), repair);
        assert.deepEqual(server.state.log, []);
        const { settings } = JSON.parse(await cli('status'));
        assert.equal(settings.rounding_step_hours, step);
        assert.match(settings.rounding_step_error, repair);
        assert.equal(settings.human_minutes_per_ai_hour, 20);
        await assert.rejects(cli('configure', '--timezone', 'UTC'), repair);
        assert.equal(readFileSync(configPath, 'utf8'), stored);
        await cli('configure', '--rounding-step-hours', '0.25');
        assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).rounding_step_hours, 0.25);
        assert.equal(JSON.parse(await cli('status')).settings.rounding_step_error, undefined);
      }
      assert.equal((await planAndPush(lines)).created.length, 1);
    });

    it('reports a missing config, a missing secret and no login', async () => {
      const empty = memoryKeychain(events);
      const missing = join(box.root, 'none.json');
      assert.deepEqual(JSON.parse(await run(['status', '--config', missing], { keychain: empty })), {
        config_path: missing, config_exists: false, client_secret_saved: false, logged_in: false,
      });
      empty.items[SECRET_ACCOUNT] = 'x';
      const partial = JSON.parse(await run(['status', '--config', configPath], { keychain: empty }));
      assert.deepEqual([partial.client_secret_saved, partial.logged_in], [true, false]);
    });
  });

  it('stores the client_secret read on stdin and never prints it', async () => {
    const out = await run(['store-secret'], { keychain, stdin: Readable.from(['new-secret-77\n']) });
    assert.equal(keychain.items[SECRET_ACCOUNT], 'new-secret-77');
    assert.doesNotMatch(out, /new-secret-77/);
    await assert.rejects(run(['store-secret'], { keychain, stdin: Readable.from(['']) }), /expected one client_secret/);
  });
});

describe('freshbooks keychain', () => {
  const box = sandbox();
  const store = join(box.root, 'keychain.json');
  after(() => box.cleanup());

  it('writes a secret on stdin, reads it back, and never puts it in arguments', () => {
    process.env.WBFT_FAKE_KEYCHAIN = store;
    const keychain = systemKeychain({ bin: FAKE_SECURITY });
    assert.equal(keychain.get(REFRESH_TOKEN), null);
    keychain.set(REFRESH_TOKEN, 'refresh-TOKEN-zz9');
    assert.equal(keychain.get(REFRESH_TOKEN), 'refresh-TOKEN-zz9');
    assert.deepEqual(JSON.parse(readFileSync(store, 'utf8')), { [`${SERVICE}/${REFRESH_TOKEN}`]: 'refresh-TOKEN-zz9' });
    const argv = readFileSync(`${store}.argv`, 'utf8');
    assert.doesNotMatch(argv, /refresh-TOKEN-zz9/);
    assert.doesNotMatch(argv, new RegExp(Buffer.from('refresh-TOKEN-zz9').toString('hex')));
  });

  it('fails when a write does not stick', () => {
    process.env.WBFT_FAKE_KEYCHAIN = store;
    process.env.WBFT_FAKE_KEYCHAIN_DROP_WRITES = '1';
    try {
      assert.throws(() => systemKeychain({ bin: FAKE_SECURITY }).set(ACCESS_TOKEN, 'x'), /saving access_token failed/);
    } finally {
      delete process.env.WBFT_FAKE_KEYCHAIN_DROP_WRITES;
    }
  });
});

describe('freshbooks settings', () => {
  const settings = (freshbooks) => freshbooksSettings(normalizeConfig({ ...config(), freshbooks }));

  it('defaults the redirect URI and lets config override it', () => {
    assert.equal(settings({}).redirect_uri, 'https://localhost:8443');
    assert.equal(settings({ redirect_uri: 'https://localhost:8443' }).redirect_uri, 'https://localhost:8443');
    assert.equal(settings({ redirect_uri: 'https://127.0.0.1:9443/cb' }).redirect_uri, 'https://127.0.0.1:9443/cb');
  });

  it('refuses a redirect URI that is not https or carries a query', () => {
    assert.throws(() => settings({ redirect_uri: 'http://localhost:8080/callback' }), /https URL with no query/);
    assert.throws(() => settings({ redirect_uri: 'https://localhost:8080/callback?x=1' }), /https URL with no query/);
  });

  it('refuses a mapping that is not lower case or lacks an id', () => {
    assert.throws(() => settings({ repos: { 'Acme/Widgets': MAPPING } }), /lower-case owner\/name/);
    assert.throws(() => settings({ repos: { 'acme/widgets': { client_id: 5, project_id: 40 } } }), /needs positive integer/);
  });

  it('loads a mapping with one service, or with a flat-rate service too, and no saved marks', () => {
    assert.deepEqual(settings({ repos: { 'acme/widgets': MAPPING } }).repos, { 'acme/widgets': MAPPING });
    assert.deepEqual(settings({ repos: { 'acme/widgets': { ...MAPPING, flat_rate_service_id: 11 } } }).repos['acme/widgets'].flat_rate_service_id, 11);
    assert.deepEqual(settings({}).flat_rate_prs, {});
  });

  it('refuses a flat-rate service that is not an id or equals the hourly service', () => {
    for (const flat of [0, '11', 9, null]) {
      assert.throws(() => settings({ repos: { 'acme/widgets': { ...MAPPING, flat_rate_service_id: flat } } }), /flat_rate_service_id must be a positive integer other than service_id/);
    }
  });

  it('refuses saved marks that are not distinct PR numbers under a lower-case repo', () => {
    assert.deepEqual(settings({ flat_rate_prs: { 'acme/widgets': [12, 13] } }).flat_rate_prs, { 'acme/widgets': [12, 13] });
    assert.throws(() => settings({ flat_rate_prs: [] }), /flat_rate_prs must be an object/);
    assert.throws(() => settings({ flat_rate_prs: { 'Acme/Widgets': [12] } }), /flat_rate_prs key "Acme\/Widgets" must be a lower-case owner\/name/);
    for (const prs of [[12, 12], [0], ['12'], 12]) {
      assert.throws(() => settings({ flat_rate_prs: { 'acme/widgets': prs } }), /must be a list of distinct PR numbers/);
    }
  });

  it('loads a config that holds only mappings and PR marks, as written by the earlier release', () => {
    const map = { client_id: 1172627, project_id: 12126825, service_id: 24739129, flat_rate_service_id: 26013013 };
    const repos = { 'crossbibleinc/data-importer': map, 'crossbibleinc/bible-models': map, 'crossbibleinc/third': map };
    const prs = { 'crossbibleinc/data-importer': [44, 45], 'crossbibleinc/bible-models': [11] };
    const loaded = settings({ repos, flat_rate_prs: prs });
    assert.deepEqual([loaded.repos, loaded.flat_rate_prs, loaded.flat_rate_issues, loaded.flat_rate_days], [repos, prs, {}, {}]);
  });

  it('loads saved issue and day marks, defaults them to empty, and refuses bad ones', () => {
    assert.deepEqual([settings({}).flat_rate_issues, settings({}).flat_rate_days], [{}, {}]);
    const loaded = settings({ flat_rate_prs: { 'acme/widgets': [45] }, flat_rate_issues: { 'acme/widgets': [36] }, flat_rate_days: { 'acme/widgets': ['2026-10-19'] } });
    assert.deepEqual([loaded.flat_rate_prs, loaded.flat_rate_issues, loaded.flat_rate_days], [{ 'acme/widgets': [45] }, { 'acme/widgets': [36] }, { 'acme/widgets': ['2026-10-19'] }]);
    assert.throws(() => settings({ flat_rate_issues: [] }), /flat_rate_issues must be an object/);
    assert.throws(() => settings({ flat_rate_days: { 'Acme/Widgets': ['2026-10-19'] } }), /flat_rate_days key "Acme\/Widgets" must be a lower-case owner\/name/);
    for (const issues of [[36, 36], [0], ['36']]) {
      assert.throws(() => settings({ flat_rate_issues: { 'acme/widgets': issues } }), /flat_rate_issues\.acme\/widgets must be a list of distinct issue numbers/);
    }
    for (const days of [['2026-10-19', '2026-10-19'], ['2026-02-30'], [20261019], '2026-10-19']) {
      assert.throws(() => settings({ flat_rate_days: { 'acme/widgets': days } }), /flat_rate_days\.acme\/widgets must be a list of distinct YYYY-MM-DD dates/);
    }
  });

  it('refuses to listen for a redirect URI that is not on this machine', async () => {
    await assert.rejects(waitForCode({ redirectUri: 'https://example.com/callback', state: 's', cert: {}, log: () => {} }), /not localhost or 127\.0\.0\.1/);
  });

  const occupy = (address = '127.0.0.1') => new Promise((resolve) => {
    const blocker = createServer((socket) => socket.end());
    blocker.once('error', () => resolve(null));
    blocker.listen(0, address, () => resolve(blocker));
  });

  for (const [host, address] of [['localhost', '127.0.0.1'], ['localhost', '::1'], ['127.0.0.1', '127.0.0.1']]) {
    it(`fails at once, naming the port, when another process holds the ${host} redirect port on ${address}`, async (t) => {
      const blocker = await occupy(address);
      if (!blocker) return t.skip(`this machine cannot listen on ${address}`);
      const { port } = blocker.address();
      const started = Date.now();
      try {
        await assert.rejects(
          waitForCode({ redirectUri: `https://${host}:${port}`, state: 's', cert: selfSignedCert(), timeoutMs: 4000, onListening: () => {}, log: () => {} }),
          (error) => {
            assert.match(error.message, new RegExp(`port ${port} on ${host} is already in use by another process`));
            assert.match(error.message, /\/workbench-freshbooks-timetracking:setup to pick another redirect URI/);
            assert.match(error.message, /set the same URI on the FreshBooks app/);
            return true;
          },
        );
        assert.ok(Date.now() - started < 3000);
      } finally {
        blocker.close();
      }
    });
  }

  it('fails after the probe timeout, naming the port, when the holder of the redirect port never answers', { timeout: 3000 }, async () => {
    const blocker = await occupy();
    const { port } = blocker.address();
    await new Promise((resolve) => blocker.close(resolve));
    const silent = () => Object.assign(new EventEmitter(), {
      setTimeout(ms, onTimeout) {
        this.timer = setTimeout(onTimeout, ms);
      },
      destroy() {
        clearTimeout(this.timer);
      },
    });
    const started = Date.now();
    await assert.rejects(
      waitForCode({ redirectUri: `https://localhost:${port}`, state: 's', cert: selfSignedCert(), timeoutMs: 1500, onListening: () => {}, log: () => {}, probe: { connect: silent, timeoutMs: 200 } }),
      new RegExp(`port ${port} on localhost is already in use by another process`),
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 190 && elapsed < 1000, `took ${elapsed} ms`);
  });

  it('catches the code on a redirect URI with no path', async () => {
    const blocker = await occupy();
    const { port } = blocker.address();
    await new Promise((resolve) => blocker.close(resolve));
    const code = await waitForCode({
      redirectUri: `https://localhost:${port}`,
      state: 's',
      cert: selfSignedCert(),
      timeoutMs: 4000,
      log: () => {},
      onListening: () => get(`https://localhost:${port}/?code=c1&state=s`, { rejectUnauthorized: false }, (res) => res.resume()),
    });
    assert.equal(code, 'c1');
  });

  it('refuses an API base that is plain http on a host that is not loopback', () => {
    const saved = process.env.WBFT_FRESHBOOKS_API;
    const baseFor = (value) => {
      process.env.WBFT_FRESHBOOKS_API = value;
      return apiBase();
    };
    try {
      assert.throws(() => baseFor('http://api.freshbooks.com'), /must use https unless its host is loopback/);
      assert.throws(() => baseFor('ftp://127.0.0.1'), /must use https/);
      assert.equal(baseFor('http://127.0.0.1:9/'), 'http://127.0.0.1:9');
      assert.equal(baseFor('http://localhost:9'), 'http://localhost:9');
      assert.equal(baseFor('https://api.example.test'), 'https://api.example.test');
    } finally {
      if (saved === undefined) delete process.env.WBFT_FRESHBOOKS_API;
      else process.env.WBFT_FRESHBOOKS_API = saved;
    }
  });

  it('removes its temp file when saving the config fails', () => {
    const box = sandbox();
    try {
      const path = join(box.root, 'config.json');
      writeFileSync(path, JSON.stringify(config()));
      assert.throws(() => updateConfig(path, () => {
        rmSync(path);
        mkdirSync(join(path, 'blocker'), { recursive: true });
      }));
      assert.deepEqual(readdirSync(box.root), ['config.json']);
    } finally {
      box.cleanup();
    }
  });
});

describe('freshbooks business', () => {
  const me = (...businesses) => ({ response: { business_memberships: businesses.map((business) => ({ business })) } });

  it('picks the only business, or the configured one', () => {
    assert.deepEqual(pickBusiness(me({ id: 1, account_id: 'a1', name: 'One' })), { business_id: 1, account_id: 'a1', name: 'One' });
    assert.equal(pickBusiness(me({ id: 1, account_id: 'a1' }, { id: 2, account_id: 'a2' }), 2).account_id, 'a2');
  });

  it('refuses a login with no account, or several businesses and none chosen', () => {
    assert.throws(() => pickBusiness(me({ id: 1, account_id: null })), /no business with an accounting account/);
    assert.throws(() => pickBusiness({ response: {} }), /no business with an accounting account/);
    assert.throws(() => pickBusiness(me({ id: 1, account_id: 'a1' }, { id: 2, account_id: 'a2' })), /several businesses: 1 \(unnamed\), 2/);
    assert.throws(() => pickBusiness(me({ id: 1, account_id: 'a1' }), 3), /business 3 is not one/);
  });
});
