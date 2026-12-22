import { createHash } from 'node:crypto';

import { REPO } from '../config.mjs';
import { billableHours } from '../estimate.mjs';
import { addDays, isDate, localDate, zonedMidnight } from '../time.mjs';
import { createTimeEntry, deleteTimeEntry, listTimeEntries, updateTimeEntry } from './api.mjs';
import { KEY, ledgerIds } from './ledger.mjs';

const LEGACY = /\[wbi:([a-z0-9_.-]+\/[a-z0-9_.-]+(?:#\d+)?:\d{4}-\d{2}-\d{2})\]/gi;
const INTERNAL = /\[wbi:/i;

export class ApprovalError extends Error {}

export class PushError extends Error {
  constructor(message, report) {
    super(message);
    this.report = report;
  }
}

const KINDS = ['pr', 'issue', 'general'];
const FORMER = [null, 'primary', 'shared'];
const FIELDS = ['billable', 'service_id', 'note', 'duration'];
const BODY = ['is_logged', 'started_at', 'duration', 'note', 'client_id', 'project_id', 'service_id', 'billable'];

const bad = (message) => {
  throw new Error(`lines: ${message}`);
};

export const legacyKeys = (note) => [...String(note ?? '').matchAll(LEGACY)].map((m) => m[1].toLowerCase());

const stripLegacy = (note) => String(note ?? '').replace(LEGACY, '').replace(/\s+/g, ' ').trim();

const PICTOGRAPHS = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{FE0E}\u{FE0F}\u{200D}\u{20E3}]/gu;

export const sameNote = (a, b) => [a, b].map((n) => String(n ?? '').replace(PICTOGRAPHS, '').replace(/\s+/g, ' ').trim()).reduce((x, y) => x === y);

const expectedKey = ({ repo, date, kind, pr, issue }) =>
  (kind === 'general' ? `${repo.toLowerCase()}:${date}` : `${repo.toLowerCase()}#${kind === 'pr' ? pr : issue}:${date}`);

const formerKey = (line) => `${line.repo.toLowerCase()}:${line.date}`;

function checkLine(line) {
  if (!line || typeof line !== 'object') bad('every line must be an object');
  const { repo, date, key, label, billable_hours: hours, first_work: firstWork } = line;
  if (typeof repo !== 'string' || !REPO.test(repo)) bad(`a line has an invalid repo ${JSON.stringify(repo)}`);
  if (!isDate(date)) bad(`a line in ${repo} has an invalid date`);
  if (!KINDS.includes(line.kind)) bad(`a line in ${repo} on ${date} has an unknown kind ${JSON.stringify(line.kind)}`);
  if (line.kind === 'pr' && !(Number.isInteger(line.pr) && line.pr > 0)) bad(`a PR line in ${repo} on ${date} has no valid pr`);
  if (line.kind === 'issue' && !(Number.isInteger(line.issue) && line.issue > 0)) bad(`an issue line in ${repo} on ${date} has no valid issue`);
  if (typeof key !== 'string' || !KEY.test(key) || key !== expectedKey(line)) {
    bad(`a line in ${repo} on ${date} has an invalid key ${JSON.stringify(key)}; estimate again`);
  }
  if (typeof label !== 'string' || !label.trim()) bad(`${key} has no label`);
  if (INTERNAL.test(label)) bad(`${key} has a label that holds an internal key`);
  if (typeof hours !== 'number' || !Number.isFinite(hours) || hours <= 0) bad(`${key} has no positive billable_hours`);
  if (typeof firstWork !== 'string' || !Number.isFinite(Date.parse(firstWork))) bad(`${key} has no valid first_work`);
  if (!FORMER.includes(line.former ?? null) || (line.kind === 'general' && line.former)) bad(`${key} has an invalid former ${JSON.stringify(line.former)}`);
  if (!Number.isInteger(line.active_seconds) || line.active_seconds < 0) bad(`${key} has no valid active_seconds; estimate again`);
  if (line.kind === 'pr' && (line.issue ?? null) !== null) {
    if (!(Number.isInteger(line.issue) && line.issue > 0)) bad(`${key} has an invalid issue ${JSON.stringify(line.issue)}`);
    if (typeof line.issue_repo !== 'string' || !REPO.test(line.issue_repo)) bad(`${key} has an invalid issue_repo ${JSON.stringify(line.issue_repo)}; estimate again`);
  }
  return line;
}

export function readLines(estimate, timezone) {
  if (!estimate || !Array.isArray(estimate.repos)) bad('expected the JSON that bin/estimate.sh prints');
  if (estimate.range?.timezone !== timezone) {
    bad(`they were estimated in ${estimate.range?.timezone ?? 'an unknown zone'}, but the config timezone is ${timezone}; estimate again`);
  }
  const lines = estimate.repos.flatMap((r) => (Array.isArray(r?.lines) ? r.lines : bad('every repo needs a lines list'))).map(checkLine);
  const seen = new Set();
  for (const { key } of lines) {
    if (seen.has(key)) bad(`the key ${key} appears twice`);
    seen.add(key);
  }
  return lines;
}

const startedAt = (line, timezone) => {
  const ms = Math.floor(Date.parse(line.first_work) / 1000) * 1000;
  if (localDate(ms, timezone) !== line.date) bad(`${line.key} starts at ${line.first_work}, which is not on ${line.date} in ${timezone}`);
  return new Date(ms).toISOString();
};

const secondsOf = (line, hours) => {
  const seconds = Math.round(hours * 3600);
  if (Math.abs(seconds - hours * 3600) > 1e-6) bad(`${line.key} has billable hours that are not whole seconds`);
  return seconds;
};

const MARK_OF = {
  pr: (line, settings) => [settings.flat_rate_prs, line.pr],
  issue: (line, settings) => [settings.flat_rate_issues, line.issue],
  general: (line, settings) => [settings.flat_rate_days, line.date],
};

export const isFlatRate = (line, settings) => {
  const [marks, value] = MARK_OF[line.kind]?.(line, settings) ?? [{}, null];
  return (marks?.[line.repo.toLowerCase()] ?? []).includes(value);
};

const isFlatDay = (line, settings) => (settings.flat_rate_days?.[line.repo.toLowerCase()] ?? []).includes(line.date);

const serviceFor = (map, flat) => (flat ? map.flat_rate_service_id ?? null : map.service_id);

const HOURS = ['human_minutes_per_ai_hour', 'rounding_step_hours'];

function checkHours(estimate, hours) {
  for (const field of HOURS) {
    if (estimate.settings?.[field] !== hours?.[field]) {
      bad(`they were estimated with ${field} ${JSON.stringify(estimate.settings?.[field] ?? null)}, but the config holds ${JSON.stringify(hours?.[field] ?? null)}; estimate again`);
    }
  }
}

const workOf = (line) => {
  if (line.kind === 'issue') return `issue ${line.repo.toLowerCase()}#${line.issue}`;
  if (line.kind === 'pr' && line.issue) return `issue ${line.issue_repo.toLowerCase()}#${line.issue}`;
  return line.kind === 'pr' ? `pr ${line.pr}` : 'branch';
};

const byTime = (a, b) => b.active_seconds - a.active_seconds || (b.kind === 'pr') - (a.kind === 'pr') || a.key.localeCompare(b.key);

const combinedSeconds = (lines, hours) => (lines.length === 1
  ? secondsOf(lines[0], lines[0].billable_hours)
  : Math.round(billableHours(lines.reduce((sum, l) => sum + l.active_seconds, 0) * 1000, hours) * 3600));

export function entriesFor(lines, settings, timezone, hours) {
  const unmapped = [...new Set(lines.filter((l) => !settings.repos[l.repo.toLowerCase()]).map((l) => l.repo))];
  if (unmapped.length) throw new Error(`plan: no FreshBooks mapping for ${unmapped.join(', ')}; save one with bin/map.sh`);
  const groups = new Map();
  for (const line of lines) {
    const id = [line.repo.toLowerCase(), line.date, isFlatRate(line, settings), workOf(line)].join('|');
    groups.set(id, [...(groups.get(id) ?? []), line]);
  }
  return [...groups.values()].map((members) => {
    const [top] = [...members].sort(byTime);
    const [first] = [...members].sort((a, b) => Date.parse(a.first_work) - Date.parse(b.first_work));
    const map = settings.repos[top.repo.toLowerCase()];
    const flat = isFlatRate(top, settings);
    const duration = combinedSeconds(members, hours);
    for (const line of members) startedAt(line, timezone);
    return {
      key: top.key,
      keys: members.map((l) => l.key),
      former_key: members.some((l) => l.former === 'primary') ? formerKey(top) : null,
      shared: members.some((l) => l.former === 'shared'),
      labels: [...new Set(members.map((l) => l.label.trim()))],
      repo: top.repo,
      date: top.date,
      label: top.label,
      pr: top.kind === 'pr' ? top.pr : null,
      rate: flat ? 'flat-rate' : 'hourly',
      billable_hours: duration / 3600,
      source: members.some((l) => l.source !== 'git') ? 'session' : 'git',
      first_work: first.first_work,
      map,
      time_entry: {
        is_logged: true,
        duration,
        started_at: startedAt(first, timezone),
        note: top.label.trim(),
        billable: true,
        client_id: map.client_id,
        project_id: map.project_id,
        service_id: serviceFor(map, flat),
      },
    };
  });
}

const noFlatService = (entries, action) => [...new Set(entries.map((e) => e.repo))]
  .map((repo) => ({ action, repo, reason: `${repo} has lines marked flat-rate but no flat-rate service mapped. Map one with map.sh --flat-rate-service, or clear the marks with flat-rate.sh` }));

const isEntryId = (id) => Number.isInteger(id) && id > 0;
const SEEN = ['billable', 'service_id', 'duration', 'started_at'];
const unseen = (hit) => SEEN.filter((key) => !Object.hasOwn(hit ?? {}, key));

const USABLE = {
  is_logged: (v) => typeof v === 'boolean',
  started_at: (v) => typeof v === 'string' && Number.isFinite(Date.parse(v)),
  duration: (v) => Number.isFinite(v),
};
const unusable = (hit) => Object.keys(USABLE).filter((key) => Object.hasOwn(hit, key) && !USABLE[key](hit[key]));

const sameValue = (key, a, b) => {
  if (key === 'started_at') return Date.parse(a) === Date.parse(b);
  if (key.endsWith('_id') && a !== null && a !== undefined && b !== null && b !== undefined) return String(a) === String(b);
  return a === b;
};

const entryName = ({ entry, hit }) => (isEntryId(hit?.id) ? `entry ${hit.id}` : entry.key);

function blockedExisting(matches, incomplete) {
  const blocked = matches.filter((m) => !isEntryId(m.hit?.id))
    .map((m) => ({ action: 'update', repo: m.entry.repo, reason: `an entry matched to ${m.entry.key} has no valid id ${JSON.stringify(m.hit?.id)}, so it cannot be updated` }));
  for (const [list, said] of [[incomplete.filter((m) => m.missing.length), 'did not return'], [incomplete.filter((m) => !m.missing.length), 'returned no valid']]) {
    if (!list.length) continue;
    const keys = [...new Set(list.flatMap((m) => (m.missing.length ? m.missing : m.invalid)))];
    blocked.push({ action: 'update', repo: list[0].entry.repo, reason: `the FreshBooks list ${said} ${keys.join(', ')} for ${list.map(entryName).join(', ')}, so the plan cannot send the full entry that a FreshBooks update requires` });
  }
  const partial = matches.filter((m) => !m.settled && unseen(m.hit).length);
  if (partial.length) {
    const keys = [...new Set(partial.flatMap(({ hit }) => unseen(hit)))];
    const which = partial.map(entryName).join(', ');
    blocked.push({ action: 'update', repo: partial[0].entry.repo, reason: `the FreshBooks list did not return ${keys.join(', ')} for ${which}, so the plan cannot compare them with the lines` });
  }
  const claims = new Map();
  for (const { entry, hit } of matches.filter((m) => isEntryId(m.hit?.id))) claims.set(hit.id, new Set([...(claims.get(hit.id) ?? []), entry.key]));
  for (const [id, set] of claims) {
    if (set.size > 1) {
      blocked.push({ action: 'update', repo: matches.find((m) => m.hit?.id === id).entry.repo, reason: `entry ${id} matches more than one line (${[...set].join(', ')}), so it is ambiguous` });
    }
  }
  return blocked;
}

export const approvalCode = (businessId, create, update, remove = []) => createHash('sha256')
  .update(JSON.stringify({
    business_id: businessId,
    create: create.map((e) => [e.key, e.time_entry]),
    update: update.map((u) => [u.id, u.key, u.from, u.to, u.time_entry]),
    delete: remove.map((d) => [d.id, d.key, d.into, d.date, d.note, d.hours, d.service, d.entry ?? null, d.survivor ?? null]),
  }))
  .digest('hex')
  .slice(0, 16);

const listedBody = (hit) => Object.fromEntries([...BODY, 'billed'].map((k) => [k, hit[k] ?? null]));

const stored = (entry) => ({
  billable: entry?.billable ?? null,
  service_id: entry?.service_id === null || entry?.service_id === undefined ? null : Number(entry.service_id),
  note: entry?.note ?? null,
  duration: Number.isFinite(entry?.duration) ? entry.duration : null,
});

export const searchWindow = (estimate, dates, timezone) => {
  const sorted = [...dates, estimate.range?.from, estimate.range?.to].filter(isDate).sort();
  return [
    new Date(zonedMidnight(addDays(sorted[0], -1), timezone)).toISOString(),
    new Date(zonedMidnight(addDays(sorted.at(-1), 2), timezone)).toISOString(),
  ];
};

function matcher(existing, ledger, timezone) {
  const byId = new Map(existing.filter((e) => isEntryId(e?.id)).map((e) => [e.id, e]));
  const recorded = new Set(Object.values(ledger.entries).flat());
  const tagged = new Map();
  for (const hit of existing) for (const key of legacyKeys(hit?.note)) tagged.set(key, [...(tagged.get(key) ?? []), hit]);
  const missing = [];
  const find = (key) => {
    const hits = [];
    for (const id of ledgerIds(ledger, key)) {
      if (byId.has(id)) hits.push({ hit: byId.get(id), via: 'ledger' });
      else missing.push({ key, id });
    }
    for (const hit of tagged.get(key) ?? []) if (!hits.some((h) => h.hit === hit)) hits.push({ hit, via: 'tag' });
    return hits;
  };
  const unrecorded = (date, projectId, note) => existing
    .filter((hit) => isEntryId(hit?.id) && !recorded.has(hit.id) && !legacyKeys(hit.note).length)
    .filter((hit) => USABLE.started_at(hit.started_at) && localDate(Date.parse(hit.started_at), timezone) === date)
    .filter((hit) => String(hit.project_id) === String(projectId) && sameNote(hit.note, note));
  const guesses = (entry, notes) => [...new Set(notes.flatMap((note) => unrecorded(entry.date, entry.time_entry.project_id, note)))];
  const known = (key) => ledgerIds(ledger, key).length > 0 || tagged.has(key);
  return { find, guesses, known, missing };
}

const ownKeys = (line) => [line.key, ...(line.former === 'primary' ? [formerKey(line)] : [])];

function guessedLines(lines, entries, known, guesses) {
  const projectOf = new Map(entries.flatMap((e) => e.keys.map((key) => [key, e])));
  return lines
    .filter((line) => !ownKeys(line).some(known))
    .map((line) => ({ line, hits: guesses(projectOf.get(line.key), [line.label]) }))
    .filter(({ hits }) => hits.length);
}

const rankOf = (m) => (m.former ? 2 : m.own ? 0 : 1);
const idOrder = (hit) => (isEntryId(hit?.id) ? hit.id : Number.MAX_SAFE_INTEGER);

function certainHits(entry, find) {
  const hits = [];
  for (const key of [...entry.keys, ...(entry.former_key ? [entry.former_key] : [])]) {
    for (const h of find(key)) {
      if (!hits.some((c) => c.hit === h.hit)) hits.push({ ...h, key, former: key === entry.former_key, own: key === entry.key });
    }
  }
  return hits.sort((a, b) => rankOf(a) - rankOf(b) || idOrder(a.hit) - idOrder(b.hit));
}

const unknownBilled = (entry, { hit }, i) => ({
  action: i === 0 ? 'update' : 'delete',
  repo: entry.repo,
  reason: `the FreshBooks list returned no boolean billed field for entry ${hit.id}, matched to ${entry.key} in ${entry.repo} on ${entry.date}, so the plan cannot tell whether it is on an invoice and cannot change or delete it`,
});

const heldHours = (hits) => (hits.every((h) => Number.isFinite(h.duration)) ? hits.reduce((sum, h) => sum + h.duration, 0) / 3600 : null);

const repoOf = (key) => key.split(/[#:]/)[0];

const dayOf = (key) => ({ repo: repoOf(key), date: key.slice(-10) });

export function formerEntries(existing, ledger, range, repos) {
  const inScope = (key) => !key.includes('#') && repos.has(repoOf(key)) && key.slice(-10) >= range?.from && key.slice(-10) <= range?.to;
  const byId = new Map(existing.filter((e) => isEntryId(e?.id)).map((e) => [e.id, e]));
  const found = new Map();
  for (const [key, ids] of Object.entries(ledger.entries).filter(([k]) => inScope(k))) {
    for (const id of ids.filter((i) => byId.has(i))) found.set(byId.get(id), { key, hit: byId.get(id), via: 'ledger' });
  }
  for (const hit of byId.values()) {
    const key = legacyKeys(hit.note).find(inScope);
    if (key && !found.has(hit)) found.set(hit, { key, hit, via: 'tag' });
  }
  return [...found.values()];
}

const unmatchedRecorded = (existing, ledger, range, repos, claimed) => {
  const byId = new Map(existing.filter((e) => isEntryId(e?.id)).map((e) => [e.id, e]));
  return Object.entries(ledger.entries)
    .filter(([key]) => key.includes('#') && repos.has(repoOf(key)) && key.slice(-10) >= range?.from && key.slice(-10) <= range?.to)
    .flatMap(([key, ids]) => ids.filter((id) => byId.has(id)).map((id) => ({ key, hit: byId.get(id) })))
    .filter(({ hit }) => !claimed.has(hit) && !legacyKeys(hit.note).length);
};

const cleanNote = (note) => Boolean(note) && !INTERNAL.test(note);

const sameDayLabel = (existing, general, orphan) => existing
  .filter((hit) => isEntryId(hit?.id) && Number.isFinite(hit.duration) && String(hit.project_id) === String(orphan.project_id))
  .filter((hit) => legacyKeys(hit.note).some((k) => k.includes('#') && repoOf(k) === repoOf(general) && k.slice(-10) === general.slice(-10)))
  .map((hit) => ({ id: hit.id, duration: hit.duration, note: stripLegacy(hit.note) }))
  .filter(({ note }) => cleanNote(note))
  .sort((a, b) => b.duration - a.duration || a.id - b.id)[0] ?? null;

function orphanUpdates(existing, claimed, estimate, repos) {
  const from = estimate.range?.from;
  const to = estimate.range?.to;
  const orphans = [];
  const blocked = [];
  const invoiced = [];
  for (const hit of existing) {
    const keys = legacyKeys(hit?.note);
    if (!keys.length || claimed.has(hit)) continue;
    const ours = keys.filter((k) => repos.has(k.split(/[#:]/)[0]) && k.slice(-10) >= from && k.slice(-10) <= to);
    if (!ours.length) continue;
    const general = ours.find((k) => !k.includes('#'));
    if (hit.billed === true) {
      invoiced.push({ hit, key: general ?? ours[0] });
      continue;
    }
    if (general) {
      const source = sameDayLabel(existing, general, hit);
      if (source) orphans.push({ hit, key: general, note: source.note, sourceId: source.id });
      else blocked.push({ action: 'update', repo: repoOf(general), reason: `entry ${hit.id} still carries the internal key ${general}, but this estimate holds no work in that repo on that day to relabel it with` });
      continue;
    }
    const note = stripLegacy(hit.note);
    if (cleanNote(note)) orphans.push({ hit, key: ours[0], note, sourceId: null });
    else blocked.push({ action: 'update', repo: repoOf(ours[0]), reason: `entry ${hit.id} still carries the internal key ${ours[0]}, but its note without that key is empty or still holds an internal key, so the plan has no label to give it` });
  }
  return { orphans, blocked, invoiced };
}

export async function buildPlan({ client, settings, estimate, timezone, ledger, hours }) {
  if (!settings.business_id) throw new Error('plan: no business_id in config; run bin/login.sh');
  const lines = readLines(estimate, timezone);
  checkHours(estimate, hours);
  const all = entriesFor(lines, settings, timezone, hours);
  const window = all.length ? searchWindow(estimate, all.map((e) => e.date), timezone) : null;
  const existing = all.length ? await listTimeEntries(client, settings.business_id, ...window) : [];
  const { find, guesses, known, missing } = matcher(existing, ledger, timezone);
  const primaryOf = new Map(all.filter((e) => e.former_key).map((e) => [e.former_key, e]));
  const byKey = new Map(lines.map((l) => [l.key, l]));
  const guessed = guessedLines(lines, all, known, guesses);
  const out = new Set(guessed.map((g) => g.line));
  const certainOf = new Map();
  const certainOfEntry = (entry) => certainOf.get(entry) ?? certainOf.set(entry, certainHits(entry, find)).get(entry);
  const recordedEntry = (entry) => [...entry.keys, entry.former_key].some((k) => k && ledgerIds(ledger, k).length);
  let entries = out.size ? entriesFor(lines.filter((l) => !out.has(l)), settings, timezone, hours) : all;
  const invoicedFormer = new Map();
  for (const entry of entries.filter((e) => e.former_key)) {
    const ids = certainOfEntry(entry).filter((c) => c.former && c.hit.billed === true).map((c) => c.hit.id);
    if (ids.length) invoicedFormer.set(entry.former_key, ids);
  }
  const entryOf = new Map(entries.flatMap((e) => e.keys.map((k) => [k, e])));
  const withheld = lines
    .filter((l) => l.former === 'shared' && !out.has(l) && !known(l.key) && !entryOf.get(l.key).former_key && !invoicedFormer.has(formerKey(l)))
    .flatMap((line) => {
      const primary = primaryOf.get(formerKey(line));
      const [hit] = primary ? guesses(primary, primary.labels) : [];
      return hit ? [{ line, rate: entryOf.get(line.key).rate, existing_id: hit.id }] : [];
    });
  for (const { line } of withheld) out.add(line);
  if (withheld.length) entries = entriesFor(lines.filter((l) => !out.has(l)), settings, timezone, hours);

  const create = [];
  const matches = [];
  const skip = guessed.flatMap(({ line, hits }) => hits.map((hit) => ({ key: line.key, label: line.label, rate: 'as stored', existing_id: hit.id, via: 'note' })));
  const covered = withheld.map(({ line, rate, existing_id: id }) => ({ key: line.key, label: line.label, rate, existing_id: id, reason: 'unrecorded entry' }));
  const settled = [];
  const billedBlocked = new Map();
  for (const entry of entries) {
    const certain = certainOfEntry(entry);
    for (const [i, c] of certain.entries()) if (typeof c.hit.billed !== 'boolean' && !billedBlocked.has(c.hit)) billedBlocked.set(c.hit, unknownBilled(entry, c, i));
    const shares = entry.shared ? (invoicedFormer.get(formerKey(entry)) ?? []) : [];
    if (certain.some((c) => c.hit.billed === true) || shares.length) {
      const hits = certain.map((c) => c.hit);
      settled.push({
        key: entry.key, keys: entry.keys, labels: entry.keys.map((k) => byKey.get(k).label.trim()), repo: entry.repo, date: entry.date, rate: entry.rate, note: entry.time_entry.note,
        ids: hits.map((h) => h.id), shares: shares.filter((id) => !hits.some((h) => h.id === id)), held_hours: heldHours(hits), hours: entry.billable_hours,
      });
      for (const c of certain) matches.push({ entry, ...c, settled: true });
      continue;
    }
    if (!certain.length && !recordedEntry(entry)) create.push(entry);
    for (const [i, m] of certain.entries()) matches.push({ entry, ...m, survivor: i === 0, into: certain[0].hit });
  }

  const groupsOf = new Map();
  for (const { entry, hit } of matches) groupsOf.set(hit, new Set([...(groupsOf.get(hit) ?? []), entry]));
  const kept = [];
  const hoursOf = (hit) => (Number.isFinite(hit.duration) ? hit.duration / 3600 : null);

  const update = [];
  const remove = [];
  const bodyOf = new Map();
  const incomplete = [];
  const needsFlat = [];
  for (const m of matches) {
    const { entry, hit } = m;
    if (m.settled || unseen(hit).length) continue;
    if (!m.survivor) {
      if (groupsOf.get(hit).size > 1 || hit.billed !== false) continue;
      const d = {
        key: m.key, id: hit.id, repo: entry.repo, date: entry.date, note: stored(hit).note, hours: hoursOf(hit), into: m.into.id, via: m.via, rate: entry.rate, billed: hit.billed,
        service: { from: stored(hit).service_id, to: entry.time_entry.service_id },
      };
      remove.push(d);
      bodyOf.set(d, { entry: listedBody(hit), survivor: listedBody(m.into) });
      continue;
    }
    const target = {
      billable: true,
      service_id: entry.time_entry.service_id,
      note: legacyKeys(hit.note).length ? entry.time_entry.note : stored(hit).note,
      duration: entry.time_entry.duration,
    };
    if (target.service_id === null) {
      needsFlat.push(entry);
      continue;
    }
    const keys = FIELDS.filter((k) => stored(hit)[k] !== target[k]);
    if (!keys.length) {
      skip.push({ key: entry.key, label: entry.label, rate: entry.rate, existing_id: hit?.id ?? null });
      continue;
    }
    const missingBody = BODY.filter((k) => !Object.hasOwn(hit, k));
    const invalid = unusable(hit);
    if (missingBody.length || invalid.length) {
      incomplete.push({ entry, hit, missing: missingBody, invalid });
      continue;
    }
    const to = Object.fromEntries(keys.map((k) => [k, target[k]]));
    update.push({
      key: m.key,
      label: entry.label,
      repo: entry.repo,
      date: entry.date,
      rate: entry.rate,
      id: hit?.id ?? null,
      via: m.via,
      hours: hoursOf(hit),
      from: Object.fromEntries(keys.map((k) => [k, stored(hit)[k]])),
      to,
      time_entry: { ...Object.fromEntries(BODY.map((k) => [k, hit[k]])), ...to },
    });
  }

  const claimed = new Set(matches.map((m) => m.hit));
  const repos = new Set(lines.map((l) => l.repo.toLowerCase()));
  const sweep = orphanUpdates(existing, claimed, estimate, repos);
  const dayRate = (key) => {
    const flat = isFlatDay(dayOf(key), settings);
    return { rate: flat ? 'flat-rate' : 'hourly', service_id: serviceFor(settings.repos[repoOf(key)], flat) };
  };
  const changeOf = (hit, to) => ({
    from: Object.fromEntries(Object.keys(to).map((k) => [k, stored(hit)[k]])),
    to,
    time_entry: { ...Object.fromEntries(BODY.map((k) => [k, hit[k]])), ...to },
  });
  const formerBlocked = [];
  const billedUnknown = (key, hit) => ({ action: 'update', repo: repoOf(key), reason: `the FreshBooks list returned no boolean billed field for entry ${hit.id}, which carries or is recorded for ${key}, so the plan cannot tell whether it is on an invoice and cannot change it` });
  kept.push(...sweep.invoiced.map(({ hit, key }) => ({ key, id: hit.id, hours: hoursOf(hit), reason: 'invoiced' })));
  for (const { hit, key, note, sourceId } of sweep.orphans) {
    const fake = { entry: { key, repo: repoOf(key) }, hit };
    if (typeof hit.billed !== 'boolean') {
      formerBlocked.push(billedUnknown(key, hit));
      continue;
    }
    if (!isEntryId(hit.id) || unseen(hit).length || BODY.some((k) => !Object.hasOwn(hit, k)) || unusable(hit).length) {
      incomplete.push({ ...fake, missing: BODY.filter((k) => !Object.hasOwn(hit, k)), invalid: unusable(hit) });
      continue;
    }
    const day = key.includes('#') ? null : dayRate(key);
    if (day?.service_id === null) {
      needsFlat.push(fake.entry);
      continue;
    }
    kept.push({ key, id: hit.id, hours: hoursOf(hit), reason: 'no line' });
    update.push({
      key,
      label: note,
      repo: fake.entry.repo,
      date: key.slice(-10),
      rate: day?.rate ?? 'as stored',
      id: hit.id,
      via: sourceId === null ? 'tag' : 'same-day',
      ...(sourceId === null ? {} : { relabelled_from: sourceId }),
      hours: hoursOf(hit),
      ...changeOf(hit, { note, ...(day && stored(hit).service_id !== day.service_id ? { service_id: day.service_id } : {}) }),
    });
  }

  const formerOnly = formerEntries(existing, ledger, estimate.range, repos)
    .filter((f) => f.via === 'ledger' && !claimed.has(f.hit) && !legacyKeys(f.hit.note).length);
  for (const { key, hit } of formerOnly) {
    const fake = { entry: { key, repo: repoOf(key) }, hit };
    if (hit.billed === true) {
      kept.push({ key, id: hit.id, hours: hoursOf(hit), reason: 'invoiced' });
      continue;
    }
    const { rate, service_id: service } = dayRate(key);
    if (service === null) {
      needsFlat.push(fake.entry);
      continue;
    }
    if (stored(hit).service_id === service) {
      kept.push({ key, id: hit.id, hours: hoursOf(hit), reason: 'no line' });
      skip.push({ key, label: hit.note, rate, existing_id: hit.id });
      continue;
    }
    if (typeof hit.billed !== 'boolean') {
      formerBlocked.push(billedUnknown(key, hit));
      continue;
    }
    const missingBody = BODY.filter((k) => !Object.hasOwn(hit, k));
    if (missingBody.length || unusable(hit).length) {
      incomplete.push({ ...fake, missing: missingBody, invalid: unusable(hit) });
      continue;
    }
    if (typeof hit.note !== 'string' || INTERNAL.test(hit.note)) {
      formerBlocked.push({ action: 'update', repo: fake.entry.repo, reason: `entry ${hit.id}, recorded for ${key}, has no note or a note that holds an internal key, so the plan cannot send it back to FreshBooks as it is` });
      continue;
    }
    kept.push({ key, id: hit.id, hours: hoursOf(hit), reason: 'no line' });
    update.push({ key, label: hit.note, repo: fake.entry.repo, date: key.slice(-10), rate, id: hit.id, via: 'ledger', hours: hoursOf(hit), ...changeOf(hit, { service_id: service }) });
  }
  kept.push(...unmatchedRecorded(existing, ledger, estimate.range, repos, claimed).map(({ key, hit }) => ({ key, id: hit.id, hours: hoursOf(hit), reason: 'no line' })));

  const blocked = [
    ...noFlatService(create.filter((e) => e.time_entry.service_id === null), 'create'),
    ...noFlatService(needsFlat, 'update'),
    ...[...new Map(missing.map((m) => [`${m.key}|${m.id}`, m])).values()].map(({ key, id }) => ({ action: 'update', repo: key.split(/[#:]/)[0], reason: `the ledger records entry ${id} for ${key}, but FreshBooks lists no such entry from ${window[0]} to ${window[1]}. If it was deleted or moved, remove ${id} from ${key} in ledger.json beside the config` })),
    ...blockedExisting(matches, incomplete),
    ...sweep.blocked,
    ...formerBlocked,
    ...billedBlocked.values(),
  ];
  const totals = ['hourly', 'flat-rate'].map((rate) => {
    const list = entries.filter((e) => e.rate === rate && !settled.some((s) => s.key === e.key));
    return { rate, entries: list.length, hours: list.reduce((sum, e) => sum + e.time_entry.duration, 0) / 3600 };
  });
  return {
    business_id: settings.business_id,
    timezone,
    approval: blocked.length ? null : approvalCode(settings.business_id, create, update, remove.map((d) => ({ ...d, ...bodyOf.get(d) }))),
    blocked,
    create: create.map(({ map, former_key: fk, shared, labels, ...rest }) => rest),
    update,
    delete: remove,
    totals,
    skip: [...skip, ...covered],
    kept,
    settled,
    matched: [
      ...guessed.flatMap(({ line, hits }) => hits.map((hit) => ({ key: line.key, id: hit.id, via: 'note' }))),
      ...matches.filter((m) => !m.settled && isEntryId(m.hit?.id)).map((m) => ({ key: m.key, id: m.hit.id, via: m.via })),
      ...sweep.orphans.filter((o) => isEntryId(o.hit.id)).map((o) => ({ key: o.key, id: o.hit.id, via: 'tag' })),
      ...formerOnly.map((f) => ({ key: f.key, id: f.hit.id, via: 'ledger' })),
    ],
    rekey: matches.filter((m) => m.survivor && m.former && isEntryId(m.hit?.id)).map((m) => ({ id: m.hit.id, from: m.key, to: m.entry.keys.find((k) => byKey.get(k).former === 'primary') })),
  };
}

export const lastBilledDate = (entries, ledger = { entries: {} }) => {
  const ids = new Set(entries.map((e) => e?.id));
  return [
    ...entries.flatMap((e) => legacyKeys(e?.note)),
    ...Object.entries(ledger.entries).filter(([, list]) => list.some((id) => ids.has(id))).map(([key]) => key),
  ].map((key) => key.slice(-10)).filter(isDate).sort().at(-1) ?? null;
};

const notDoneStatus = (error) => (Number.isInteger(error.status) && error.status >= 400 && error.status < 500 && error.status !== 408 ? 'no' : 'unknown');

const safeUpdate = (u, ours) => isEntryId(u.id) && ours.has(`${u.key}|${u.id}`)
  && typeof u.key === 'string' && KEY.test(u.key)
  && u.time_entry && Object.keys(u.time_entry).length === BODY.length && BODY.every((k) => Object.hasOwn(u.time_entry, k))
  && typeof u.time_entry.note === 'string' && !INTERNAL.test(u.time_entry.note)
  && u.to && Object.keys(u.to).length > 0 && Object.entries(u.to).every(([k, v]) => FIELDS.includes(k) && u.time_entry[k] === v)
  && (!Object.hasOwn(u.to, 'duration') || (Number.isInteger(u.to.duration) && u.to.duration > 0));

const safeCreate = (e) => typeof e.key === 'string' && KEY.test(e.key)
  && typeof e.time_entry?.note === 'string' && !INTERNAL.test(e.time_entry.note);

async function createOne(client, plan, entry, report, record) {
  let made;
  try {
    made = (await createTimeEntry(client, plan.business_id, entry.time_entry))?.time_entry;
  } catch (error) {
    return { action: 'create', key: entry.key, created: notDoneStatus(error), error: error.message };
  }
  if (!isEntryId(made?.id)) return { action: 'create', key: entry.key, created: 'unknown', error: 'the response carries no time_entry id; check FreshBooks before a rerun' };
  report.created.push({ key: entry.key, id: made.id });
  try {
    record([{ key: entry.key, id: made.id }]);
  } catch (error) {
    return { action: 'create', key: entry.key, created: 'yes', error: `entry ${made.id} exists, but the ledger could not record it: ${error.message}` };
  }
  return null;
}

const shows = (made, u) => made?.id === u.id && Object.entries(u.to).every(([k, v]) => (k === 'note' ? sameNote(made.note, v) : stored(made)[k] === v));

async function updateOne(client, plan, u, report) {
  let made;
  try {
    made = (await updateTimeEntry(client, plan.business_id, u.id, u.time_entry))?.time_entry;
  } catch (error) {
    return { action: 'update', key: u.key, id: u.id, changed: notDoneStatus(error), error: error.message };
  }
  if (!shows(made, u)) return { action: 'update', key: u.key, id: u.id, changed: 'unknown', error: `the response does not show entry ${u.id} with the new values; check FreshBooks before a rerun` };
  const lost = BODY.filter((k) => !Object.hasOwn(u.to, k) && !sameValue(k, made[k], u.time_entry[k]));
  if (lost.length) {
    return { action: 'update', key: u.key, id: u.id, changed: 'unknown', error: `the response shows entry ${u.id} with a changed ${lost.join(', ')}; check FreshBooks before a rerun` };
  }
  report.updated.push({ key: u.key, id: u.id, from: u.from, to: u.to });
  return null;
}

const CERTAIN = ['ledger', 'tag'];
const sameDay = (a, b) => typeof a === 'string' && repoOf(a) === repoOf(b) && a.slice(-10) === b.slice(-10);

function unsafeDelete(plan) {
  const certain = (plan.matched ?? []).filter((m) => CERTAIN.includes(m.via));
  const pairs = new Set(certain.map((m) => `${m.key}|${m.id}`));
  const updated = new Set(plan.update.map((u) => u.id));
  const unchanged = new Set(plan.skip.filter((s) => s.via === undefined && s.reason === undefined).map((s) => s.existing_id));
  const created = new Set(plan.create.flatMap((e) => (Array.isArray(e.keys) ? e.keys : [e.key])));
  const ids = plan.delete.map((d) => d?.id);
  const intos = new Set(plan.delete.map((d) => d?.into));
  for (const d of plan.delete) {
    if (!isEntryId(d?.id) || typeof d.key !== 'string' || !KEY.test(d.key)) return [d, 'has no valid entry id or key'];
    if (!CERTAIN.includes(d.via) || !pairs.has(`${d.key}|${d.id}`)) return [d, 'was not matched by the ledger or a tag'];
    if (d.billed !== false) return [d, 'is not listed as unbilled'];
    const survives = isEntryId(d.into) && !ids.includes(d.into) && (updated.has(d.into) || unchanged.has(d.into)) && certain.some((m) => m.id === d.into);
    if (!survives) return [d, `names ${JSON.stringify(d.into)}, which is no entry of this plan that keeps its time`];
    if (!certain.filter((m) => m.id === d.into).every((m) => sameDay(m.key, d.key))) return [d, `names entry ${d.into}, which belongs to another repo or day`];
    if (created.has(d.key) || updated.has(d.id) || unchanged.has(d.id) || intos.has(d.id) || ids.indexOf(d.id) !== ids.lastIndexOf(d.id)) {
      return [d, 'is also created, updated, kept as the entry of a line or deleted twice'];
    }
  }
  return null;
}

const ledgerHint = (d) => `${d.id} from ${d.key} in ledger.json beside the config`;
const unclear = (d) => `Entry ${d.id} may or may not still exist. Look it up in FreshBooks before a rerun: if it still exists, a rerun deletes it, and if it is gone, remove ${ledgerHint(d)} first, or the next plan blocks on it`;

async function deleteOne(client, plan, d, report, forget) {
  const fail = (deleted, error) => ({ action: 'delete', key: d.key, id: d.id, into: d.into, deleted, error });
  const drop = (deleted, said) => {
    try {
      forget([d.id]);
    } catch (error) {
      return fail(deleted, `${said}, but the ledger could not drop it: ${error.message}. Remove ${ledgerHint(d)} before a rerun, or the next plan blocks on it`);
    }
    return null;
  };
  let answer;
  try {
    answer = await deleteTimeEntry(client, plan.business_id, d.id);
  } catch (error) {
    if (error.status === 404 && error.call?.startsWith('DELETE ')) {
      const said = `FreshBooks answered HTTP 404, so entry ${d.id} is gone`;
      return drop('gone', said) ?? fail('gone', `${said}, and the ledger no longer records it. A rerun plans again without it`);
    }
    if (notDoneStatus(error) === 'no') {
      return fail('no', `${error.message}. FreshBooks refused, so entry ${d.id} still exists and still bills its time beside entry ${d.into}. A rerun tries the deletion again, so find out first why FreshBooks refused it`);
    }
    return fail('unknown', `${error.message}. ${unclear(d)}`);
  }
  if (answer?.status !== 204 || !answer.empty) {
    return fail('unknown', `FreshBooks answered the deletion of entry ${d.id} with HTTP ${answer?.status} and ${answer?.empty ? 'no body' : 'a body'}, not with 204 and no body. ${unclear(d)}`);
  }
  report.deleted.push({ key: d.key, id: d.id, into: d.into });
  return drop('yes', `entry ${d.id} is deleted`);
}

export async function push({ client, plan, approval, record = () => {}, forget = () => {}, rekey = () => {} }) {
  if (plan.blocked.length) {
    throw new ApprovalError(`push: ${plan.blocked.map((b) => b.reason).join('; ')}; nothing was created, updated or deleted`);
  }
  if (!Array.isArray(plan.delete)) {
    throw new ApprovalError('push: the plan holds no list of deletions; nothing was created, updated or deleted. Run bin/plan.sh and review again');
  }
  if (typeof approval !== 'string' || approval !== plan.approval) {
    throw new ApprovalError('push: the approval code does not match the current plan; nothing was created, updated or deleted. Run bin/plan.sh and review again');
  }
  const ours = new Set((plan.matched ?? []).map((m) => `${m.key}|${m.id}`));
  const unsafe = plan.update.find((u) => !safeUpdate(u, ours));
  if (unsafe) throw new ApprovalError(`push: the update of ${JSON.stringify(unsafe.key)} does not change only the billable flag, service, note or duration of a matched entry, or its note holds an internal key; nothing was created, updated or deleted`);
  const unsafeCreate = plan.create.find((e) => !safeCreate(e));
  if (unsafeCreate) throw new ApprovalError(`push: the entry for ${JSON.stringify(unsafeCreate.key)} has a note that holds an internal key; nothing was created, updated or deleted`);
  const refused = unsafeDelete(plan);
  if (refused) {
    const [d, why] = refused;
    throw new ApprovalError(`push: the deletion of entry ${JSON.stringify(d?.id)} for ${JSON.stringify(d?.key)} ${why}; nothing was created, updated or deleted`);
  }
  const report = { business_id: plan.business_id, created: [], updated: [], deleted: [], skipped: plan.skip, failed: null, not_attempted: [], deletions_not_attempted: [] };
  const steps = [
    ...plan.create.map((entry) => ({ name: entry.key, key: entry.key, run: () => createOne(client, plan, entry, report, record) })),
    ...plan.update.map((u) => ({ name: u.key, key: u.key, run: () => updateOne(client, plan, u, report) })),
    ...plan.delete.map((d) => ({ name: `entry ${d.id} of ${d.key}`, removal: { key: d.key, id: d.id }, run: () => deleteOne(client, plan, d, report, forget) })),
  ];
  for (const [i, step] of steps.entries()) {
    report.failed = await step.run();
    if (report.failed) {
      const rest = steps.slice(i + 1);
      report.not_attempted = rest.filter((s) => !s.removal).map((s) => s.key);
      report.deletions_not_attempted = rest.filter((s) => s.removal).map((s) => s.removal);
      throw new PushError(`push: stopped at ${step.name}: ${report.failed.error}`, report);
    }
  }
  const moves = plan.rekey ?? [];
  try {
    if (moves.length) rekey(moves);
  } catch (error) {
    report.failed = { action: 'ledger', error: `every change is in FreshBooks, but the ledger could not record ${moves.map((r) => `entry ${r.id} under ${r.to} instead of ${r.from}`).join(', ')}: ${error.message}. A rerun of bin/plan.sh records it` };
    throw new PushError(`push: ${report.failed.error}`, report);
  }
  return report;
}
