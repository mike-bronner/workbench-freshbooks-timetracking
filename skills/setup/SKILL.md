---
name: setup
description: Set up workbench-freshbooks-timetracking. Creates the config, offers the hour settings, walks through registering the FreshBooks app, saves the client secret to the macOS keychain through a hidden dialog, and logs in. Safe to rerun, because it keeps what exists and redoes only the steps Mike picks.
---

# Set up FreshBooks time tracking

This skill takes Mike from nothing to a working FreshBooks login. The scripts do
every write and every FreshBooks call. This skill only asks, shows and confirms.

## Rules for every step

- Run each script as `bash "${CLAUDE_PLUGIN_ROOT}/bin/<script>.sh"`. Never run a
  script from a checkout of the repository.
- Put every decision to Mike through AskUserQuestion, with the recommended
  option first. Never ask in prose.
- Give every question at least 2 options. When a list to pick from holds one
  item, ask "Use `<item>`?" or "Redo `<item>`?" with the options "Yes" and
  "No" instead.
- Never ask for the client secret, an access token or a refresh token. Never
  show one, and never pass one as an argument. No step needs one. If Mike pastes
  a secret into the conversation anyway, do not repeat it. Tell him that the
  transcript now holds it, and that he must create a new secret in the
  FreshBooks developer page and run this setup again. Say it in the text of
  the next question, or in the final message when no question follows.
- Never edit the config file yourself. `configure.sh` validates every value
  and saves it.
- Pass a value Mike typed to a script in single quotes. If the value holds a
  single quote, a space or a line break, it is not valid. Say so in the text
  of the question that asks again.
- When a script fails, put its error message, in one sentence, in the text of
  the question that asks how to go on. Never retry a failed step without his
  pick.
- Write to Mike in short, full sentences. Lead with the answer.

## Show first, ask later

Mike never sees text that you write before an AskUserQuestion call in the
same turn. Claude Code does not deliver it, and a dialog preview does not
bring it back. Mike sees only the final message of a turn that ends with no
question, and the question, labels and descriptions of a dialog. So never ask
a question that depends on text written earlier in the same turn:

- Put short content inside the question. An error, a refusal reason, the
  steps that are done, the hour settings or a one-line confirmation goes in
  the question text.
- Show long content that Mike must act on in its own turn. The registration
  steps of step 5 are the final message of their turn, and end with the plain
  line `Send any message, such as "next", to get the next question.` That line
  asks for no decision. Call no tool after that message, and ask no question
  in that turn. The login message of step 7 ends its turn too, but the login
  itself wakes you, so it ends with the line that step gives.
- Write a turn's final message only after every script of the turn has run.
  The login of step 7 is the one exception. Its approval URL ends its turn
  while the login still runs, because the login can end only after Mike sees
  that URL.
- Ask the question in the next turn. Read Mike's message first. If it asks a
  question, answer it as the final message of that turn, end with the same
  line again, and open no dialog on top of the answer. Otherwise ask the
  question.
- When a message to Mike has no question after it, as in step 8, it is the
  final message of the turn.

## Step 1: Read the current state

Run `bash "${CLAUDE_PLUGIN_ROOT}/bin/status.sh"`. It prints JSON with these
fields:

- `config_path` and `config_exists`
- `settings`: `human_minutes_per_ai_hour`, `idle_gap_minutes`,
  `rounding_step_hours`, `timezone` and `timezone_follows_system`, when the
  config exists. `timezone` is the zone in use. `timezone_follows_system` is
  true when the config names no zone, so the work day follows the machine,
  and false when the config pins a zone. `rounding_step_error` is there only
  when the stored rounding step is 0 or not a whole number of minutes. It
  holds the error that the other scripts refuse to run with.
- `freshbooks`: `client_id`, `redirect_uri`, `business_id`, `account_id` and
  `mapped_repos`, when the config exists
- `system_timezone`
- `client_secret_saved` and `logged_in`, as true or false only

If the script fails because the config is not valid, show the error and stop.

## Step 2: Choose the steps to run

Each step below is either done or missing:

| Step | Done when |
|---|---|
| Hour settings (step 4) | `config_exists` is true, and `settings.rounding_step_error` is not set |
| FreshBooks app (step 5) | `freshbooks.client_id` is set |
| Client secret (step 6) | `client_secret_saved` is true |
| Login (step 7) | `logged_in` is true, and `business_id` and `account_id` are set |

Step 3 always runs, because it never changes a config that exists. Setup never
changes the repo mappings in `freshbooks.mapped_repos`.

- If every step is missing, run steps 3 to 8 in order.
- If some steps are done, ask one AskUserQuestion with `multiSelect` true:
  "Which finished steps do you want to redo?" Offer only the finished steps.
  Tell him in the question text, in one or two sentences, which steps are
  done, and that the config and its repo mappings stay as they are. Tell him
  there too that answering Other with "none" keeps them all. When only one
  step is finished, ask "Redo `<step>`?" with "No" and "Yes" instead, with
  the same sentences in its text. Run each missing step and each picked step,
  in order, and then step 8.

## Step 3: Create the config

Run `bash "${CLAUDE_PLUGIN_ROOT}/bin/init-config.sh"`. It prints `config_path`
and `created`. When `created` is true, tell Mike that the config now exists at
that path, in the text of the next question. When it is false, the existing
config stays unchanged, so say nothing about it.

## Step 4: Hour settings

Run `status.sh` again for the current values. Ask: "Keep these hour
settings?" with the options "Keep them" and "Change some". The question text
names each current value in a short list:

- Billable minutes per hour of agent time (default 20)
- Idle gap in minutes, above which a pause does not count (default 15)
- Rounding step in hours, which each FreshBooks entry rounds up to once the
  work of one issue or PR on one day is combined (default one minute). The
  step must be a whole number of minutes, because FreshBooks drops the
  seconds of a duration. Name it in minutes, such as "1 minute" or "15
  minutes".
- Timezone that decides the work day (default: follow this machine). When
  `timezone_follows_system` is true, write "follows this machine, now
  `<timezone>`". When it is false, write "pinned to `<timezone>`", and add
  that the work day stays on that zone when the machine moves.

When `settings.rounding_step_error` is set, ask no "Keep these hour
settings?" question. Tell Mike in one sentence that the stored rounding step
is not a whole number of minutes, and go on as if he picked "Change some".

If Mike picks "Change some", ask one AskUserQuestion with four questions. Put
the current value first in each, marked "(current)", and the default second
when it differs. Other takes any value.

1. Minutes per AI hour: 20, 15, 30.
2. Idle gap: 15, 10, 30.
3. Rounding step: "1 minute" (pass `0.016666666666666666`), "6 minutes"
   (pass `0.1`), "15 minutes" (pass `0.25`). Put "(current)" on the
   current step only when `settings.rounding_step_error` is not set. Tell
   him that Other takes the step in hours, and only a whole number of
   minutes, because FreshBooks drops seconds. If `configure.sh` refuses the
   value, show its error and ask this question again.
4. Timezone, always with these two options:
   - "Follow this machine": the description names `system_timezone` and says
     that the work day moves with the machine. Mark it "(current)" when
     `timezone_follows_system` is true.
   - "Pin `<zone>`": `<zone>` is `timezone`. The description says the work
     day stays on that zone when the machine moves. Mark it "(current)" when
     `timezone_follows_system` is false.

   Other takes any IANA name to pin, such as `America/Phoenix`.

Save only the values that changed, in one call:

```bash
bash "${CLAUDE_PLUGIN_ROOT}/bin/configure.sh" --human-minutes-per-ai-hour '<n>' --idle-gap-minutes '<n>' --rounding-step-hours '<n>' --timezone '<zone>'
```

For "Follow this machine", pass `--timezone system`. That saves no zone, so
the config follows the machine. For a pinned zone, pass the zone name. A
change between following and pinning counts as a change, even when the zone
name stays the same. The script prints the saved values. Confirm them in one
sentence, in the text of the next question, or in the final message of step 8
when no question comes first.

## Step 5: Register the FreshBooks app

First ask for the redirect URI: "Which redirect URI should the FreshBooks app
use?" Offer the current `freshbooks.redirect_uri` first when it is not the
default, then "https://localhost:8443 (default)". Other takes another
URI. It must use https, have the host `localhost` or `127.0.0.1`, and carry no
query string, because the login listens for it on this machine. Its port must
be free: if another program on this machine already uses the port, the browser
reaches that program instead of the login. Save it:

```bash
bash "${CLAUDE_PLUGIN_ROOT}/bin/configure.sh" --redirect-uri '<uri>'
```

If the script refuses the URI, put its reason in the text of the question
that asks again.

Then show Mike these steps, with the saved URI written out, as the final
message of the turn, under "Show first, ask later". End it with the line that
tells him how to go on, and ask nothing in this turn:

1. Open https://my.freshbooks.com/#/developer and create an app, or open the
   one you made before.
2. Set the redirect URI to `<the saved URI>`, exactly as written. FreshBooks
   accepts the login only when the app's URI matches the saved one exactly,
   path included. `https://localhost:8443` and `https://localhost:8443/callback`
   are different URIs.
3. Turn on these six scopes:
   - `user:profile:read`
   - `user:projects:read`
   - `user:clients:read`
   - `user:billable_items:read`
   - `user:time_entries:read`
   - `user:time_entries:write`
4. Save the app, and copy its client id. Do not copy the client secret here.

In the next turn, ask: "Paste the app's client id into Other. The client id
is not secret, but the client secret is, so do not paste that." Offer "Keep
the current client id" first when one is set, and "Stop setup for now". Save
the answer:

```bash
bash "${CLAUDE_PLUGIN_ROOT}/bin/configure.sh" --client-id '<client id>'
```

If the answer looks like a secret rather than an id, do not save it. Follow the
pasted-secret rule above.

## Step 6: Save the client secret to the keychain

The secret goes from a macOS dialog straight into the keychain. It never passes
through this conversation, a command argument or a transcript.

Ask: "Open the secret dialog now?" with the options "Open the dialog" and
"Skip for now". Say in the question text that a macOS dialog with a hidden
field will open, and that he pastes the client secret from the FreshBooks
developer page there.

On "Open the dialog", run:

```bash
bash "${CLAUDE_PLUGIN_ROOT}/bin/store-secret.sh" --dialog
```

On success it prints `client_secret saved to the keychain.` and nothing else.

If the dialog failed or Mike cancelled it, offer the terminal route. Run
`echo "${CLAUDE_PLUGIN_ROOT}/bin/store-secret.sh"` to get the full path of the
installed script. Then ask: "Did the script say the secret was saved?" with
the options "Yes, it is saved" and "Stop setup for now". Put all of this in
the question text, before the question:

- that the dialog failed or was cancelled, and saved nothing;
- the command `bash '<that path>'`, written out;
- that he runs it in a separate terminal window, not with `!` in Claude Code,
  because a `!` command runs inside this conversation;
- that the script asks for the secret with hidden input.

After either route, run `status.sh` and check that `client_secret_saved` is
true. If it is false, say so in the text of the question that asks whether to
try again or stop.

## Step 7: Log in

`login.sh` listens on the redirect URI until the callback arrives or 5 minutes
pass. Mike must see the approval URL while it listens, so the login runs in
the background, and its URL ends a turn of its own. This step is the one
exception to the rule that a final message waits until every script of its
turn has run.

1. Ask: "Start the FreshBooks login now?" with the options "Start the login"
   and "Skip for now". Say in the question text that the login opens the
   FreshBooks approval page and waits up to 5 minutes for his approval. On
   "Skip for now", go to step 8.
2. On "Start the login", run this with the Bash option `run_in_background`
   set to true and a timeout of 330000 milliseconds:

   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/bin/login.sh" 2>&1
   ```

3. Read the output of that background command every few seconds, for up to 30
   seconds, until it holds the line that starts with `Open this URL`. The
   approval URL is the line after it. Take nothing else from the output.
   - If the command ends first, it failed before it listened. Handle its error
     as the failures below say, in this turn.
   - If 30 seconds pass with no URL, stop that command by its task id. Then ask
     whether to run the login again, and say in the question text that the
     login printed no approval URL.
4. Write the final message of the turn, and call no tool after it. It holds:
   - The approval URL, written out in full. If the browser did not open by
     itself, he opens this URL.
   - That after he approves, the browser warns once about the local
     certificate, and he continues to localhost anyway. In Chrome that is
     "Advanced" and then "Proceed to localhost". In Safari it is "Show
     Details" and then "visit this website".
   - That he must use this URL, and not the app's authorize link in the
     FreshBooks developer page. Only this login listens for the callback.
   - The plain line `Setup goes on by itself when the login ends, within 5
     minutes. You do not need to send a message.`

   The approval URL is no secret. Show nothing else from the output in this
   message, and never ask for the address the browser lands on after
   approval, because it holds the login code. The failure questions below
   still quote the error they read.
5. Claude Code wakes you when the background command ends. Read its whole
   output then. On success, it holds JSON with `logged_in`, `business_id`,
   `account_id` and the business `name`. Go to step 8. A failure exits with an
   error message, and the failures below say how to go on.

If Mike sends a message while the login still runs, answer it as the final
message of that turn, with the approval URL again and the same last line. Ask
no question and start no second login while one runs. If he asks to stop the
login, stop the command by its task id, and then ask whether to run the login
again.

Each failure below ends in a question in the turn that read the error. Each
fact goes in the text of the question that follows it:

- If the error says the login has several businesses, it lists each business
  id and name. Ask Mike which business the entries go to, with one option per
  business, and save it with
  `bash "${CLAUDE_PLUGIN_ROOT}/bin/configure.sh" --business-id '<id>'`. Then
  ask whether to run the login again.
- If the error names missing scopes, ask whether to run the login again. The
  question text names those scopes, and tells Mike to add them to the app in
  the developer page first.
- If the error says the port is already in use by another process, go back
  to step 5, and put the error in the text of its redirect URI question, which
  asks for another URI with a free port. After the save, ask whether to run
  the login again. That question text tells Mike to set the same URI on the
  FreshBooks app first.
- If no callback arrived within 5 minutes, ask whether to run the login again.
  The question text says that no callback arrived. It also says that, if the
  browser showed a FreshBooks error about the redirect URI, the app's URI must
  match the saved one exactly, path included.
- For any other error, ask whether to run the login again, with the error in
  one sentence in the question text.

Each question that asks whether to run the login again has the options "Run
the login again" and "Skip for now". "Run the login again" starts this step
again at item 2. "Skip for now" goes to step 8.

## Step 8: Confirm

Run `status.sh` one last time. Setup is complete when `config_exists`,
`client_secret_saved` and `logged_in` are true, and `freshbooks.business_id`
and `freshbooks.account_id` are set.

Report in two or three sentences: whether setup is complete, the business id
and account id, and how many repos are already mapped. If a step is still
missing, name it and say that a rerun of `/workbench-freshbooks-timetracking:setup`
picks it up. When setup is complete, tell Mike that
`/workbench-freshbooks-timetracking:estimate` turns a date range into time
entries.
