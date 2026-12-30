# Does your x402 agent pay twice?

An agent pays for something and the answer gets lost. Did the payment go through? If the agent simply tries again, the standard x402 client signs a new payment, and the seller can collect both.

This repository shows when that happens and has a small wrapper that pays only once.

```bash
npm ci
npm run demo
```

You need Node 22 or newer. Everything runs on your machine: a real `@x402/express` seller and a stand-in for the facilitator. No wallet, no chain, no money.

## Results with x402 2.35.0

The buyer's app retries once after a failure. Each cell shows how many payments were settled and whether the buyer got the result.

| Case | Standard client | `payOnce` |
|---|---|---|
| Nothing goes wrong | 1, yes | 1, yes |
| Payment refused before settlement, then retried | 1, yes | 1, yes |
| Two separate purchases | 2, yes | 2, yes |
| Buyer times out, seller settles a moment later | **2**, yes | 1, no |
| Connection drops after settlement | **2**, yes | 1, no |
| Gateway answers 504 after settlement | **2**, yes | 1, no |
| Facilitator settles, its reply to the seller is lost | **2**, yes | 1, no |
| Facilitator settles but still reports `settlement_pending` | **2**, yes | 1, no |

In the last five cases `payOnce` protects the money but doesn't get you the result. The seller has been paid and has to deliver. You get an error with the payment's nonce, which the seller can look up on chain.

It happens with real sellers too. In [a test on Base mainnet](https://github.com/x402-foundation/x402/issues/4367#issuecomment-8014010993), a buyer dropped the connection after two seconds and retried with a new signature. Three first calls were really cut off, and two of those ended up paid twice.

## Use it

Copy `pay-once.mjs`, and `nonce-lookup.mjs` if you want the check on chain.

```js
import { x402Client } from "@x402/fetch";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import { createPayOnce, PaymentUnresolved } from "./pay-once.mjs";
import { createNonceLookup } from "./nonce-lookup.mjs";

const client = new x402Client();
registerExactEvmScheme(client, { signer: privateKeyToAccount(process.env.BUYER_KEY) });

const payOnce = createPayOnce({
  client,
  store: myDatabaseStore, // get(id), set(id, record), delete(id)
  isNonceUsed: createNonceLookup({ "eip155:8453": process.env.BASE_RPC_URL }),
});

try {
  const response = await payOnce("order-1042", "https://seller.example/report");
} catch (error) {
  if (!(error instanceof PaymentUnresolved)) throw error;
  // Try again later with the same id. Don't start a new purchase.
}
```

The first argument is the id of the purchase. Choose it before the first attempt and keep it for every retry. If a language model decides when to retry, set the id in your code, not in the prompt.

## How it works

1. It saves the signed payment before sending it.
2. A retry with the same id sends the same signed payment again. The token contract accepts each nonce once, so it can't be charged twice.
3. Once that payment has expired, it asks the chain whether the nonce was used. If it was, the purchase counts as paid. If it wasn't, a new payment is allowed.
4. If it can't find out, it doesn't pay.

Without a `store`, records live in memory and a restart loses them. The saved record contains a signed payment, so keep it as private as an order.

## Limits

- It covers x402 v2 with the `exact` scheme on EVM chains, for tokens that use EIP-3009, such as USDC. Other payments are refused before anything is sent.
- Calls with the same id wait for each other inside one process. If you run several, take a lock in your database.
- It pays the price the seller asks. Set your spending limits in the x402 client.
- The demo shows how the software behaves, not how often this happens. The chain lookup was tried by hand on Base mainnet, reading only. The wrapper has not been used with real money.

## If you sell through x402

Offer the [`payment-identifier`](https://github.com/x402-foundation/x402/blob/main/docs/extensions/payment-identifier.mdx) extension, so a buyer who retries gets the saved result instead of an error. Don't use the payment's nonce as the key for saved results: it's public on chain, so anyone could ask for what somebody else bought.

## Background

The x402 project knows about this. [#3438](https://github.com/x402-foundation/x402/issues/3438) describes the cause, and [#4094](https://github.com/x402-foundation/x402/pull/4094) proposes a fix in the client itself. If that is merged, you may not need this wrapper.

Run the tests with `npm test`.

Want your own integration checked for lost, late and repeated answers? [Open an issue](https://github.com/VovikP/x402-double-charge/issues).

MIT licensed. Built with Claude Code by Volodymyr Postnov.
