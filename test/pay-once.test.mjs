import assert from "node:assert/strict";
import { test } from "node:test";
import { LOST_ANSWERS, startLab } from "../lab.mjs";
import { AlreadyPaid, createPayOnce, PaymentUnresolved } from "../pay-once.mjs";

const wait = ms => new Promise(done => setTimeout(done, ms));
async function withLab(fault, body) {
  const lab = await startLab(fault);
  try { await body(lab); } finally { lab.close(); }
}

for (const { name, fault, timeoutMs } of LOST_ANSWERS) {
  test(`${name}: three attempts, one payment`, () => withLab(fault, async lab => {
    const pay = createPayOnce({ client: lab.newClient() });
    await assert.rejects(pay("a", lab.url, timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}), PaymentUnresolved);
    await wait(700);
    await assert.rejects(pay("a", lab.url), PaymentUnresolved);
    await assert.rejects(pay("a", lab.url), PaymentUnresolved);
    assert.deepEqual(lab.counts(), { settled: 1, signatures: 1, paidRequests: 3 });
  }));
}

test("a normal purchase is delivered, and the same id can't pay again", () => withLab({}, async lab => {
  const pay = createPayOnce({ client: lab.newClient() });
  assert.equal(await (await pay("a", lab.url)).text(), "result");
  await assert.rejects(pay("a", lab.url), AlreadyPaid);
  assert.deepEqual(lab.counts(), { settled: 1, signatures: 1, paidRequests: 1 });
}));

test("two purchase ids are two payments", () => withLab({}, async lab => {
  const pay = createPayOnce({ client: lab.newClient() });
  await pay("a", lab.url);
  await pay("b", lab.url);
  assert.equal(lab.counts().settled, 2);
}));

test("a payment refused before settlement goes through on the retry with the same signature", () => withLab({ shortOfFunds: true }, async lab => {
  const pay = createPayOnce({ client: lab.newClient() });
  await assert.rejects(pay("a", lab.url), PaymentUnresolved);
  assert.equal(await (await pay("a", lab.url)).text(), "result");
  assert.deepEqual(lab.counts(), { settled: 1, signatures: 1, paidRequests: 2 });
}));

test("two calls at the same moment with one id make one payment", () => withLab({}, async lab => {
  const pay = createPayOnce({ client: lab.newClient() });
  const results = await Promise.allSettled([pay("a", lab.url), pay("a", lab.url)]);
  assert.deepEqual(results.map(r => r.status), ["fulfilled", "rejected"]);
  assert.ok(results[1].reason instanceof AlreadyPaid);
  assert.equal(lab.counts().signatures, 1);
}));

test("after a restart the saved payment is sent again, not a new one", () => withLab({ gateway: "drop" }, async lab => {
  const disk = new Map();
  const store = { get: async id => disk.has(id) ? JSON.parse(disk.get(id)) : undefined, set: async (id, r) => { disk.set(id, JSON.stringify(r)); }, delete: async id => { disk.delete(id); } };
  await assert.rejects(createPayOnce({ client: lab.newClient(), store })("a", lab.url), PaymentUnresolved);
  await assert.rejects(createPayOnce({ client: lab.newClient(), store })("a", lab.url), PaymentUnresolved);
  assert.deepEqual(lab.counts(), { settled: 1, signatures: 1, paidRequests: 2 });
}));

test("nothing is sent if the signed payment can't be saved", () => withLab({}, async lab => {
  const store = { get: () => undefined, set: () => { throw new Error("disk full"); }, delete: () => {} };
  await assert.rejects(createPayOnce({ client: lab.newClient(), store })("a", lab.url), /disk full/);
  assert.deepEqual(lab.counts(), { settled: 0, signatures: 1, paidRequests: 0 });
}));

test("a purchase id can't be reused for another request", () => withLab({ gateway: "drop" }, async lab => {
  const pay = createPayOnce({ client: lab.newClient() });
  await assert.rejects(pay("a", lab.url), PaymentUnresolved);
  await assert.rejects(pay("a", lab.url + "?other=1"), /different request/);
  assert.equal(lab.counts().paidRequests, 1);
}));

const later = { offset: 0, now: () => Date.now() / 1000 + later.offset };
async function expire(lab, options, body) {
  later.offset = 0;
  const pay = createPayOnce({ client: lab.newClient(), now: later.now, ...options });
  await assert.rejects(pay("a", lab.url), PaymentUnresolved);
  later.offset = 24 * 3600;
  await body(pay);
}

test("expired and unused on chain: a new payment is allowed", () => withLab({ settle: "nothing" }, lab =>
  expire(lab, { isNonceUsed: async p => lab.isSettled(p.nonce) }, async pay => {
    assert.equal(await (await pay("a", lab.url)).text(), "result");
    assert.deepEqual(lab.counts(), { settled: 1, signatures: 2, paidRequests: 2 });
  })));

test("expired but used on chain: no new payment", () => withLab({ gateway: "drop" }, lab =>
  expire(lab, { isNonceUsed: async p => lab.isSettled(p.nonce) }, async pay => {
    await assert.rejects(pay("a", lab.url), AlreadyPaid);
    await assert.rejects(pay("a", lab.url), AlreadyPaid);
    assert.deepEqual(lab.counts(), { settled: 1, signatures: 1, paidRequests: 1 });
  })));

test("expired and the chain can't be asked: no new payment", () => withLab({ gateway: "drop" }, async lab => {
  await expire(lab, {}, pay => assert.rejects(pay("a", lab.url), PaymentUnresolved));
  assert.equal(lab.counts().signatures, 1);
}));

test("expired and the lookup fails: no new payment", () => withLab({ gateway: "drop" }, async lab => {
  await expire(lab, { isNonceUsed: async () => { throw new Error("rpc down"); } }, pay => assert.rejects(pay("a", lab.url), /rpc down/));
  assert.equal(lab.counts().signatures, 1);
}));
