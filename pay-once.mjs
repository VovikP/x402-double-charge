// One purchase id, at most one signed payment.
// Works with x402 v2, scheme "exact", on EVM chains where the client signs an EIP-3009 authorization (USDC does).
import { x402HTTPClient } from "@x402/fetch";

/** The payment was signed and sent, but nobody has confirmed the result. Call again with the same id; don't start a new purchase. */
export class PaymentUnresolved extends Error {
  constructor(message, payment, options) {
    super(`${message} (network ${payment.network}, payer ${payment.payer}, nonce ${payment.nonce})`, options);
    this.name = "PaymentUnresolved";
    this.payment = payment;
    this.response = options?.response;
  }
}

/** This purchase id has already been paid for, so it can't pay again. */
export class AlreadyPaid extends Error {
  constructor(message, payment) {
    super(message);
    this.name = "AlreadyPaid";
    this.payment = payment;
  }
}

/**
 * @param client       an x402Client with your schemes registered
 * @param store        async or sync get(id), set(id, record), delete(id). Use a database if your process can restart.
 * @param isNonceUsed  async (payment) => boolean, asked only after the authorization has expired. See nonce-lookup.mjs.
 * @param marginSeconds extra wait after expiry, for clock differences and slow RPC nodes
 */
export function createPayOnce({ client, store = new Map(), isNonceUsed, fetch = globalThis.fetch, marginSeconds = 120, now = () => Date.now() / 1000 }) {
  const http = new x402HTTPClient(client);
  const queue = new Map();

  async function send(id, record, url, init) {
    const headers = new Headers(init.headers);
    for (const [name, value] of Object.entries(record.headers)) headers.set(name, value);
    let response;
    try {
      response = await fetch(url, { ...init, headers });
    } catch (cause) {
      throw new PaymentUnresolved("No answer after the payment was sent", record.payment, { cause });
    }
    if (!response.ok) {
      throw new PaymentUnresolved(`HTTP ${response.status} after the payment was sent`, record.payment, { response });
    }
    await store.set(id, { ...record, state: "paid" });
    return response;
  }

  async function run(id, url, init) {
    if (init.body != null && typeof init.body !== "string") throw new TypeError("body must be a string, so that a retry sends the same request");
    const target = JSON.stringify([(init.method ?? "GET").toUpperCase(), String(url), init.body ?? null]);
    const saved = await store.get(id);

    if (saved) {
      if (saved.target !== target) throw new Error(`Purchase id "${id}" belongs to a different request`);
      if (saved.state === "paid") throw new AlreadyPaid(`Purchase "${id}" is already paid`, saved.payment);
      if (now() <= saved.payment.validBefore + marginSeconds) return send(id, saved, url, init);

      // The old authorization can't settle any more. Only the chain knows whether it did before it expired.
      if (!isNonceUsed) throw new PaymentUnresolved("The authorization expired and there is no way to look it up", saved.payment);
      if (await isNonceUsed(saved.payment)) {
        await store.set(id, { ...saved, state: "paid" });
        throw new AlreadyPaid(`Purchase "${id}" was paid, but the result never arrived. Ask the seller.`, saved.payment);
      }
      await store.delete(id);
    }

    const quote = await fetch(url, init);
    if (quote.status !== 402) return quote;
    const text = await quote.text();
    let body;
    try { body = JSON.parse(text); } catch { /* v2 puts the terms in a header */ }
    const required = http.getPaymentRequiredResponse(name => quote.headers.get(name), body);
    const payload = await client.createPaymentPayload(required);
    const auth = payload.payload?.authorization;
    if (payload.x402Version !== 2 || !auth?.nonce) throw new Error("Only x402 v2 payments with an EIP-3009 authorization are supported");

    const record = {
      state: "signed",
      target,
      headers: http.encodePaymentSignatureHeader(payload),
      payment: {
        network: payload.accepted.network,
        asset: payload.accepted.asset,
        payer: auth.from,
        payTo: auth.to,
        amount: String(auth.value),
        nonce: auth.nonce,
        validBefore: Number(auth.validBefore),
      },
    };
    await store.set(id, record); // before sending: if this fails, no payment leaves
    return send(id, record, url, init);
  }

  // Calls with the same id wait for each other, so two of them can't both sign.
  return function payOnce(id, url, init = {}) {
    const previous = queue.get(id) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(() => run(id, url, init));
    queue.set(id, current);
    const clean = () => { if (queue.get(id) === current) queue.delete(id); };
    current.then(clean, clean);
    return current;
  };
}
