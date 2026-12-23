---
name: estimate
description: Turn a date range of AI development work into FreshBooks time entries. Asks for the range and the repos, maps unmapped repos to a FreshBooks client, project, hourly service and optional flat-rate service, shows the review table with one entry per issue or PR per day, lets Mike mark PRs, issues and branch days as flat-rate, and creates new entries, corrects existing ones, including relabelling older tagged notes, and deletes surplus entries whose time moves into another entry, only after Mike approves that exact table.
---

# Estimate and push FreshBooks time entries

This skill takes Mike from a date range to approved FreshBooks time entries.
The scripts compute every number and make every FreshBooks call. This skill
only asks, shows and confirms.

## Rules for every step

- Run each script as `bash "${CLAUDE_PLUGIN_ROOT}/bin/<script>.sh"`. Never run a
  script from a checkout of the repository.
- Every date, hour, total and table comes from a script. Never compute, round,
  add up, sort or regroup hours yourself. Show a table exactly as the script
  printed it.
- Put every decision to Mike through AskUserQuestion. Never ask in prose.
- Give every question 2 to 4 options. Steps 3 and 4 say how to ask a list of
  one item, and how to split a longer list. Step 7 uses the same rules for
  flat-rate marks.
- No step needs the client secret or a token. Never ask for one, show one or
  pass one.
- Pass a value Mike typed to a script in single quotes. A date must look like
  `YYYY-MM-DD`, a repo like `owner/name`, and an id must be digits only. If a
  typed value does not fit, say so in the text of the question that asks
  again.
- When a script fails, put its error message, in one sentence, in the text of
  the question that asks how to go on. Never retry without his pick.
- Write to Mike in short, full sentences. Lead with the answer.

## Show first, ask later

Mike never sees text that you write before an AskUserQuestion call in the
same turn. Claude Code does not deliver it, and a dialog preview does not
bring it back. Mike sees only the final message of a turn that ends with no
question, and the question, labels and descriptions of a dialog. So never ask
a question that depends on text written earlier in the same turn:

- Put short content inside the question. An error, a warning, a count, the
  unattributed hours, a dropped typed name, a refusal reason or a one-line
  confirmation goes in the question text, in one sentence each.
- Show long content in its own turn. The review table is the final message of
  its turn, and ends with one plain line that tells Mike how to go on, such as
  `Send any message, such as "next", to get the approval question.` That line
  asks for no decision. Call no tool after that message, and ask no question
  in that turn.
- Write a turn's final message only after every script of the turn has run.
- Ask the question in the next turn. Read Mike's message first. If it asks a
  question, answer it as the final message of that turn, end with the same
  line again, and open no dialog on top of the answer. If it asks for
  something else, such as a change of a flat-rate mark or of the selection, do
  that first, through the step that handles it. Otherwise ask the question.
- When a message to Mike has no question after it, as in step 9, it is the
  final message of the turn.

## The approval rule

`push.sh` creates FreshBooks entries, updates existing ones and deletes
surplus ones. Run it only under all of these conditions:

1. The review table from `plan.sh` was the final message of an earlier turn in
   this run, with only the line that tells Mike how to go on after it.
2. Nothing changed since that table: not the range, the repos, a mapping, a
   flat-rate mark or the lines file.
3. In a later turn, Mike picked "Apply these changes" in the AskUserQuestion
   of step 6, which names the approval code of that table.
4. You pass the approval code printed in that same table, and the same lines
   file that `plan.sh` read.

Never pick for Mike, never take approval from prose or from an earlier run,
and never reuse a code. Mike's message between the table and the question is
never approval, even when it says "yes" or "apply". If anything changes after
the table or after his pick, that table and that pick no longer count. Run
`plan.sh` again, show the new table as step 5 says, and ask again in a later
turn.

## Step 1: Check the setup

Run `bash "${CLAUDE_PLUGIN_ROOT}/bin/status.sh"`. If `config_exists` or
`logged_in` is false, or `freshbooks.business_id` is not set, tell Mike to run
`/workbench-freshbooks-timetracking:setup` first, and stop. If
`settings.rounding_step_error` is set, show that error, tell Mike to run
`/workbench-freshbooks-timetracking:setup` to pick a rounding step of whole
minutes, because FreshBooks drops the seconds of a duration, and stop.

## Step 2: Choose the date range

Run `bash "${CLAUDE_PLUGIN_ROOT}/bin/range.sh"`. It prints `today`,
`last_billed` and a list of `choices`. Each choice has a `label`, a
`description`, a `from` and a `to`. "Since last billed" starts on the latest
day that already has an entry from this plugin in FreshBooks. It is missing
when no such entry exists.

Ask: "Which dates do you want to bill?" Use the choices as options, in the
printed order, with their label and description. Tell Mike in the question that
Other takes any past range, typed as `YYYY-MM-DD to YYYY-MM-DD`.

If `range.sh` fails, put its error in the question text, and ask Mike to type
the range through Other, with the options "Try again" and "Stop".

## Step 3: Choose the repos

Run:

```bash
bash "${CLAUDE_PLUGIN_ROOT}/bin/repos.sh" --from '<from>' --to '<to>'
```

It prints JSON with these fields:

- `repos`: only the repos with activity in the range, most active first. Each
  has `repo`, `org`, `label` and `description`.
- `orgs`: each org with its `ai_hours` and its list of `repos`.
- `unattributed` and `warnings`.

If `repos` is empty, tell Mike that the range has no billable activity, and
stop. Mention each warning, and the unattributed AI hours when they are above
zero, in one sentence each, in the text of the first question of this step,
or in the final message when the step stops.

Offer only repos from this list. AskUserQuestion takes 2 to 4 options per
question and at most 4 questions per call. Every list on every path below, of
orgs or of repos, goes through one of these two forms:

- **A list of one item:** never put it in a batch. Ask "Include `<item>`?"
  with the options "Yes" and "No".
- **A list of 2 or more items:** ask it in batches.
  - Keep the printed order.
  - Put 2 to 4 items in one question and at most 4 questions in one call.
  - When the last batch would hold one item, move the last item of the batch
    before it into the last batch. Then the last two batches hold 3 and 2.
  - Set `multiSelect` to true.
  - Head each question with its place in the list, such as "Repos 1 to 4 of
    87".
  - Tell Mike in each question that he may pick any number, and that Other
    with "none" skips the batch. Other may also name a repo as `owner/name`.
    Keep a typed name only when it is in `repos`. Name the typed names you
    dropped in the text of the next question, or at the top of the review
    table message when no question comes first.

Choose the flow by the number of repos:

- **One repo:** ask "Bill `<repo>` for this range?" with the options "Yes" and
  "Stop".
- **2 to 16 repos:** ask the list of repos in one call.
- **More than 16 repos:** ask "How do you want to pick from `<n>` repos?" with
  these options:
  - "By org": offer it only when `orgs` holds 2 or more orgs. The description
    names the number of orgs.
  - "All `<n>` repos".
  - "Repo by repo": the description names the number of batches.

  For "By org", ask the list of orgs, with the org as label and its number of
  repos and AI hours as description. Then look at the repos of the picked
  orgs:
  - If they hold one repo, ask the one-item question for it.
  - If they hold 2 or more, ask "Bill every repo of the picked orgs?" with the
    options "All `<m>` repos of these orgs" and "Choose among them". For
    "Choose among them", ask that list of repos.

  For "Repo by repo", ask the whole list of repos, 16 per call, until it ends.

If the selection is empty, tell Mike, and stop. Otherwise confirm the
selection in one sentence: the number of repos, and their names when there
are 10 or fewer. Put that sentence in the text of the next question, or at
the top of the review table message when no question comes first.

## Step 4: Map each unmapped repo

Run `unmapped.sh` with every picked repo:

```bash
bash "${CLAUDE_PLUGIN_ROOT}/bin/unmapped.sh" --repo '<owner/name>' --repo '<owner/name>'
```

It prints `mapped` and `unmapped`. Each mapped repo carries its `client_id`,
`project_id`, `service_id` (the hourly service) and, when it has one, its
`flat_rate_service_id`. If `unmapped` is empty, go to step 5.

Otherwise run `bash "${CLAUDE_PLUGIN_ROOT}/bin/choices.sh"` once. It prints
`clients`, `projects` and `services`, each with `id`, `label` and
`description`. Each project also carries its `client_id` and its
`service_ids`.

Map the unmapped repos one at a time. For each repo:

1. If you mapped a repo earlier in this run, first ask "Map `<repo>` the same
   way as `<earlier repo>`?" The options are the earlier client, project,
   hourly service and flat-rate service by label, and "Choose another client,
   project and services".
2. Ask for the client. Then ask for the project, offering only the projects
   whose `client_id` is that client or empty. Then ask "Which service is for
   hourly work on `<repo>`?", offering the project's `service_ids` when it has
   any, and every service when it has none. If the client has no project, say
   so in the text of the question that asks him to pick another client or to
   stop.
3. Ask "Does `<repo>` have a flat-rate service?" with the options "Yes" and
   "No". The description of "Yes" says that lines Mike marks as flat-rate are
   logged there as billable entries at that service's rate, so a $0 service
   shows them on the invoice at $0. The description of "No" says that
   every line is billed hourly until a flat-rate service is mapped. On "Yes",
   ask "Which service is for flat-rate work on `<repo>`?", offering the same
   services as for the hourly service, without the hourly one. If none is
   left, go on with "No", and say so in the text of the next question, or at
   the top of the review table message when no question comes first.
4. Each pick of a client, project or service is a single pick, with
   `multiSelect` false:
   - When the list holds one item, ask "Use `<item>`?" with the options "Yes"
     and "Choose another client". For the client itself, the second option is
     "Stop". For the flat-rate service, it is "No flat-rate service".
   - When the list holds 2 to 4 items, offer them all in one question.
   - When the list holds more than 4 items, page it, one question per call.
     Each page holds 3 items and a fourth option "Show the next 3". The last
     page holds the 1 to 3 items left and the option "Back to the first page".
   - Other takes an id typed from the list.
5. Save the mapping. Add `--flat-rate-service` only when Mike picked one:

   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/bin/map.sh" --repo '<owner/name>' --client '<id>' --project '<id>' --service '<hourly id>' --flat-rate-service '<flat-rate id>'
   ```

   `map.sh` checks every id against FreshBooks, and refuses a flat-rate service
   that equals the hourly one. If it refuses them, put the reason in the text
   of the question that asks again for that repo.

If Mike stops the mapping, ask whether to drop the unmapped repos from the
selection or to stop. After the last mapping, run `unmapped.sh` again with the
selection, and go on only when `unmapped` is empty.

## Step 5: Estimate and show the review table

Run `mktemp` once, and use the path it printed as the lines file in every
later command. Then run the estimate and the plan:

```bash
bash "${CLAUDE_PLUGIN_ROOT}/bin/estimate.sh" --from '<from>' --to '<to>' --repo '<owner/name>' --repo '<owner/name>' > '<lines file>'
bash "${CLAUDE_PLUGIN_ROOT}/bin/plan.sh" --lines '<lines file>' --format table
```

If the `warnings` list in the lines file is not empty, mention each warning
in one sentence above the table.

The plan holds one entry per issue or PR, repo, day and rate. On one repo
and day, it combines the issue line of an issue and each PR line that closes
that issue, when they share a rate. A PR that closes no issue keeps an entry
of its own, and so does a branch line. The plan sums the active time of
the lines it combines and rounds it up once, to the rounding step of the
config. The note of the entry is the label of the line with the most active
time. `plan.sh` refuses a lines file estimated with another
`human_minutes_per_ai_hour` or `rounding_step_hours` than the config holds.
Put its error in the question that asks how to go on, with the options
"Estimate again" and "Stop". On "Estimate again", run both commands above
again.

The plan table has one section per repo with the entries to create, in order
of first work, with a total per repo. Each row is one entry, and shows:

- Its Note: the label alone. No note holds an internal key.
- Its Hours: the combined hours of the entry.
- Its Rate: "hourly", or "flat-rate (saved mark)" when Mike marked its PR,
  issue or branch day as flat-rate in this run or an earlier one. Every
  entry is billable. A flat-rate entry goes under the repo's flat-rate
  service, so its price comes from that service's rate.
- Its Source: "git (fallback)" for an entry whose lines hold git time only.
- Its Service id, or "none" for a flat-rate entry in a repo that has no
  flat-rate service.

A section "Existing entries to update" follows when FreshBooks holds an entry
of this plugin whose billable flag, service, note or duration differs from
what the plan would create now. The plan finds these entries in the ledger
beside the config, by an older `[wbi:…]` tag in the note, or by a note equal
to the label of a line on the same day and project. A note changes only when
it still carries an older tag: the Note cell then shows the old note, an arrow
and the new label. That drops the tag, and relabels a former "General
development" entry with the PR or issue its time now belongs to. When no line
holds work in that repo on that day, a former "General development" entry
takes the note of the longest tagged PR or issue entry of the same repo,
project and day, without its tag. Its Match cell then reads "relabelled from
same-day entry" and that entry's id. Tell Mike in one sentence that this note
is a guess from FreshBooks, and that its rate is the rate of its day. A former
"General development" entry that no line matches also takes the service of
its day: flat-rate when Mike marked that day in step 7, hourly otherwise. Its
billable flag and note stay as they are. Each row also shows the entry id,
how the plan matched it ("ledger" or "older tag"), its client and project,
and, for the billable flag and the service, the old and new value or
"unchanged". When the duration of an entry matched by the ledger or a tag
differs from the hours of its entry now, the Hours cell shows the old hours,
an arrow and the new hours, and a "Duration changes" line per rate sums the
hours before and after. Tell Mike in one sentence how many hours the update
removes or adds per rate. An entry matched by note only, and an entry that is
neither in the ledger nor tagged, keeps its duration. An update never changes
the date. It sends every other field back as FreshBooks holds it.

A section "Existing entries to delete" follows when FreshBooks holds more
than one entry for one entry of the plan, found by the ledger or an older
tag. One of them stays and takes the whole time: the entry of the line that
gives the note, then the entry of another of its lines, then a former
"General development" entry, then the lowest id. Each other one is a surplus
entry, listed in this section. Its row shows its date, its note and hours as
FreshBooks holds them, its entry id, its Match ("ledger" or "older tag"), the
entry its time moves into, and its Service. The Service cell reads
"unchanged", or shows its service, an arrow and the service of the entry its
time moves into. The plan never deletes an entry matched by note only, an
entry that neither the ledger nor a tag records, or an entry that no line
bills.

A line whose own key neither the ledger nor an older tag records, and whose
label equals the note of an unrecorded entry on the same day and project, is
left out of its entry, because that entry may already bill it. The list of
skipped entries shows it as "matched by note only", under its own label. The
other lines of its entry combine and round as usual. The plan never changes,
deletes or records an entry matched by note only.

A section "Settled entries on an invoice" follows when FreshBooks lists an
entry that the ledger or an older tag matches to an entry of the plan as
billed. That entry of the plan is settled: the push changes and deletes none
of its FreshBooks entries, and creates nothing for it. Every line that shares
the time of an invoiced former "General development" entry on its day is
settled too. Each row shows the date, the repo, the note, the labels of the
other lines of the entry after "also", the entry ids, the id of that former
entry after "shares entry" when the row shares one, the hours FreshBooks holds
and the hours the lines give now. When the row shares a former entry, its
FreshBooks hours say "part of entry" and that id, because that entry holds
the time. Being on an invoice never blocks the plan. A settled entry still
blocks it, with a "Cannot" line, when one of its FreshBooks entries has no
boolean billed field or no valid id, or matches more than one entry of the
plan, or when the ledger records an entry for it that FreshBooks does not
list.

When the table has a settled section or a line "matched by note only", tell
Mike above the table, in one sentence, how many entries are settled and how
many lines are matched by note only, that the push leaves both as FreshBooks
holds them, and that he bills any time worked after an invoice by hand.

When the table has the section "Existing entries to delete", tell Mike above
the table, in one sentence, how many entries the push deletes, from the "To delete" line. In the same
sentence, say that the time of each one moves into the entry named beside it
in the "Time moves into" column, and that this skill cannot bring a deleted
entry back.

Below the sections, these lines sum the plan:

- "To create" gives the number of new entries, their hours, and how those
  hours split into hourly and flat-rate hours.
- "To update" gives the number of existing entries to change, and how many
  note, billable, service and duration changes they hold.
- "To delete" gives the number of surplus entries and their hours, and says
  that the time of each one moves into another entry of its day.
- "The lines bill" gives the hours and the number of entries per rate, for
  every entry of the plan, new or already in FreshBooks. It leaves out the
  settled entries, the lines matched by note only and the lines that an
  unrecorded entry may bill, and says how many of each it leaves out.
- "Duration kept as FreshBooks holds it" names each entry of this plugin that
  no line bills: a former general entry, a tagged entry or a recorded PR or
  issue entry in the repos and range of the lines. Tell Mike that these
  entries keep the hours they had. An entry marked "on an invoice" also keeps
  its note and service: the plan neither relabels it nor moves it to the
  service of its day. Tell Mike in one sentence which entries the plan leaves
  alone for that reason.
- A list shows the entries that FreshBooks already holds unchanged, which the
  push skips. A line "matched by note only" is skipped under its own label,
  and the rate of its entry stays as FreshBooks holds it. A line "may be billed in entry …, which the ledger
  does not record; not created" names a line the plan left out of its entry,
  under its own key, because an unrecorded entry may bill it. The plan judges
  that line by its own key alone, so it stays out after the push records the
  other lines of its entry. The other lines of that entry are still created,
  or an update row lowers the hours of their entry when the unrecorded entry
  appeared after an earlier push. Mention it to Mike in one sentence.

The last line is the approval code. A plan whose only change is a deletion
also has one. When the plan cannot go ahead, the table instead ends with one
"Cannot create", "Cannot update" or "Cannot delete" line per problem, and "No
approval code until every "Cannot" line above is fixed." A "Cannot update"
or "Cannot delete" line that says the list "returned no boolean billed field"
names the entry, the repo and the date. No step of this skill fixes it.

If the table says "Nothing to create or update.", tell Mike that FreshBooks
already holds every line as planned, and stop. When that table also has a
settled section or a line "matched by note only", show the whole table
first, with the sentence above it that this step asks for.

Otherwise the review table message is the final message of this turn, under
"Show first, ask later". Write it only after `plan.sh` has printed, in this
order:

1. Each sentence this step and the steps before it asked for, above the
   table.
2. The whole table, unchanged.
3. When the table ends with an approval code, the line
   `Send any message, such as "next", to get the approval question.` When it
   ends with "Cannot" lines, the line
   `Send any message, such as "next", to choose how to fix the "Cannot" lines.`

Call no tool after this message, and ask no question in this turn. Step 6
asks in a later turn. Every flow that shows the table again, in steps 6, 7
and 8, shows it this way.

## Step 6: Ask for approval

This step never runs in the turn that showed the review table. In the turn
after the review table message, read Mike's message first, as "Show first,
ask later" says. His message is never approval. If it asks a question, answer it as the
final message of the turn, end with the same line as the table, and ask
nothing. If it asks for any change that the approval rule names, make that
change first, through the step that handles it:

- The range: go back to step 2.
- The repos: go back to step 3 with the same range.
- The mapping of a repo, its flat-rate service included: run `choices.sh` as
  step 4 says, and then items 2 to 5 of step 4 for that repo, even when it is
  mapped.
- A flat-rate mark: go to step 7.

Each of these changes ends in a new table, shown as step 5 says, and a new
question in a later turn. If he asks for a change that no step makes, such as
the hours of one entry, say so as the final message of the turn. Name the
changes this skill can make, end with the same line as the table, and ask
nothing. Otherwise ask the question below.

When the table ends with an approval code, ask: "Apply these changes in
FreshBooks?" Use the numbers from the "To create", "To update" and "To delete"
lines, and the approval code, in the question. When the table has a "To
delete" line, the question also names the number of entries to delete, and
says that their time moves into the entries named beside them. Ask it the
same way when deletions are the only change. The options are:

- "Apply these changes": the description says it creates, updates and
  deletes exactly the entries in the review table of the earlier message,
  under approval code `<code>`. When the table has a "To delete" line, the
  description names the number of entries it deletes, and says that this
  skill cannot bring a deleted entry back.
- "Change flat-rate marks": go to step 7.
- "Change the selection": go back to step 3 with the same range.
- "Stop": change nothing in FreshBooks.

When the table has no approval code, ask: "How do you want to fix the
"Cannot" lines?" Name the repos of the "Cannot" lines in the question. When
a "Cannot delete" line is among them, say in the question that no step of
this skill fixes it. The options are:

- "Map a flat-rate service": offer it only when a "Cannot create" or "Cannot
  update" line says that a repo has no flat-rate service. Go to step 8.
- "Change flat-rate marks": go to step 7.
- "Change the selection": go back to step 3 with the same range.
- "Stop": change nothing in FreshBooks.

Every pick but "Apply these changes" voids the current code.

Only on "Apply these changes", run:

```bash
bash "${CLAUDE_PLUGIN_ROOT}/bin/push.sh" --lines '<lines file>' --approve '<code from the table>'
```

`push.sh` builds the plan again, and creates, updates and deletes nothing when
the code does not match. If it exits with "the approval code does not match",
FreshBooks, the lines or a flat-rate mark changed since the table. A surplus
entry, or the entry its time moves into, that moved to another project,
client or start, changed its billable flag or went onto an invoice also voids
the code. Do not pass
any other code. Run `plan.sh` again, and show the new table as step 5 says,
with one sentence above it that says the code no longer matched. Ask again in
this step, in a later turn. When `push.sh` exits with another error that says
"nothing was created, updated or deleted", it changed nothing. Put that error
in the question that asks how to go on. When `push.sh` prints its report, go
to step 9.

## Step 7: Change flat-rate marks

A mark applies in this run and in every later run, until Mike clears it. A
mark has one of three kinds:

- A PR mark covers every line of that PR.
- An issue mark covers every issue line of that issue.
- A day mark covers one repo on one day: its branch line, and each former
  "General development" entry of that day, whatever its note says now.

Run:

```bash
bash "${CLAUDE_PLUGIN_ROOT}/bin/flat-rate.sh" --lines '<lines file>'
```

It prints `items`, one per PR, issue and branch day in the lines file. It
also prints one item per day that holds a former "General development" entry
in FreshBooks, in the repos and range of the lines file, when the lines hold
no branch line for that day. Each item has these fields:

- `ref`: `owner/name#number` for a PR or an issue, and `owner/name:YYYY-MM-DD`
  for a day.
- `kind`: `pr`, `issue` or `general` (a day).
- `label`, and `flat_rate`, which is true when a saved mark applies. The
  `label` of a former general entry is its current note and its date.
- `description`. For a former general entry it names the entry ids and the
  hours that FreshBooks holds.

The script reads FreshBooks, so it needs the login that step 1 checks.

Ask "Which flat-rate marks do you want to change?" with these options:

- "Mark as flat-rate": offer it only when an item has `flat_rate` false. The
  description names how many items are hourly.
- "Clear flat-rate marks": offer it only when an item has `flat_rate` true.
  The description names how many items are marked.
- "Back to the table": change nothing.

For "Mark as flat-rate", the list is the items with `flat_rate` false. For
"Clear flat-rate marks", it is the items with `flat_rate` true. Ask that list
in the printed order, through the two forms of step 3:

- One item: ask "Mark `<ref>` as flat-rate?" or "Clear the flat-rate mark of
  `<ref>`?" with the options "Yes" and "No".
- Two or more items: ask them in batches, with `multiSelect` true, under the
  batch rules of step 3. Head each question with its place, such as "Items 1
  to 4 of 9". Each option has the `ref` as label, and the `label` and
  `description` from the script as description. Other with "none" skips the
  batch. Other may also name an item by its `ref`. Keep a typed item only
  when it is in the list you asked. Name the typed items you dropped in the
  text of the next question, or above the review table when no question
  comes first.

Then save all picks in one run, with one `--mark` or `--clear` per picked
item:

```bash
bash "${CLAUDE_PLUGIN_ROOT}/bin/flat-rate.sh" --lines '<lines file>' --mark '<owner/name#number>' --mark '<owner/name:YYYY-MM-DD>'
bash "${CLAUDE_PLUGIN_ROOT}/bin/flat-rate.sh" --lines '<lines file>' --clear '<owner/name#number>'
```

If Mike picked nothing, save nothing. If the script refuses an item, it saves
nothing, so ask the list again, with its reason in the text of the first
question.

On "Back to the table" and after a save, run `plan.sh` with `--format table`
again, and show the new table as step 5 says. Step 6 asks again in a later
turn. The earlier approval code no longer counts.

## Step 8: Map a flat-rate service

For each repo that a "Cannot" line says has no flat-rate service, run
`unmapped.sh` with that repo. It prints the repo under `mapped`, with its `client_id`, `project_id`
and `service_id`. Run `bash "${CLAUDE_PLUGIN_ROOT}/bin/choices.sh"` once.

Ask "Which service is for flat-rate work on `<repo>`?", with the single-pick
rules of step 4. Offer the services of the mapped project without the hourly
`service_id`, or every service but the hourly one when the project lists no
services. If no service is left, go back to step 6 with the same table, and
ask its question about the "Cannot" lines again, with one sentence in the
question text that says no flat-rate service is left for `<repo>`.

Save the mapping with the repo's own client, project and hourly service, and
the picked flat-rate service:

```bash
bash "${CLAUDE_PLUGIN_ROOT}/bin/map.sh" --repo '<owner/name>' --client '<client_id>' --project '<project_id>' --service '<service_id>' --flat-rate-service '<flat-rate id>'
```

If `map.sh` refuses it, put the reason in the text of the question that asks
again for that repo. After the last repo, run `plan.sh` with `--format table`
again, and show the new table as step 5 says. Step 6 asks again in a later
turn.

## Step 9: Report the result

`push.sh` prints JSON with `created`, `updated`, `deleted`, `skipped`,
`failed`, `not_attempted` and `deletions_not_attempted`. It prints the same
JSON when it stops at an error. It creates the new entries first, then
updates the existing ones, then deletes the surplus ones. When a create or an
update fails, it deletes nothing.

Lead with the outcome in one sentence: how many entries were created, updated
and deleted, and whether the push finished. Then:

- Name the skipped lines when there are any.
- Name each entry in `deleted` by its `id` and `key`, and the entry its time
  moved into, from `into`. The ledger no longer records a deleted entry.
- When `failed` is set, name its key and error. Its `action` is `create`,
  `update`, `delete` or `ledger`.
- For `create`, its `created` field says whether that entry exists:
  - `no`: FreshBooks refused it, and a rerun of this skill tries it again.
  - `unknown`: Mike checks FreshBooks for that entry before a rerun.
  - `yes`: the entry exists, but the ledger beside the config could not
    record it. Mike makes that file writable before a rerun. A rerun still
    finds the entry by its note, unless the note was edited in FreshBooks.
- For `update`, its `changed` field says whether entry `id` may have changed:
  - `no`: FreshBooks refused the change, and a rerun tries it again.
  - `unknown`: the entry may have changed. A rerun lists it under "Existing
    entries to update" again only if it still differs.
- For `delete`, its `deleted` field says whether entry `id` still exists.
  Its `into` names the entry that bills the time now:
  - `yes`: the entry is deleted, and is in `deleted` too. The ledger could
    not drop it. Mike removes `id` from `key` in `ledger.json` beside the
    config before a rerun, or the next plan blocks on it.
  - `gone`: FreshBooks answered 404, so the entry no longer exists. The
    ledger drops it, and a rerun plans again without it. When the error says
    the ledger could not drop it, Mike removes `id` from `key` in
    `ledger.json` before a rerun.
  - `no`: FreshBooks refused the deletion, so the entry still exists. Its
    time is billed twice, in it and in entry `into`. Mike finds out from the
    error why FreshBooks refused it. A rerun of this skill tries the deletion
    again.
  - `unknown`: the entry may or may not still exist. Mike looks up entry `id`
    in FreshBooks. If it still exists, a rerun deletes it. If it is gone, he
    removes `id` from `key` in `ledger.json` before a rerun, or the next plan
    blocks on it.
- For `ledger`, every change is in FreshBooks, but the ledger could not move
  a former general entry to the key of its primary line. A rerun of
  `plan.sh` records it.
- List the `not_attempted` keys, and say that a rerun of this skill picks them
  up, because the plan skips every entry that FreshBooks already holds as
  planned.
- List each entry in `deletions_not_attempted` by its `id` and `key`, and say
  that it still exists. A rerun of this skill plans its deletion again.
