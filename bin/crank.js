#!/usr/bin/env node
// Backup cranker: sends the two permissionless Solstice calls when they are due and nobody else sent them.
//   submitShares(q)       on the SRA, for the latest bound quarter q while lastSubmittedQuarter < q
//   quarterlyGateCheck()  on the SWA, once quarter lastCheckedQuarter + 1 is bound and steps < 8
// Each call is simulated first (Filecoin.StateCall); a call that would revert is never sent, so a run with nothing due
// costs nothing. Backup, not a race: a call is sent only once its quarter has been bound for crankDelayEpochs (30
// minutes on calibnet, one day on mainnet), which leaves the primary cranker (fidlabs/solstice-cranker) time to act
// first. The delay is measured from the binding epoch, which is a pure function of the chain and the config, so nothing
// has to be remembered between runs: a run that cannot save state can never reset the clock and keep the backup from
// firing. Quarter numbers are FIP-0118's, as the SRA's call arguments (lib/chain.js).
// The sender is the network's one f1 account (lib/sender.js), the same one that sends the f02 Claim: each call goes out
// as a native InvokeEVM message to the contract (an f1 cannot sign an Ethereum transaction), at most crankMaxFeeFil per
// message. Without SENDER_KEY, with a placeholder in the config, or while the sender has no FIL, the run is a dry run.
// --now skips the delay (for a manual test: the call is sent as soon as its simulation passes). Exit 1 when something
// failed.
import { readFileSync } from 'node:fs'
import { createPublicClient, http, encodeFunctionData } from 'viem'
import { RPC } from 'iso-filecoin/rpc'
import { from as fromAddress } from 'iso-filecoin/address'
import { abi, decodeRevert } from '../lib/evm.js'
import { makeRpc, dueCalls } from '../lib/chain.js'
import { alert } from '../lib/notify.js'
import {
  prepareSender,
  isoNetwork,
  INVOKE_EVM,
  invokeEvmParams,
  evmReturnHex,
  lotusMessage,
  prepareMessage,
  maxFee,
  pushPrepared,
  pendingCount,
  waitForMessage,
} from '../lib/sender.js'

const cfg = JSON.parse(readFileSync(process.argv[2] ?? 'config/calibnet.json', 'utf8'))
const DELAY = process.argv.includes('--now') ? 0 : (cfg.crankDelayEpochs ?? 60) // 60 = 30 minutes at 30 s per epoch
// The most one message may cost (gas limit x fee cap). Gas comes from the endpoint; without a ceiling a broken or
// hostile endpoint could spend the whole wallet on one call.
const MAX_FEE = BigInt(Math.round(Number(cfg.crankMaxFeeFil ?? 0.1) * 1e6)) * 10n ** 12n
const LAND_TIMEOUT_MS = 480_000
const fil = (atto) => (Number(atto / 10n ** 12n) / 1e6).toFixed(6)
const pub = createPublicClient({ transport: http(cfg.rpcUrl) })
const rpc = makeRpc(cfg.rpcUrl)

// Refuse an endpoint on another chain: the SRA and SWA have the same addresses on calibnet and mainnet.
const reported = await pub.getChainId()
if (reported !== cfg.chainId)
  throw new Error(`the endpoint reports chain ${reported}, but ${cfg.network} is chain ${cfg.chainId}`)

const sender = await prepareSender(cfg, rpc)
const { why, simFrom } = sender
const head = Number(await pub.getBlockNumber())
const word = async (address, slot) => BigInt(await pub.getStorageAt({ address, slot }))
// SRA: SraStorageQuarter at QUARTER_SLOT, lastSubmittedQuarter in the low 8 bytes (SraStorage.sol).
const lastSubmitted = Number(
  (await word(cfg.sra, '0x347e624280399e1e720d839edbd7cd00c80c69bf34cd8ee59e27f691732af300')) & 0xffffffffffffffffn,
)
// SWA: GateParamsInfo at GATE_PARAMS_SLOT: lastCheckedQuarter, then target.base, target.stepRatio, steps (GateParams.sol).
const GATE = 0xf9abab00248d945495524c8caf6be2b837274c1becd1964fb3775f62fd6e4600n
const lastChecked = Number((await word(cfg.swa, '0x' + GATE.toString(16))) & 0xffffffffffffffffn)
const steps = Number((await word(cfg.swa, '0x' + (GATE + 3n).toString(16))) & 0xffffffffffffffffn)
const { quarter: q, latestBound, due: calls } = dueCalls(cfg, { head, lastSubmitted, lastChecked, steps })
console.log(
  `${cfg.network} epoch ${head} (quarter ${q || 'before activation'}) · latest bound ${latestBound ?? '-'} · lastSubmittedQuarter ${lastSubmitted} · gate lastCheckedQuarter ${lastChecked}, steps ${steps} · ${why || 'sender ' + sender.address}`,
)
const due = calls.map((c) => ({ ...c, to: c.name === 'submitShares' ? cfg.sra : cfg.swa }))
if (!due.length) console.log('nothing due')

const iso = new RPC({ api: cfg.rpcUrl, network: isoNetwork(cfg) })
const failures = []
for (const call of due) {
  try {
    // The exact message that would be sent, run against the current state: a revert comes back as exit code 33 with
    // the revert data as the return, decoded with the contracts' ABI.
    const message = {
      to: fromAddress(call.to, isoNetwork(cfg)).toString(),
      method: INVOKE_EVM,
      params: invokeEvmParams(encodeFunctionData({ abi, functionName: call.name, args: call.args })),
    }
    const { MsgRct } = await rpc('Filecoin.StateCall', [lotusMessage({ ...message, from: simFrom }), null])
    if (MsgRct.ExitCode !== 0) {
      const reason = MsgRct.ExitCode === 33 ? decodeRevert(evmReturnHex(MsgRct.Return)) : `exit code ${MsgRct.ExitCode}`
      console.log(`${call.key}: not possible now (${reason})`)
      continue
    }
    const waited = head - call.since
    if (waited < DELAY) {
      console.log(
        `${call.key}: possible since epoch ${call.since}, waiting for the primary cranker (${DELAY - waited} epochs left)`,
      )
      continue
    }
    if (why) {
      console.log(`${call.key}: would send now (dry run)`)
      continue
    }

    // One sender for crank and Claim: never stack a message on one of ours that has not landed yet.
    const pending = await pendingCount(rpc, sender.address)
    if (pending > 0) {
      console.log(`${call.key}: ${sender.address} has ${pending} message(s) pending; the next run tries again`)
      continue
    }
    const m = await prepareMessage(iso, sender.account, message)
    const fee = maxFee(m)
    if (fee > MAX_FEE) {
      const msg = `held back: could cost up to ${fil(fee)} FIL, above the ${fil(MAX_FEE)} FIL cap (crankMaxFeeFil); the next run tries again`
      console.log(`${call.key}: ${msg}`)
      await alert({ severity: 'warn', title: `backup cranker: ${call.key} held back by the fee cap`, text: msg }, cfg)
      continue
    }
    const cid = await pushPrepared(iso, sender.account, m)
    console.log(`${call.key}: sent ${cid}, max fee ${fil(fee)} FIL`)
    const landed = await waitForMessage(rpc, cid, LAND_TIMEOUT_MS)
    if (!landed) {
      const msg = `${cid} not on chain after ${LAND_TIMEOUT_MS / 60000} minutes; the next run checks again and sends nothing on top of it`
      console.log(`${call.key}: ${msg}`)
      await alert({ severity: 'warn', title: `backup cranker: ${call.key} not landed yet`, text: msg }, cfg)
      continue
    }
    const { ExitCode, Return } = landed.receipt
    if (ExitCode !== 0)
      throw new Error(
        `${cid} failed on chain at epoch ${landed.height} after a passing simulation: exit code ${ExitCode}${ExitCode === 33 ? ' ' + decodeRevert(evmReturnHex(Return)) : ''}`,
      )
    console.log(`${call.key}: success at epoch ${landed.height}`)
    await alert(
      {
        severity: 'warn',
        title: `backup cranker sent ${call.key}`,
        text: `the primary cranker had not sent it ${DELAY} epochs after binding · ${cid}`,
      },
      cfg,
    )
  } catch (err) {
    failures.push(call.key)
    console.error(`${call.key}: FAILED ${err.shortMessage ?? err.message}`)
    await alert(
      {
        severity: 'critical',
        title: `backup cranker: ${call.key} failed`,
        text: String(err.shortMessage ?? err.message).slice(0, 300),
      },
      cfg,
    )
  }
}
if (failures.length) process.exitCode = 1
