const cell = (value) => String(value ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ');
const hours = (value) => value.toFixed(2);

export function reviewTable(result) {
  const out = [`# Time estimate ${result.range.from} to ${result.range.to} (${result.range.timezone})`, ''];
  for (const repo of result.repos) {
    out.push(`## ${repo.repo}`, '', '| Date | Item | AI h | Billable h | Source | Key |', '|---|---|---:|---:|---|---|');
    for (const line of repo.lines) {
      const source = line.source === 'git' ? 'git (fallback)' : 'session';
      out.push(`| ${line.date} | ${cell(line.label)} | ${hours(line.ai_hours)} | ${hours(line.billable_hours)} | ${source} | \`${line.key}\` |`);
    }
    out.push(`| | **Total** | ${hours(repo.ai_hours)} | ${hours(repo.billable_hours)} | | |`, '');
  }
  if (result.repos.length === 0) out.push('No billable activity in this range.', '');
  if (result.unattributed.ai_hours > 0) {
    out.push(`Unattributed session time: ${hours(result.unattributed.ai_hours)} AI h (no GitHub repo resolved).`, '');
  }
  for (const warning of result.warnings) out.push(`Warning: ${warning}`);
  return `${out.join('\n').trimEnd()}\n`;
}

const RATE = { 'flat-rate': 'flat-rate (saved mark)', hourly: 'hourly', 'as stored': 'as stored' };
const MATCH = { ledger: 'ledger', tag: 'older tag', note: 'note only' };
const WHERE = {
  'unrecorded entry': (s) => `may be billed in entry ${s.existing_id}, which the ledger does not record; not created`,
};
const matchOf = (u) => (u.via === 'same-day' ? `relabelled from same-day entry ${u.relabelled_from}` : MATCH[u.via] ?? 'unknown');
const change = (u, key) => (key in u.to ? `${u.from[key] ?? 'none'} → ${u.to[key]}` : 'unchanged');
const noteChange = (u) => ('note' in u.to ? `${cell(u.from.note) || 'none'} → ${cell(u.to.note)}` : cell(u.time_entry.note));
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const hoursChange = (u) => ('duration' in u.to ? `${hours(u.from.duration / 3600)} → ${hours(u.to.duration / 3600)}` : u.hours === null ? 'unknown' : hours(u.hours));
const KEPT = {
  'no line': 'no line holds its time',
  invoiced: 'on an invoice, so the plan leaves its note and service as they are',
};
const sumHours = (list) => hours(list.reduce((sum, h) => sum + h, 0));

export function planTable(plan) {
  const out = [`# FreshBooks entries for business ${plan.business_id} (${plan.timezone})`, ''];
  const total = (entries) => hours(entries.reduce((sum, e) => sum + e.billable_hours, 0));
  const byRepo = new Map();
  for (const entry of [...plan.create].sort((a, b) => Date.parse(a.first_work) - Date.parse(b.first_work) || a.key.localeCompare(b.key))) {
    const key = entry.repo.toLowerCase();
    byRepo.set(key, [...(byRepo.get(key) ?? []), entry]);
  }
  for (const entries of byRepo.values()) {
    out.push(`## ${entries[0].repo}`, '', '| Date | Note | Hours | Rate | Source | Client | Project | Service |', '|---|---|---:|---|---|---:|---:|---:|');
    for (const { date, source, rate, billable_hours: h, time_entry: t } of entries) {
      out.push(`| ${date} | ${cell(t.note)} | ${hours(h)} | ${RATE[rate]} | ${source === 'git' ? 'git (fallback)' : 'session'} | ${t.client_id} | ${t.project_id} | ${t.service_id ?? 'none'} |`);
    }
    out.push(`| | **Total** | ${total(entries)} | | | | | |`, '');
  }
  if (plan.update.length) {
    out.push('## Existing entries to update', '', '| Date | Note | Hours | Rate | Entry | Match | Client | Project | Billable | Service |', '|---|---|---:|---|---:|---|---:|---:|---|---|');
    for (const u of [...plan.update].sort((a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key))) {
      out.push(`| ${u.date} | ${noteChange(u)} | ${hoursChange(u)} | ${RATE[u.rate]} | ${u.id} | ${matchOf(u)} | ${cell(u.time_entry.client_id)} | ${cell(u.time_entry.project_id)} | ${change(u, 'billable')} | ${change(u, 'service_id')} |`);
    }
    out.push('');
  }
  if (plan.delete.length) {
    out.push('## Existing entries to delete', '', '| Date | Note | Hours | Entry | Match | Time moves into | Service |', '|---|---|---:|---:|---|---:|---|');
    for (const d of [...plan.delete].sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id)) {
      const service = d.service.from === d.service.to ? 'unchanged' : `${d.service.from ?? 'none'} → ${d.service.to}`;
      out.push(`| ${d.date} | ${cell(d.note) || 'none'} | ${d.hours === null ? 'unknown' : hours(d.hours)} | ${d.id} | ${MATCH[d.via] ?? 'unknown'} | entry ${d.into} | ${service} |`);
    }
    out.push('');
  }
  const settled = plan.settled ?? [];
  if (settled.length) {
    out.push('## Settled entries on an invoice', '', '| Date | Repo | Note | Entries | FreshBooks h | Lines h now |', '|---|---|---|---|---:|---:|');
    for (const s of [...settled].sort((a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key))) {
      const ids = [s.ids.join(', ') || 'none', ...(s.shares.length ? [`shares entry ${s.shares.join(', ')}`] : [])].join('; ');
      const others = s.keys.flatMap((k, i) => (k === s.key ? [] : [cell(s.labels[i])]));
      const note = `${cell(s.note)}${others.length ? ` (also ${others.join('; ')})` : ''}`;
      const held = [...(s.ids.length ? [s.held_hours === null ? 'unknown' : hours(s.held_hours)] : []), ...(s.shares.length ? [`part of entry ${s.shares.join(', ')}`] : [])].join(' + ');
      out.push(`| ${s.date} | ${s.repo} | ${note} | ${ids} | ${held} | ${hours(s.hours)} |`);
    }
    out.push('', `Settled: ${count(settled.length, 'entry', 'entries')} of the plan, whose time is on an invoice. The plan changes, deletes and creates nothing for them. Bill any time worked after the invoice by hand.`, '');
  }
  if (plan.create.length) {
    const hourly = plan.create.filter((e) => e.rate === 'hourly');
    const flat = plan.create.filter((e) => e.rate === 'flat-rate');
    out.push(`To create: ${count(plan.create.length, 'entry', 'entries')}, ${total(plan.create)} h, all billable: ${total(hourly)} h hourly, ${total(flat)} h flat-rate.`, '');
  }
  if (plan.update.length) {
    const changes = (key) => plan.update.filter((u) => key in u.to).length;
    out.push(`To update: ${count(plan.update.length, 'existing entry', 'existing entries')}, ${count(changes('note'), 'note change')}, ${count(changes('billable'), 'billable change')}, ${count(changes('service_id'), 'service change')} and ${count(changes('duration'), 'duration change')}. The date stays as it is.`, '');
    const resized = plan.update.filter((u) => 'duration' in u.to);
    for (const rate of ['hourly', 'flat-rate']) {
      const list = resized.filter((u) => u.rate === rate);
      if (!list.length) continue;
      const sum = (side) => hours(list.reduce((s, u) => s + u[side].duration, 0) / 3600);
      out.push(`Duration changes, ${rate}: ${sum('from')} h → ${sum('to')} h over ${count(list.length, 'entry', 'entries')}.`);
    }
    if (resized.length) out.push('');
  }
  if (plan.delete.length) {
    const unknown = plan.delete.filter((d) => d.hours === null).length;
    const known = sumHours(plan.delete.filter((d) => d.hours !== null).map((d) => d.hours));
    out.push(`To delete: ${count(plan.delete.length, 'existing entry', 'existing entries')}, ${known} h${unknown ? ` and ${count(unknown, 'entry', 'entries')} of unknown hours` : ''}. Each one bills work that another entry of its day now bills in full, so its time moves into that entry.`, '');
  }
  if (plan.totals?.length) {
    const guessed = new Set(plan.skip.filter((s) => s.via === 'note').map((s) => s.key)).size;
    const withheld = new Set(plan.skip.filter((s) => s.reason === 'unrecorded entry').map((s) => s.key)).size;
    const left = [
      ...(settled.length ? [count(settled.length, 'settled entry', 'settled entries')] : []),
      ...(guessed ? [`${count(guessed, 'line')} matched by note only`] : []),
      ...(withheld ? [`${count(withheld, 'line')} that an unrecorded entry may bill`] : []),
    ];
    const leftOut = left.length > 1 ? `${left.slice(0, -1).join(', ')} and ${left.at(-1)}` : left[0];
    out.push(`The lines bill ${plan.totals.map((t) => `${hours(t.hours)} h ${t.rate} over ${count(t.entries, 'entry', 'entries')}`).join(' and ')}: one entry per issue or PR, repo, day and rate.${left.length ? ` These totals leave out ${leftOut}.` : ''}`, '');
  }
  if (plan.kept?.length) {
    out.push(`Duration kept as FreshBooks holds it: ${count(plan.kept.length, 'entry', 'entries')}.`);
    for (const k of plan.kept) out.push(`- entry ${k.id} \`${k.key}\` (${k.hours === null ? 'unknown' : hours(k.hours)} h, ${KEPT[k.reason]})`);
    out.push('');
  }
  if (!plan.create.length && !plan.update.length && !plan.delete.length) out.push('Nothing to create or update.', '');
  if (plan.skip.length) {
    out.push(`Already in FreshBooks and unchanged, skipped: ${count(plan.skip.length, 'entry', 'entries')}.`, '');
    for (const s of plan.skip) {
      const where = WHERE[s.reason]?.(s) ?? `entry ${s.existing_id}${s.via === 'note' ? ', matched by note only' : ''}`;
      out.push(`- ${cell(s.label)} \`${s.key}\` (${where}, ${RATE[s.rate]})`);
    }
    out.push('');
  }
  for (const b of plan.blocked) out.push(`Cannot ${b.action}: ${b.reason}.`);
  if (plan.blocked.length) out.push('', 'No approval code until every "Cannot" line above is fixed.');
  else if (plan.create.length || plan.update.length || plan.delete.length) out.push(`Approval code: ${plan.approval}`);
  return `${out.join('\n').trimEnd()}\n`;
}
