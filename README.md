# workbench-freshbooks-timetracking

A Claude Code plugin that turns AI development work in GitHub repos into
reproducible time lines for FreshBooks. It reads Claude Code transcripts and
GitHub, prints line items for review, and creates FreshBooks time entries only
for a set of lines that was approved.

## Requirements

- `node` 20 or later, `git`, and `gh` signed in to GitHub
- macOS, for the keychain, and `openssl` for the login listener
- `shellcheck`, `jq` and `ruby` for `scripts/lint.sh`

## Skills

- `/workbench-freshbooks-timetracking:setup` creates the config, offers the
  hour settings, walks through registering the FreshBooks app, saves the client
  secret to the keychain through a hidden macOS dialog, and logs in. A rerun
  keeps the config and the repo mappings, and redoes only the steps you pick.
- `/workbench-freshbooks-timetracking:estimate` asks for a date range and the
  repos, maps each unmapped repo to an hourly and an optional flat-rate
  service, shows the review table, lets you mark PRs, issues and branch days
  as flat-rate, and runs `push.sh` only after you approve that table. The
  table names each surplus entry the push deletes, and the entry its time
  moves into. It also lists the entries it leaves alone because their time is
  on an invoice, and the lines it leaves out because an entry may already
  bill them.

Both skills run the scripts below from the installed plugin. The scripts do
every calculation and every FreshBooks call.

## Configuration

The setup skill, or `bin/init-config.sh`, copies `assets/config.example.json`
to `~/.config/workbench-freshbooks-timetracking/config.json` when no config
exists there. Set `WBFT_CONFIG` to use another path. The file holds no secrets.
`plan.sh` and `push.sh` keep `ledger.json` in the same folder. It maps the
internal key of each line to the ids of its FreshBooks entries, and holds no
secrets either.

| Key | Default | Meaning |
|---|---|---|
| `human_minutes_per_ai_hour` | 20 | Billable minutes per hour of active agent time |
| `idle_gap_minutes` | 15 | A gap between two messages above this is idle and not counted |
| `rounding_step_hours` | one minute, stored as `0.016666666666666666` | Each line, and each entry that combines several lines, rounds up to a multiple of this. It must be a whole number of minutes, at least one, because FreshBooks drops the seconds of a duration: `0.016666666666666666` is one minute, `0.1` is 6 minutes, `0.25` is 15 minutes |
| `timezone` | system zone | IANA zone that decides the work day |
| `authors` | required | GitHub logins whose PRs are billable; Apps as `slug[bot]` |
| `freshbooks.client_id` | none | Client id of the FreshBooks app |
| `freshbooks.redirect_uri` | `https://localhost:8443` | Redirect URI registered on the app; HTTPS, no query string |
| `freshbooks.business_id`, `freshbooks.account_id` | set by login | Business the entries go to; set `business_id` with `configure.sh` first if the login has several |
| `freshbooks.repos` | `{}` | Lower-case `owner/name` to `{client_id, project_id, service_id}`, plus an optional `flat_rate_service_id`, saved by `map.sh`; `service_id` is the hourly service |
| `freshbooks.flat_rate_prs` | `{}` | Lower-case `owner/name` to the PR numbers marked flat-rate, saved by `flat-rate.sh` |
| `freshbooks.flat_rate_issues` | `{}` | Lower-case `owner/name` to the issue numbers marked flat-rate, saved by `flat-rate.sh` |
| `freshbooks.flat_rate_days` | `{}` | Lower-case `owner/name` to the `YYYY-MM-DD` days whose branch line is flat-rate, saved by `flat-rate.sh`. A day mark also sets the rate of each former general entry of that repo and day |

The client secret and the tokens live only in the macOS keychain, under the
service `workbench-freshbooks-timetracking`. No script prints them, and none
passes them as a command argument.

## Commands

```bash
bin/repos.sh --from 2026-10-01 --to 2026-10-31
bin/estimate.sh --from 2026-10-01 --to 2026-10-31 --repo owner/name [--repo ...] [--format table]
```

`repos.sh` prints JSON: the repos with in-range activity, most active first,
as `label` and `description` options, plus an `orgs` grouping. `estimate.sh`
prints the line items as JSON, or the review table with `--format table`.
Both accept `--config` and `--projects-dir`.

## FreshBooks

```bash
bin/init-config.sh
bin/configure.sh [--human-minutes-per-ai-hour n] [--idle-gap-minutes n] [--rounding-step-hours n]
                 [--timezone zone|system] [--client-id id] [--redirect-uri url] [--business-id id]
bin/status.sh
bin/store-secret.sh [--dialog]         # hidden macOS dialog, hidden terminal prompt, or stdin
bin/login.sh [--no-open]
bin/range.sh
bin/choices.sh
bin/map.sh --repo owner/name --client <id> --project <id> --service <id> [--flat-rate-service <id>]
bin/unmapped.sh --repo owner/name [--repo ...]
bin/estimate.sh --from ... --to ... --repo owner/name > lines.json
bin/flat-rate.sh --lines lines.json [--mark owner/name#number|owner/name:YYYY-MM-DD ...] [--clear ...]
bin/plan.sh --lines lines.json [--format table]
bin/push.sh --lines lines.json --approve <code>
```

- `configure.sh` validates each value before it saves it. A redirect URI must
  use https on `localhost` or `127.0.0.1`. `--timezone system` follows the
  machine zone.
- `status.sh` prints the settings, the FreshBooks ids, the mapped repos, and
  whether a client secret and a login are in the keychain, as true or false.
  `timezone_follows_system` is true when the config names no zone, and false
  when it pins one, even a zone equal to the system zone.
- `scripts/check-skills.sh` checks each skill: closed frontmatter, a name
  equal to its folder, a description, and scripts reached through
  `${CLAUDE_PLUGIN_ROOT}/bin/`. `scripts/lint.sh` runs it.
- `store-secret.sh --dialog` takes the secret from a macOS dialog with a hidden
  field and pipes it to the keychain. A cancelled dialog saves nothing.
- `range.sh` reads the FreshBooks entries of the last 366 days and prints
  date-range choices: since the latest day of an entry the ledger records (or
  that an older note tags), this month so far, and last month.
- The app needs the scopes `user:profile:read`, `user:projects:read`,
  `user:clients:read`, `user:billable_items:read`, `user:time_entries:read` and
  `user:time_entries:write`.
- `login.sh` listens on the redirect URI with a throwaway self-signed
  certificate, opens the approval page, and catches the code. The browser warns
  once about the certificate. A callback whose `state` does not match is
  rejected. The listener gives up after 5 minutes. The redirect host must be
  `localhost` or `127.0.0.1`. If another process already answers on the
  redirect port, the login fails at once and names the port. The URI set on
  the FreshBooks app must match the saved one exactly, path included.
- A refresh token works once. Each refresh saves the new refresh token to the
  keychain before anything else, and a 401 triggers one refresh and one retry.
  A 429 backs off, honoring `Retry-After`.
- `choices.sh` prints the active clients, the projects and the active services
  as `id`, `label` and `description` options. `map.sh` checks the ids against
  FreshBooks before it saves them, and refuses a flat-rate service equal to
  the hourly one.
- `flat-rate.sh` lists the PRs, issues and branch days of a lines file, and
  whether a saved mark makes each one flat-rate. It also lists, by day, each
  former general entry that FreshBooks holds in the repos and range of the
  file, found by its ledger record or its older tag, with its current note,
  entry ids and hours. `--mark` saves a mark for a listed item, and `--clear`
  removes a saved mark. An item is `owner/name#number` for a PR or an issue,
  and `owner/name:YYYY-MM-DD` for one repo on one day: its branch line or its
  former general entries. A PR mark covers every line of its PR, and an issue
  mark every issue line of its issue. A mark holds in every later run, until
  it is cleared.

### Entries

- `plan.sh` refuses a lines file estimated in another timezone, or with
  another `human_minutes_per_ai_hour` or `rounding_step_hours` than the config
  holds. Estimate again after a change.
- The plan makes one entry per issue or PR, repo, day and rate. It combines
  the lines of one repo and day that share a rate and bill the same work:
  - an issue line and each PR line that closes that issue;
  - the line of a PR that closes no issue, alone;
  - a branch line, alone.
- A line is flat-rate when a mark covers its own PR, issue or day. Lines with
  different rates stay in separate entries.
- An entry of one line bills that line's `billable_hours`. An entry of several
  lines bills their summed active time times the ratio, rounded up once to
  `rounding_step_hours`.
- The entry takes the key and the label of the line with the most active
  time. On a tie a PR line wins, then the lowest key. Its `started_at` is the
  earliest first work of its lines. It counts as session time when any of its
  lines holds session time.
- Each entry has `is_logged` true, the duration in seconds, the mapped client
  and project, and the label as the note. A note never holds an internal key.
  Every entry is billable. An hourly entry goes under the repo's `service_id`,
  and a flat-rate entry under its `flat_rate_service_id`, so a $0 flat-rate
  service shows the entry on the invoice at $0.

### Matching existing entries

For each entry, `plan.sh` looks for FreshBooks entries in this order:

1. The ids the ledger records for the key of any of its lines.
2. An entry whose note still carries one of those keys as an older
   `[wbi:<key>]` tag, in any case.
3. When one of its lines took over the largest share of a former general line
   (`former: primary`), the entry of that general line, by its ledger record
   or its tag.
4. For each line whose own key neither the ledger nor a tag records: an
   entry on the same local day, in the same project, whose note equals the
   label of that line. The own key of a line with `former: primary` also
   counts the key of its former general line. The compare ignores emoji and
   runs of spaces, because FreshBooks strips some emoji. It never takes an
   entry that the ledger records or that carries a tag.

- An entry with no match is created.
- A line that only shares former general time (`former: shared`) is left out
  of its entry when neither the ledger nor a tag records its own key and an
  unrecorded entry on the same day and project carries the note of the
  primary entry, because that entry may bill it. The table names it under its
  own key, and the totals leave it out. The other lines of its entry combine
  and round as usual. A line that shares an invoiced former general entry is
  settled instead.
- Step 4 and the shared-line check judge each line by its own keys only,
  never by the keys of the other lines of its entry. The push records an
  entry it creates under the key of its entry, so a line left out once stays
  out on every later plan of the same lines.
- When an unrecorded entry with the note of the primary entry appears only
  after a push, a shared line that the ledger does not record under its own
  key is left out from then on. The update row of its entry shows the lower
  hours, and the list of skipped entries names the line.
- A line that step 4 matches is left out of its entry, because the entry it
  matched may already bill it, by hand or as a create whose answer was lost.
  The table skips it as "matched by note only", under its own label. The other
  lines of the entry combine and round as usual. The plan never changes,
  deletes or records an entry matched by note alone.

### The surviving entry and the deletions

- Of the entries found in steps 1 to 3, one survives and bills the whole
  entry. It is the first of: the entry of the line that gives the key, the
  entry of another of its lines, a former general entry, the lowest id.
- Every other one is a surplus entry. The plan deletes it, and its time moves
  into the survivor.
- The plan never deletes an entry matched by note alone, an entry that neither
  the ledger nor a tag records, or an entry that no line matches.
- An entry that more than one entry of the plan matches blocks the plan with
  a "Cannot" line.
- The approval code covers each deletion: the entry id, its key, its
  survivor, the date of its line, its note, hours and service, and both the
  entry and its survivor as FreshBooks lists them, with their start, client,
  project, billable flag and `billed` field. A change to any of them between
  the table and the push voids the code, also when the plan leaves the
  survivor unchanged.
- Before any FreshBooks call, `push.sh` refuses the whole plan when a
  deletion:
  - has no valid entry id or key;
  - was not matched by the ledger or a tag;
  - is not listed as unbilled;
  - names a survivor that the plan does not keep, as an update or as an
    unchanged entry, or that the plan matched only by note;
  - names a survivor that the plan matched for another repo or another day;
  - is also created, updated, kept as the entry of a line, or deleted twice.

### Entries on an invoice

- An entry of the plan is settled when FreshBooks lists any entry that steps
  1 to 3 found for it as billed, that is, on an invoice. The plan changes and
  deletes none of its entries, and creates nothing for it.
- Every line that shares the time of an invoiced former general entry on its
  day is settled too, with or without an entry of its own.
- Being on an invoice never blocks the plan. The other work of the repo gets
  its plan and its approval code.
- A settled entry still blocks the plan when one of its FreshBooks entries
  has no boolean `billed` field or no valid id, or matches more than one
  entry of the plan, or when the ledger records an entry for it that
  FreshBooks does not list.
- The table lists each settled entry under "Settled entries on an invoice",
  with its date, repo, note and entry ids, the hours FreshBooks holds and the
  hours the lines give now. Time worked after the invoice is billed by hand.
- An entry that steps 1 to 3 found, surviving or surplus, that FreshBooks
  lists with no boolean `billed` field blocks the plan. The "Cannot" line
  names the entry, the repo and the date.
- An entry that no line matches and that FreshBooks lists as billed keeps its
  note, its tag and its service. The plan neither relabels it nor moves it to
  the service of its day, and the "Duration kept" list names it as on an
  invoice. When the plan would change such an entry and FreshBooks lists it
  with no boolean `billed` field, the plan blocks.

### Updates and kept durations

- For each survivor, the plan compares the billable flag, the service, the
  note and the duration with what it would create.
- A note changes only when it carries an older tag. It becomes the label of
  the entry, which drops the tag and relabels a former general entry with the
  PR or issue its time belongs to. A note without a tag stays as it is, so an
  edit made in FreshBooks survives.
- The duration of a survivor becomes the hours of its entry. An entry matched
  by its note alone keeps its duration, because it may be an entry made by
  hand.
- An entry that no line matches keeps its duration, because no line holds the
  time it bills. The table lists it under "Duration kept". These are:
  - A former general entry that the ledger records in the range and repos of
    the lines. It takes the service of its day: flat-rate when a day mark
    covers it, hourly otherwise. Its billable flag and note stay.
  - A tagged entry in the range and repos of the lines. It loses its tag. A
    general tag also gives it the service of its day, and the note of the
    longest tagged PR or issue entry of the same repo, project and day,
    without its tag. On equal durations the lowest id gives the note.
  - A PR or issue entry that the ledger records in the range and repos of
    the lines.
  - An entry of the two kinds above that FreshBooks lists as billed. It
    keeps its note and service, as "Entries on an invoice" describes.
- An update never touches the date, and never an entry that is neither in the
  ledger nor tagged.

### When the plan has no approval code

The plan says why, with one "Cannot create", "Cannot update" or "Cannot
delete" line per problem:

- A repo has flat-rate lines, new or already in FreshBooks, but no flat-rate
  service.
- The FreshBooks list leaves out `billable`, `service_id`, `duration` or
  `started_at` for a matched entry, so the plan cannot compare it.
- The FreshBooks list leaves out `is_logged`, `client_id` or `project_id` for
  an entry to update, so the plan cannot send the full entry.
- The listed `is_logged` of an entry to update is not true or false, or its
  `started_at` or `duration` is not a valid value.
- An update has no valid entry id.
- One entry matches more than one entry of the plan.
- The ledger records an entry that FreshBooks does not list for that window.
  The line names the id to remove from `ledger.json`.
- An entry still carries the tag of a general line that no line of the
  estimate can relabel, and no tagged PR or issue entry of that repo, project
  and day can give it a note.
- A tagged entry that no line matches has a note that is empty, or still
  holds an internal key, once its tag is dropped.
- A former general entry that the ledger records has to move to the service
  of its day, but has no note, or a note that holds an internal key.
- FreshBooks lists an entry that steps 1 to 3 found with no boolean `billed`
  field.

### The plan table

- The new entries, grouped by repo in order of first work, with the rate of
  each entry and git-sourced entries marked.
- "Existing entries to update": the client and project of each entry, how the
  plan matched it (ledger, older tag, or relabelled from a same-day entry),
  and the old and new hours when the duration changes.
- "Existing entries to delete": the date, note and hours of each surplus
  entry, its id and match, the entry its time moves into, and its service
  change.
- "Settled entries on an invoice": the date, repo, note and entry ids of each
  settled entry, the entry of a former general day it shares, the hours
  FreshBooks holds and the hours the lines give now. After the note, "also"
  names the label of every other line of the entry. When the entry shares a
  former general entry, the FreshBooks hours say "part of entry" and its id,
  because that entry holds the time. A "Settled" line counts them.
- Summary lines: "To create" with hourly and flat-rate hours, "To update"
  with the number of each kind of change, "Duration changes" per rate, and
  "To delete" with the number of entries and their hours.
- "The lines bill" gives the hours and the number of entries per rate, for
  every entry of the plan, new or already in FreshBooks. It leaves out the
  settled entries, the lines matched by note only and the lines that an
  unrecorded entry may bill, and then says how many of each it leaves out.
- The "Duration kept" list and the list of unchanged entries.
- One approval code that covers each new entry, each update and each
  deletion. A plan whose only change is a deletion has one too. A changed
  mark or a changed FreshBooks entry needs a new review.

### The push

- `push.sh` builds the plan again, and changes nothing unless the code matches
  and the plan has no "Cannot" line.
- It creates the new entries first, then updates the existing ones, then
  deletes the surplus ones.
- An update is a PUT of the full entry as the list returned it (`is_logged`,
  `started_at`, `duration`, `note`, `client_id`, `project_id`, `service_id`
  and `billable`), with only the billable flag, the service, the note or the
  duration changed. FreshBooks refuses a PUT that leaves out `started_at` or
  `is_logged`, and a field left out could be reset. A new duration must be a
  positive whole number of seconds. The push refuses an update of an entry
  the plan did not match, and any note that holds an internal key. It stops
  when the PUT response does not show the new values, or shows any other field
  of the body with a value other than the one it sent.
- A deletion is a DELETE of the entry:
  - 204 with no body: the entry is deleted, and the ledger drops its id.
  - 404: the entry is gone. The ledger drops its id, and the push stops.
  - Another 4xx but 408: FreshBooks refused, so the entry still exists. A
    rerun tries again.
  - Anything else: the result is unknown. The report says how to check, and
    which id to remove from `ledger.json` when the entry is gone.
- The push stops at the first error. When a create or an update fails, no
  deletion runs.
- The report lists `created`, `updated`, `deleted` (each with its `key`, `id`
  and the `into` entry that took its time), `skipped`, `failed`,
  `not_attempted` and `deletions_not_attempted`. A failed create says whether
  the entry exists, a failed update whether it may have changed, and a failed
  deletion whether it still exists.

### The ledger

- `ledger.json` beside the config maps the key of each line to the ids of its
  FreshBooks entries.
- A plan or a push with no "Cannot" line records the matches by ledger or
  tag. A match by note alone is a guess, and never reaches the ledger. The
  FreshBooks entries of a settled entry stay out of it too.
- The push records each new entry as soon as FreshBooks returns its id. When
  the ledger cannot record it, the push stops and reports the entry as
  created.
- A deleted entry, or one that the DELETE finds gone, leaves every key that
  records it. When the ledger cannot drop it, the report names the id to
  remove.
- A former general entry that survives moves from its `owner/repo:<date>` key
  to the key of its primary line, so that line stays recorded and step 4
  never matches it by note. That happens after a full push, or at a plan with
  nothing to change. When the move fails after a push, the report says so,
  and the next `plan.sh` makes it.

## How hours are counted

- Each transcript in `~/.claude/projects` is one agent. A sub-agent transcript
  in `<session>/subagents/` counts on its own, so parallel agents add up.
- Active time is the sum of the gaps between consecutive messages of one agent.
  A gap above the idle limit counts as zero.
- Time splits at local midnight, and only days inside the range count.
- Billable hours are active hours times the ratio, and each line rounds up to
  a multiple of the rounding step. The step is a whole number of minutes,
  because FreshBooks keeps a duration in whole minutes and drops its seconds.
  A push that sent seconds would find another duration stored than it sent,
  and stop. `plan.sh` rounds an entry that combines several lines once, from
  their summed active time, never by adding their rounded hours.
- The estimate, the plan and the push refuse a config whose step is 0 or not
  a whole number of minutes, before any call to FreshBooks. The error names
  the command that repairs it, such as
  `bin/configure.sh --rounding-step-hours 0.016666666666666666` for one
  minute. `status.sh` still runs, and shows the error as
  `settings.rounding_step_error`.

## How time finds its line

1. The repo comes from the git remote of the message's `cwd`. Only when that
   folder no longer exists, a path segment that names exactly one known repo decides it. A
   session scratchpad resolves to the cwd of the session that owns it. Last, a
   branch that heads a PR in only one repo decides it. Time that resolves to no
   repo is reported as unattributed.
2. A `gitBranch` that is the head of a billable PR puts the time on that PR.
3. Otherwise the first PR or issue the agent's prompts name (or its parent
   session's prompts) is used, if GitHub shows it updated in the range. An
   issue that a PR in the same repo closes goes to that PR.
4. Time that is still unmatched goes to the PR that holds a commit by one of
   the `authors`, made during that run of work or within one idle gap after
   it. A commit whose GitHub login is unknown counts as an author's commit
   when one of the `authors` opened its PR. `estimate.sh` searches GitHub for
   the PRs of that repo updated in the range, with their commit authors, and
   warns when it read only the first 100 commits of a PR. When several PRs
   hold such commits, the time splits by their number of commits.
5. Failing that, it goes to the PR with the most time in that repo on that
   day, then to the PR of the nearest day in the range.
6. Only a repo with no PR in the range keeps its own line per day, labelled
   with its branches, such as "Work on branch main".
7. A billable PR with no session time from steps 2 and 3 gets git-sourced
   time from its commit times: the same gap rule, plus one idle gap of
   lead-in before each burst. Only a commit by one of the `authors`, in any
   letter case, or one with no known login, earns git time. A commit by
   anyone else, such as the client, earns none, and it neither starts nor
   extends the lead-in of an author's commit. A commit made during a run of
   session work in that repo, or within one idle gap after it, gets no git
   time, whichever line that run went to, because the run already bills the
   work. This holds for a run that ended just before the range starts, so
   `estimate.sh` also reads the transcripts written in the idle gap before the
   range. A later commit within one idle gap of such a commit gets only the
   time between the two. So git time never overlaps session time in that repo,
   and never reaches back before the range. Session work in another repo does
   not count. On a day where a PR has both session and git time, the two add
   up on one line, marked as session time, whichever of the two reached the
   line first. Only a line that holds git time alone is marked as git time.

Each line carries an internal key: `owner/repo#<PR or issue>:<date>`, or
`owner/repo:<date>` for a branch line. The repo in a key is always lower case,
so the key does not depend on how a remote spells it. The key stays out of
FreshBooks: the ledger maps it to entry ids. A line that took over time from
steps 4 and 5 carries `former`: `primary` for the line with the largest share
of that repo's day, whose entry can take over the entry of the former general
line, and `shared` for the others.

## Development

```bash
scripts/test.sh
scripts/lint.sh
```
