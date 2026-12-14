# Operations

How to keep the watchtower running: the `read` workflow, the record, the sending wallets, alerts and the page.
Adapted from FilOzone/solstice-watchtower's OPERATIONS.md; their page, ENS name and infrastructure are theirs and are not
described here.

## The read workflow

[`read`](.github/workflows/read.yml) does all the regular work, in two jobs.

**read** (can push to `data`, holds no key), mainnet then calibnet:

1. **Reads** FIP-0118 chain state from public endpoints ([`bin/reader.js`](bin/reader.js)) and appends it to the record.
2. **Checks for overdue calls** ([`bin/watch.js`](bin/watch.js)): `submitShares` or the gate check not landed in time is
   an alert (Slack and email) and fails the step.
3. **Checks the fee auctions** ([`bin/fees.js`](bin/fees.js), mainnet): recomputes FIP-0118's FIL price from every
   Filecoin Pay fee-auction claim and alerts on what could make FIL volume count for more than it is worth. Its state
   is `mainnet/fees.json` on the `data` branch. Glif keeps traces for 14 days, so if this step stops for longer, a
   critical alert names the epochs it could not read; fill those from an explorer.
4. **Records mainnet sector upgrades** ([`bin/upgrades.js`](bin/upgrades.js), from Filfox's public API).
5. Commits the record to the `data` branch as `record: <epoch>`.

**backup** (environment `production`, holds the sender keys, no git credential), after `read`:

1. **Cranks** as a backup ([`bin/crank.js`](bin/crank.js)): when `submitShares` or `quarterlyGateCheck` has been possible
   for `crankDelayEpochs` after binding and nobody has sent it. The delay leaves room for the primary cranker
   (fidlabs/solstice-cranker): 60 epochs (30 minutes) on calibnet, 2880 epochs (one day) on mainnet.
2. **Claims** ([`bin/claim.js`](bin/claim.js)): the f02 `Claim` for every wallet f02 owes something to, when nobody has
   claimed that stream for `claimEveryHours`.

Both send from the network's one sender account and cap their fees (`crankMaxFeeFil`, `claimMaxFeeFil`). Neither keeps
state between runs, so this job never needs to push.

The networks are independent: a failing step doesn't stop the others or the commit, but the job still ends as failed,
so it shows on the Actions tab. How each step behaves when the chain or an endpoint misbehaves is in
[DESIGN.md](DESIGN.md).

### When it runs

- About every hour, dispatched from outside GitHub (`workflow_dispatch` on `main`).
- GitHub's own schedule, as a backup. GitHub treats it as best effort and in practice starts a run every few hours.
- By hand: **Run workflow** on the [`read` workflow](https://github.com/fidlabs/solstice-watchtower/actions/workflows/read.yml),
  or `gh workflow run read.yml --repo fidlabs/solstice-watchtower --ref main`. Always safe: runs share the `read`
  concurrency group, so a run never starts while another is in progress, and the reader catches up from its last epoch.
  Option: `test_slack` posts one marked test line to Slack first.
- To test a crank or Claim change before merge, run `node bin/crank.js config/calibnet.json --now` (or `bin/claim.js`)
  locally without `SENDER_KEY`. It is a dry run: it simulates what is due, without the delay, and logs what it would
  send.

### When a run fails

Open the failed run on the [Actions tab](https://github.com/fidlabs/solstice-watchtower/actions/workflows/read.yml). The
last step of each job lists each step's outcome (`read_mainnet=success watch_mainnet=failure ...`); open the failed
step's log.

- A reader step: usually an RPC endpoint problem. The next run catches up from the last epoch it recorded.
- A watch step: a call is overdue. That is the alert, already sent.
- A crank or Claim step: an RPC error, a key that doesn't match the sender address in the config, or a message that
  failed on chain; the log shows which. A sender with no FIL, a call that isn't possible yet, a fee above the cap or a
  message of ours still pending is not a failure: the step logs it and succeeds.
- The commit step: a push to `data` was refused. Only this job pushes to `data`, so this should not happen; the next
  run starts from the latest `data`.

## The record

The record lives on the [`data`](https://github.com/fidlabs/solstice-watchtower/tree/data) branch, one folder per
network: `mainnet/` and `calibnet/`, with the history of every record commit since the start (split from `main` in
December 2026). Only the `read` job pushes to it, so merges to `main` never collide with a run. `main` still tracks
`site/data/` as a frozen copy of the record up to the move; it is no longer updated there.

- Both jobs check out `main` and then `data` into `site/data/`, where the scripts read and write the record (`dataDir`
  in each `config/*.json`).
- The page fetches the record from `data` when it opens; the copy bundled into the site image is its fallback.
- To run the scripts or serve the page locally with the current record: `git fetch origin data` and
  `git archive origin/data | tar -x -C site/data`, then `npm run read` or `npm run page`. Don't commit the refreshed
  `site/data/` to `main`, and don't push local runs to `data`: the next `read` run would start from them.

## Sending wallets

Each network has one f1 sender account that pays gas for the crank and the Claim
(`"sender (watchtower backup)"` in `config/<network>.json`). Claim is permissionless and pays the wallets in f02's map,
so the sender only ever spends gas.

- Keys: `SENDER_KEY_MAINNET` and `SENDER_KEY_CALIBRATION`, secrets of the `production` environment, which is limited to
  `main`.
- While the config holds a placeholder, the secret is missing or the sender has no FIL, the crank and Claim steps are
  dry runs and log why.
- To create a sender, or replace one: move the old account's FIL somewhere safe first, then run
  `node bin/newkey.js mainnet` (or `calibration`; add `--overwrite` to replace) in your own terminal. It sets the secret,
  copies the key to the clipboard for 1Password and prints only the address. Put the address in the config under
  `"sender (watchtower backup)"`, merge, and send FIL to it.
- The reader records each configured wallet's balance when it changes; the page shows them.

## Alerts

- **Slack**: the reader posts one message per run that found something new on mainnet (calibnet is off), plus a notice
  when a run starts late. Webhook: the `SLACK_WEBHOOK` repository secret. Without it nothing is posted, and a failed
  post never fails the run.
- **Email**: [`alerts-service/`](alerts-service/README.md), when the variable `ALERT_SERVICE_URL` and the secret
  `ALERT_SERVICE_TOKEN` are set (on the repository for the read job, and on the `production` environment for the backup
  job). `bin/watch.js` sends a heartbeat each run, so a watchtower that goes quiet is an email too.

## The page

https://watchtower.fidl.tech serves [`site/`](site/) from the site Docker image (`Dockerfile`, `docker/serve-site.py`),
built on release and deployed by the deploy workflows. It fetches the record from `data` when it opens, so new data
needs no release; only changes to the page itself do.
