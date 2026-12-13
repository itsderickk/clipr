/**
 * End-to-end test of the Solana escrow rail on devnet, against a running
 * instance configured for devnet (SOLANA_RPC_URL, SOLANA_CLUSTER=devnet,
 * SOLANA_USDC_MINT=<devnet mint>, its own ESCROW_MASTER_SEED and database).
 *
 * The funder wallet (Solana CLI keypair JSON, needs ~0.1 SOL and a few devnet
 * USDC) plays the creator: it signs in, creates a campaign, sends USDC to the
 * campaign's escrow wallet and gets the unspent balance refunded. A fresh
 * wallet plays the clipper and is paid on chain.
 *
 *   DATABASE_URL=... BASE=http://127.0.0.1:3100 FUNDER_KEYPAIR=./funder.json \
 *     SOLANA_RPC_URL=https://api.devnet.solana.com \
 *     SOLANA_USDC_MINT=4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU \
 *     node scripts/e2e-devnet.mjs
 */
import { readFileSync } from 'fs';
import { createPrivateKey, sign } from 'crypto';
import pg from 'pg';
import {
  Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction,
} from '@solana/web3.js';
import {
  createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync,
} from '@solana/spl-token';

const BASE = process.env.BASE || 'http://127.0.0.1:3100';
const RPC = process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com';
const MINT = new PublicKey(process.env.SOLANA_USDC_MINT || '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const DEPOSIT_USDC = Number(process.env.DEPOSIT_USDC || 3);
const conn = new Connection(RPC, 'confirmed');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const explorer = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const txs = [];
let passed = 0;

const assert = (cond, msg, extra) => {
  if (!cond) { console.error('FAIL -', msg, extra !== undefined ? JSON.stringify(extra) : ''); process.exit(1); }
  passed++; console.log('ok   -', msg);
};
const note = (label, sig) => { txs.push([label, sig]); console.log(`     ${label}: ${explorer(sig)}`); };

const funder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.FUNDER_KEYPAIR, 'utf8'))));
const clipperKp = Keypair.generate();

const ata = (owner) => getAssociatedTokenAddressSync(MINT, owner, true);
async function usdcUnits(owner) {
  try { return BigInt((await conn.getTokenAccountBalance(ata(owner))).value.amount); } catch { return 0n; }
}

const cookieOf = (res, name) => (res.headers.getSetCookie?.() || []).find((c) => c.startsWith(`${name}=`))?.split(';')[0];

async function signIn(kp, name) {
  const address = kp.publicKey.toBase58();
  let res = await fetch(`${BASE}/api/auth/nonce?address=${address}`);
  const { message } = await res.json();
  // ed25519 private key from the keypair's 32-byte seed (PKCS#8 DER prefix + seed).
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(kp.secretKey.slice(0, 32))]),
    format: 'der', type: 'pkcs8',
  });
  const sig = sign(null, Buffer.from(message, 'utf8'), key);
  res = await fetch(`${BASE}/api/auth/wallet`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookieOf(res, 'clipr_siws') },
    body: JSON.stringify({ address, signature: Buffer.from(sig).toString('base64') }),
  });
  const data = await res.json();
  if (name) await pool.query('update users set username = $1 where id = $2', [name, data.user?.id]);
  return { id: data.user?.id, wallet: address, cookie: cookieOf(res, 'cuts_session'), status: res.status };
}

async function call(u, path, { method = 'GET', body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(u ? { cookie: u.cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

/* ---------------- sign-in ---------------- */

console.log(`funder ${funder.publicKey.toBase58()}  clipper ${clipperKp.publicKey.toBase58()}`);
const funderUnitsBefore = await usdcUnits(funder.publicKey);
assert(funderUnitsBefore >= BigInt(DEPOSIT_USDC * 1e6), `funder holds ≥ ${DEPOSIT_USDC} devnet USDC`, String(funderUnitsBefore));

const creator = await signIn(funder, 'devnet-creator');
const clipper = await signIn(clipperKp, 'devnet-clipper');
const admin = await signIn(Keypair.generate(), 'devnet-admin');
await pool.query('update users set is_admin = true where id = $1', [admin.id]);
assert(creator.status === 200 && clipper.status === 200 && admin.status === 200, 'creator, clipper and admin sign in with wallet signatures');

/* ---------------- fee payer ---------------- */

let r = await call(admin, '/api/admin/escrow');
assert(r.status === 200 && r.data.rail === 'solana' && r.data.feePayer?.address, 'admin sees the solana rail and its fee payer', r.data);
const feePayer = new PublicKey(r.data.feePayer.address);
if ((r.data.feePayer.lamports ?? 0) < 0.05 * LAMPORTS_PER_SOL) {
  const sig = await sendAndConfirmTransaction(conn, new Transaction().add(
    SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: feePayer, lamports: 0.1 * LAMPORTS_PER_SOL })), [funder]);
  note('fee payer topped up with 0.1 SOL', sig);
}
r = await call(admin, '/api/admin/escrow');
assert(r.data.feePayer.lamports >= 0.05 * LAMPORTS_PER_SOL, 'fee payer has SOL for fees and rent');

/* ---------------- campaign + escrow ---------------- */

r = await call(creator, '/api/campaigns', {
  method: 'POST',
  body: {
    title: 'Devnet E2E campaign', description: 'On-chain escrow test on Solana devnet.', platforms: ['youtube'],
    ratePerThousand: '1.00', minViews: 100, maxPayout: '2',
  },
});
assert(r.status === 201, 'creator creates a campaign', r.data);
const camp = r.data.campaign;

r = await call(creator, `/api/campaigns/${camp.id}/fund`, { method: 'POST' });
assert(r.status === 200 && r.data.wallet?.rail === 'solana' && r.data.wallet?.address, 'creator opens a solana escrow wallet', r.data);
const escrowOwner = new PublicKey(r.data.wallet.address);
console.log(`     escrow wallet: https://explorer.solana.com/address/${escrowOwner.toBase58()}?cluster=devnet`);
assert(!(await call(creator, `/api/campaigns/${camp.id}/escrow`)).data.entries?.length, 'no credit before any deposit');

{
  const units = BigInt(DEPOSIT_USDC * 1e6);
  const tx = new Transaction().add(
    createAssociatedTokenAccountIdempotentInstruction(funder.publicKey, ata(escrowOwner), escrowOwner, MINT),
    createTransferCheckedInstruction(ata(funder.publicKey), MINT, ata(escrowOwner), funder.publicKey, units, 6),
  );
  const sig = await sendAndConfirmTransaction(conn, tx, [funder], { commitment: 'finalized' });
  note(`creator deposits ${DEPOSIT_USDC} USDC into escrow`, sig);
}

// Sync reads finalized signatures; give the RPC index a moment.
let credited = 0;
for (let i = 0; i < 12 && !credited; i++) {
  r = await call(creator, `/api/campaigns/${camp.id}/escrow/sync`, { method: 'POST' });
  if (r.status !== 200) { console.log('     sync:', r.status, r.data.error); await sleep(5000); continue; }
  credited = Array.isArray(r.data.credited) ? r.data.credited.length : Number(r.data.credited || 0);
  if (!credited) await sleep(5000);
}
assert(credited >= 1, 'sync credits the on-chain deposit', r.data);
assert(r.data.campaign.budgetCents === DEPOSIT_USDC * 100 && r.data.campaign.status === 'ACTIVE', `budget = $${DEPOSIT_USDC} and campaign is active`, r.data.campaign);
r = await call(creator, `/api/campaigns/${camp.id}/escrow/sync`, { method: 'POST' });
assert(r.status === 200 && r.data.campaign.budgetCents === DEPOSIT_USDC * 100, 're-sync does not credit twice', r.data);

/* ---------------- clip + payout ---------------- */

r = await call(clipper, `/api/campaigns/${camp.id}/submissions`, {
  method: 'POST', body: { url: `https://youtube.com/shorts/devnet${Date.now()}`, platform: 'youtube' },
});
assert(r.status === 201, 'clipper submits a clip', r.data);
const sub = r.data.submission;

r = await call(creator, `/api/submissions/${sub.id}`, { method: 'PATCH', body: { status: 'APPROVED', views: 1500 } });
assert(r.status === 200 && r.data.submission.earnedCents === 150, '1,500 views × $1.00/1K = $1.50', r.data);

const clipperBefore = await usdcUnits(clipperKp.publicKey);
r = await call(creator, `/api/submissions/${sub.id}/pay`, { method: 'POST' });
assert(r.status === 200 && r.data.payout?.amountCents === 150, 'creator pays out $1.50', r.data);
assert(r.data.payout.status === 'confirmed', 'payout confirmed on chain', r.data.payout);
note('payout $1.50 to clipper', r.data.payout.transferId);
const clipperAfter = await usdcUnits(clipperKp.publicKey);
assert(clipperAfter - clipperBefore === 1_500_000n, 'clipper wallet received 1.50 USDC on chain', String(clipperAfter - clipperBefore));

r = await call(creator, `/api/submissions/${sub.id}/pay`, { method: 'POST' });
assert(r.status === 400, 'paying again is refused: nothing owed');

/* ---------------- refund ---------------- */

const funderBeforeRefund = await usdcUnits(funder.publicKey);
r = await call(creator, `/api/campaigns/${camp.id}/withdraw`, { method: 'POST' });
const refundCents = DEPOSIT_USDC * 100 - 150;
assert(r.status === 200 && r.data.amountCents === refundCents, `creator withdraws the $${(refundCents / 100).toFixed(2)} left`, r.data);
assert(r.data.entry?.status === 'confirmed', 'refund confirmed on chain', r.data.entry);
note('refund to creator', r.data.entry.externalRef);
const funderAfterRefund = await usdcUnits(funder.publicKey);
assert(funderAfterRefund - funderBeforeRefund === BigInt(refundCents) * 10_000n, 'creator wallet received the refund on chain');
assert((await usdcUnits(escrowOwner)) === 0n, 'escrow wallet is empty on chain');

/* ---------------- audit ---------------- */

r = await call(null, `/api/campaigns/${camp.id}/escrow`);
assert(r.status === 200 && r.data.entries.length === 3, 'public ledger lists deposit, payout and refund', r.data);
assert(r.data.entries.every((e) => e.status === 'confirmed'), 'every ledger entry is confirmed', r.data.entries);
assert(r.data.balance.availableCents === 0, 'public balance is zero', r.data.balance);
r = await call(admin, '/api/admin/escrow');
assert(r.data.pending.length === 0, 'nothing left pending for the admin');

await pool.end();
console.log(`\n${passed} checks passed\n\nTransactions:`);
for (const [label, sig] of txs) console.log(`- ${label}: ${explorer(sig)}`);
