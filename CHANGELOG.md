# Changelog

## 1.2.21

- Unexpected command-line errors redact credentials before printing to stderr. A single unquoted parameter after an unlisted Authorization scheme and an unquoted Digest parameter with spaces around the equals sign are now hidden in errors and logs.

- While the Toolbox's `switch exclude` keeps `claude-sub` out for Plaud, a labeling call never signs in to the primary Claude account: it uses the published account folder or waits.
- Transcript pages give each speaker turn its own paragraph with a bold speaker line, so they are no longer one block of text. The words are unchanged. Pages already written stay as they are.
- A transcript too large for one formatted Notion write is written unformatted, as before, so a page is never left half written because of the formatting.

## 1.2.20

- While the Toolbox switchboard holds Plaud's labels because no route has room, the service now says so once, with the reason, and waits. Before this it logged a "route is incomplete" error for each profile at every poll. Transcript sync continues. `once`, `replay` and `doctor` stop with the same reason.
- Error messages and logs now also redact the quoted values left after `Bearer token="..."`, and the quoted parameters of an `Authorization` scheme that is not listed (such as `Hawk id="...", mac="..."`).
- Error messages and logs now redact parameters after the first in an `Authorization` header (also `Digest`), and a quoted token is redacted whole when it holds a space, comma, `}` or `]`. Before this, the rest of such a token stayed visible. Some unquoted values can still show, as in 1.2.19.
- A stop signal during a transcript or deletion sync now ends the sync after the pair in hand, and no deletion sync starts after a stop. The next start runs the interrupted sync again from where it last completed. Before this, a long sync ran on until launchd killed the daemon.

## 1.2.19

- The Toolbox switchboard can also put labels on the ChatGPT subscription, the ChatGPT API or Grok Build, through the Toolbox `service-model` command. With no route published they use the billing setting, as before.
- The Toolbox switchboard can put Claude labels on either subscription or either API: a fresh `~/.toolbox/switchboard/service-routes.json` entry for `plaud` wins over the billing setting, with no fallback to another key or route.
- A stop signal (boot out or `SIGTERM`) now ends the daemon after the recording in hand. It starts no next recording and begins no new rows; a recording labeled during the stop is written on the next start without labeling it again. Before this, a stop let the whole poll finish.
- The example LaunchAgent sets `ExitTimeOut` 60, the most launchd allows a user agent (the default is 5), and `install-launchagent.sh` waits for the old job to exit before loading the new one, so a boot out alone drains the daemon.
- An `Authorization` token that is quoted, JSON-escaped, sent under `ApiKey`, or given as `token="..."` is now redacted from error messages and logs.
- Vitest 4.1.12 clears the development-only dependency advisories, and the audit gate now covers development dependencies. The published package has no runtime dependencies.

## 1.2.18

- Claude labels sign in from the account folder the Toolbox switchboard publishes (`~/.toolbox/switchboard/claude-accounts-in-use.json`, counted for 30 minutes), so they follow a second Claude subscription. With no file or no second account they use the default sign-in, as before.

## 1.2.17

- A secret that follows the scheme word in `Authorization: Bearer <token>` (also `Basic` and `Token`) is now redacted from error messages and logs when the token has no known prefix. Before this, the scheme word was hidden and the token stayed visible.
- Each Claude reply that labels a recording being written now leaves one `plaud-labels` receipt through `model-versions record`: the model that answered, the billing route (`subscription` or `api`) and the recording id, marked `fallback` for the usage-limit API fallback. A dry run or a failed call writes none.
- README Deploy: the loaded service respawns the daemon within seconds of its `SIGTERM` even while disabled, so boot it out as soon as the old process exits.

## 1.2.16

- `once` refuses a profile that is disabled or has ingest off with `{"outcome": "profile-off"}` and exit code 1, before it builds anything, reads Plaud or labels a recording, the same refusal `replay` has. Before this, a manual `once` run could label recordings for a disabled profile.

## 1.2.15

- `once` and `replay` now check the Claude billing policy before every label, the same check the daemon makes, and hold the rest of the run with no label sent when the policy changes or becomes unreadable. Before this, a change to subscription-only partway through a one-off run could still reach the Claude API. The labeler is built and guarded from the same policy reading, so a change between building and the first label is also held.
- `replay` refuses a profile that is disabled or has ingest off with `{"outcome": "profile-off"}` before it takes the daemon lock or builds anything.

## 1.2.14

- Check the Claude billing policy again before every label, not once per poll. A policy that changes partway through a poll (for example to subscription-only) now holds the rest of that poll's notes with no label sent, no Claude API request and no labeling attempt spent, and the daemon rebuilds on its next cycle. An unreadable or invalid policy file holds the notes the same way instead of counting attempts. Transcript sync is unaffected.
- Add `replay --profile <p> --from <iso> --to <iso> [--dry-run]`: a strictly date-bounded catch-up that takes the daemon lock, keeps the stable-ID and same-minute title checks so nothing is written twice, prints only counts, and refuses a window older than the profile's `startAfter` or 45 days. See "Replaying a date window" in the README.
- Update the pinned lint tool ESLint to 10.16.0, which removes the moderate minimatch audit findings from the lint toolchain.

## 1.2.13

- When the subscription is at its plan limit and the Claude API fallback is itself unavailable (billing refusal, rejected key, outage or unreachable), notes now wait without spending a labeling attempt and are never written without participants. Labeling holds for 15 minutes, then the subscription is tried again, and the API is tried only if the subscription is still at its limit. A reply problem with one recording stays an ordinary labeling failure. Before this, six failed polls (about 90 seconds) wrote recordings with no participants.
- Accept the subscription-only Claude billing setting (`claude-subscription-only` in `~/.toolbox/claude-service-billing-plaud`), as EdgeCore does. Labeling uses the subscription only: no Anthropic key is read, the Claude API is never called, and a usage limit holds the notes without a paid fallback. The daemon rebuilds its runtime when the setting changes, and `doctor` reports it. Unknown content in the file is still refused as an invalid policy.
- Resolve the Claude family at launch: `llmModel` now defaults to `haiku`, and a bare family word is resolved to the newest supported release through the Toolbox `model-versions` resolver each time a recording is labeled: route `claude` for the subscription, `claude-api` for the API. A full model id in config is still used as written. A resolution failure stops labeling with an error naming route and family and never falls back to another model, family or route. The Codex service engine accepts any release of the Sol family instead of one version. `doctor` shows what the family resolves to. Existing configs that name `claude-haiku-5-5` keep it until they change to `haiku` or drop the key.

## 1.2.12

- Add a service-only Claude API billing choice. Changes take effect between ingest units and keep the configured model and its existing Anthropic key.

## 1.2.11

- Remove every code comment (the repository's comment ban, dev process step 4). Each reason a comment carried now lives in a test name, README.md or docs/GUARDS.md. No behavior change: the compiled code is the same with comments dropped.

## 1.2.10

- While the Claude subscription is at a usage limit that nothing answers (no Anthropic key, or a session/5-hour limit), the first limit holds every label for 15 minutes (the same clock as the API hold) without starting Claude Code, and ends that poll cycle: one `claude -p` run per 15 minutes and one "waits for it" log line per poll cycle, instead of a run and a log line per waiting note every 30 seconds. The notes stay pending and spend no labeling attempt.
- README: add a Deploy section (GitHub Release, then `npm install -g` of the published version; never pull or build in the live checkout).

## 1.2.9

- Claude Haiku participant labels run on the Claude subscription first, through headless Claude Code (allowlisted child environment, `--setting-sources ""`; a reply is accepted only when Claude Code reports the subscription sign-in, `apiKeySource: "none"`, and a Haiku model). The Anthropic key, when stored, is used only while the subscription is at its plan usage limit (Toolbox claude-side's wording): the same model on the Messages API for 15 minutes, then the subscription again. A session or 5-hour limit waits without the API; a server throttle ("not your usage limit") or a bare 429 is an ordinary failure. With no key, a limit leaves the recording waiting without spending a labeling attempt. A daemon whose Claude Code is not runnable stops with a setup error.

## 1.2.8

- Avoid overlapping scans of malformed per-profile secret names while retaining redaction for long profile names.
- Keep Notion and LLM API credentials out of the subscription service-model child's environment without changing the daemon's environment.

## 1.2.7

- Read every Notion and LLM key from the environment first and the Keychain second: `NOTION_TOKEN_<PROFILE>`, `ANTHROPIC_API_KEY_<PROFILE>`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY_<PROFILE>` and `OPENAI_API_KEY`, so the daemon can run under `infisical-run`. A blank variable falls back to the Keychain. The profile's own LLM key now wins over the shared `ANTHROPIC_API_KEY`/`OPENAI_API_KEY` variable, matching what the Keychain-only service already used. Plaud sign-ins stay in the Keychain. Log redaction covers the per-profile variable names.

## 1.2.6

- Add the explicit Toolbox service-engine policy and subscription-only Codex Sol labeler. Observe changes between daemon units without changing in-flight ingestion. Restore the configured provider when switched back; no automatic fallback.

## 1.2.5

- Find Notion rows by page id. Each Summary↔Transcript pair is kept by both page ids from the moment the rows are written (and backfilled from existing state); the title sync, the trash sync and a re-run of a recording open the pages by id. The `Recorded` minute + title lookup is only the first-time fallback, and its match is kept by id.
- Pairs are no longer dropped when their recording ages out of the 90-day window or a `Recorded` date is edited; a pair whose page answers 404 is kept as gone and reported once instead of every cycle.

## 1.2.4

- Rewrite the README and package description for any Plaud + Notion user; document the Notion schema, `scrub`, `logout` and the remaining CLI flags.

## 1.2.2

- Use high effort for Claude participant labeling, retaining automatic tool choice and thinking headroom.

## 1.2.1

- Request max effort for Claude participant labeling.
- Allow Haiku to think before calling the labels tool, with an 8,192-token output limit.

## 1.2.0

- Replace personal identities and call-like fixtures with clearly synthetic examples.
- Add staged, full-history CI and pre-publish package privacy/secret scans.
- Preserve home-derived configuration, Keychain accounts and existing runtime state.


## 1.1.0

Participant labeling now defaults to Claude Haiku 5.5 (`claude-haiku-5-5`),
replacing Claude Haiku 4.5. Existing installs that set `"llmModel":
"claude-haiku-4-5"` in `config.json` keep that model until the setting is
changed or removed. No request changes were needed: Haiku 5.5 accepts the
forced `plaud_labels` tool call.

## 1.0.0

First public release.

Polls Plaud and writes Summary and Transcript rows into a Plaud Notes Notion
database, with SSN and card redaction, participant labeling, and
Summary→Transcript title/participant sync. Secrets stay in Keychain (macOS)
or a local file store (Linux); config lives under `~/.plaud-notes-to-notion/`.
