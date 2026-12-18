# Vortex SDK

A stateless SDK that abstracts Vortex's API and ephemeral key handling for cross-chain ramp operations.

## Environment Support

The package publishes conditional ESM builds for Node.js and modern browsers.

## Installation

```bash
npm install @vortexfi/sdk
```

## Node.js Quick Start

This server-side example uses a secret credential. Browser code must use the Bearer-token example under [Browser authentication](#browser-authentication) instead; the browser build rejects `secretKey` configuration.

```typescript
import { VortexSdk, FiatToken, EvmToken, Networks, RampDirection } from "@vortexfi/sdk";
import type { VortexSdkConfig } from "@vortexfi/sdk";

const config: VortexSdkConfig = {
  apiBaseUrl: "http://localhost:3000",
  secretKey: process.env.VORTEX_SECRET_KEY
};

const sdk = new VortexSdk(config);

const quoteRequest = {
  from: "pix" as const,
  inputAmount: "150000",
  inputCurrency: FiatToken.BRL,
  outputCurrency: EvmToken.USDC,
  rampType: RampDirection.BUY,
  to: Networks.Polygon,
};

const quote = await sdk.createQuote(quoteRequest);

const brlOnrampData = {
  destinationAddress: "0x1234567890123456789012345678901234567890",
  taxId: "123.456.789-00"
};

const { rampProcess } = await sdk.registerRamp(quote, brlOnrampData);

// Make the FIAT payment.
// The sdk will provide the information to make the payment.
const { depositQrCode } = rampProcess;
console.log("Please do the pix transfer using the following code: ", depositQrCode);

// Once the payment is done, start the ramp.
const startedRamp = await sdk.startRamp(rampProcess.id);
```

### Bank-transfer (USD / MXN / COP / ARS) onramp

```typescript
import { VortexSdk, FiatToken, EvmToken, EPaymentMethod, Networks, RampDirection } from "@vortexfi/sdk";

const sdk = new VortexSdk({
  apiBaseUrl: "http://localhost:3000",
  publicKey: process.env.VORTEX_PUBLIC_KEY,
  secretKey: process.env.VORTEX_SECRET_KEY
});

const quote = await sdk.createQuote({
  from: EPaymentMethod.ACH, // USD and COP settle via ACH; MXN uses EPaymentMethod.SPEI
  inputAmount: "100",
  inputCurrency: FiatToken.COP,
  network: Networks.Polygon,
  outputCurrency: EvmToken.USDC,
  rampType: RampDirection.BUY,
  to: Networks.Polygon
});

const { rampProcess } = await sdk.registerRamp(quote, {
  destinationAddress: "0x1234567890123456789012345678901234567890",
  walletAddress: "0x1234567890123456789012345678901234567890"
  // fiatAccountId is optional for onramp.
});

// Fiat payment instructions arrive with the registered ramp; startRamp does not repeat them.
console.log("Pay via:", rampProcess.achPaymentData);

// Start after the user initiates the bank transfer.
const startedRamp = await sdk.startRamp(rampProcess.id);
```

Quotes can be requested without any key (anonymous rate discovery). Registering through the SDK requires either a `secretKey` or an `accessTokenProvider` to resolve to an onboarded user. A secret can be a user-scoped key or a partner key delegated to the user; a `publicKey` or partner-only secret key is insufficient. The same user must have completed KYC for the country, so registration resolves to that user's verified payment profile automatically.

Use `sdk.getRampInfo()` to read the credential-bound, sanitized KYC and buy/sell availability by country. It accepts either configured key and returns no identifiers, limits, or personal data.

> The SDK cannot mint keys or run KYC. Onboard the user through the Vortex app or Widget first, then use their `sk_*` key server-side or renewable Supabase session in a browser.

### Browser authentication

Do not expose an `sk_*` key in browser code. Supply an async provider that reads the current Supabase session instead:

```typescript
const sdk = new VortexSdk({
  apiBaseUrl: "https://api.vortexfinance.co",
  accessTokenProvider: async () => {
    const { data } = await supabase.auth.getSession();
    return data.session?.access_token;
  }
});
```

The provider is awaited before every API request, so tokens refreshed after SDK construction are used automatically. If both `secretKey` and `accessTokenProvider` are configured, the secret key takes precedence and the provider is not called. A configured `publicKey` continues to be sent for attribution with either authentication mechanism.

### Bank-transfer (USD / MXN / COP / ARS) offramp

```typescript
const quote = await sdk.createQuote({
  from: Networks.Polygon,
  inputAmount: "10",
  inputCurrency: EvmToken.USDC,
  network: Networks.Polygon,
  outputCurrency: FiatToken.MXN,
  rampType: RampDirection.SELL,
  to: EPaymentMethod.SPEI // USD and COP settle via EPaymentMethod.ACH
});

const { rampProcess, unsignedTransactions } = await sdk.registerRamp(quote, {
  fiatAccountId: "<the user's fiat account id>",
  walletAddress: "0x1234567890123456789012345678901234567890"
});

// Sign or broadcast each user-side transaction before starting the ramp.
await sdk.submitUserTransactions(rampProcess.id, unsignedTransactions, {
  signTypedData: payload => walletClient.signTypedData(payload),
  sendTransaction: tx => walletClient.sendTransaction(tx)
});

const startedRamp = await sdk.startRamp(rampProcess.id);
```

> `fiatAccountId` is opaque to the SDK. It is required for offramp and optional for onramp. Verification does not create it: add the pay-out account first (Dashboard **Add pay-out account** after the corridor is verified), then look up its `fiatAccountId` with `sdk.listDomesticFiatAccounts(country)` and pass it in.

### Deferred offramp funding

By default, the SDK checks the source wallet before `registerRamp` and rejects a known
balance below the quoted input amount. Server integrations that create and fund a temporary
wallet in that order can opt into deferred funding:

```typescript
const sdk = new VortexSdk({
  apiBaseUrl: "https://api.vortexfinance.co",
  publicKey: process.env.VORTEX_PUBLIC_KEY,
  secretKey: process.env.VORTEX_SECRET_KEY,
  offrampFundingMode: "deferred"
});
```

Deferred mode skips only the SDK's registration-time balance pre-flight. Fund the exact
`walletAddress` on the quote's source network before signing or submitting its user
transactions, then update and start the ramp before its registration window expires. The
backend still checks the source balance before moving funds or consuming a single-use
permit. This setting is an integration sequencing option, not an account authorization or
backend balance-check bypass. Base USDC stock buys cannot be deferred: the backend refuses
their registration while the wallet holds less than the quoted USDC.

## Core Features
- **Ephemerals abstracted**: No need to keep track of the ephemeral accounts used in the ramp process. If `storeEphemeralKeys` is enabled, keys are stored in a JSON file in Node.js or plain browser `localStorage`. Browser storage is intentionally prototype-grade and should be used only on a tightly controlled origin; disabling it also disables the SDK's recovery backup. Integrations that need custom persistence (encryption, a KMS, a backend vault) can configure `storeEphemeralKeysCallback` instead.
- **Stateless Design**: No internal state management - you control persistence of the rampId for status checking

With the default `storeEphemeralKeys: true`, registration fails closed if the backup cannot be written. The API may already have created the ramp, but the SDK rejects `registerRamp()` before signing ephemeral-owned transactions or submitting the ramp update; it does not silently continue without recovery material. Keep the backup until the ramp is complete and its recovery window has passed.

To own the persistence yourself, pass `storeEphemeralKeysCallback`. The SDK then calls it with the recovery material — an array of `StoredEphemeralKey` (`{ address, rampId, secret, type }`) plus the ramp ID — instead of using its built-in storage, and `storeEphemeralKeys` has no effect. The same fail-closed contract applies: the SDK awaits the callback during registration, and a rejection aborts `registerRamp()` before ephemeral-owned transactions are signed.

```typescript
const sdk = new VortexSdk({
  apiBaseUrl: "...",
  secretKey: "sk_live_...",
  storeEphemeralKeysCallback: async (keys, rampId) => {
    await myVault.put(`ephemerals_${rampId}`, encrypt(JSON.stringify(keys)));
  }
});
```

## API Reference

### VortexSdk

#### Constructor

```typescript
new VortexSdk(config: VortexSdkConfig)
```

#### Methods

##### `createQuote(request: CreateQuoteRequest): Promise<QuoteResponse>`
Creates a new quote for a ramp operation.

##### `getQuote(quoteId: string): Promise<QuoteResponse>`
Retrieves an existing quote by ID.

##### `getRampStatus(rampId: string): Promise<RampProcess>`
Gets the current status of a ramp process.

##### `registerRamp<Q extends QuoteResponse>(quote: Q, additionalData: RegisterRampAdditionalData<Q>): Promise<{ rampProcess: RampProcess; unsignedTransactions: UnsignedTx[] }>`
Registers a new ramp process. Creates fresh Substrate and EVM ephemeral accounts, submits the quote and ephemeral addresses to the API, then signs and submits the returned ephemeral-owned transactions. Returns the ramp process and the user-owned `unsignedTransactions` that the caller must sign or broadcast.

EUR/SEPA BUY requires an SDK release newer than 0.9.0; with 0.9.0, use the direct API flow in the Fiat Corridors guide.
EUR is available in sandbox only; production activation is pending.
For EUR/SEPA BUY, pass `walletAddress`: the wallet linked to the user's EUR provider profile (see the
Fiat Corridors guide). The backend mints EURe to that wallet and returns its ERC-2612 permit as a
user-owned typed-data transaction in `unsignedTransactions`; sign and submit it with
`submitUserTransactions` (or `getTypedDataToSign` + `submitUserSignature`) before the SEPA
instructions (`ibanPaymentData`) are released. The user must already be onboarded with the EUR provider
and have that wallet linked; otherwise registration fails with `MoneriumOnboardingRequiredError`
or `MoneriumReauthenticationRequiredError`. EUR SELL is unavailable for new quotes.

##### `updateRamp<Q extends QuoteResponse>(quote: Q, rampId: string, additionalUpdateData: UpdateRampAdditionalData<Q>): Promise<RampProcess>`
Submits route-specific transaction hashes after off-chain steps complete. Used for supported sell flows. Buy flows do not use it; the EUR BUY owner permit goes through `submitUserTransactions` / `submitUserSignature`.

##### `startRamp(rampId: string): Promise<RampProcess>`
Starts a registered ramp process.

##### `getUserTransactionType(tx: UnsignedTx): "evm-typed-data" | "evm-transaction" | "unsupported"`
Classifies a user-owned transaction returned by `registerRamp`. Unsupported transactions require a network-specific wallet flow outside the SDK helpers.

##### `getTypedDataToSign(tx: UnsignedTx, options?: { includeDomainType?: boolean }): SignedTypedData[]`
Returns the EIP-712 payloads to sign for an `"evm-typed-data"` transaction. Sign every payload in order and submit the signatures with `submitUserSignature`.

##### `submitUserSignature(rampId: string, tx: UnsignedTx, signatures: string | string[]): Promise<RampProcess>`
Attaches user EIP-712 signatures to the original unsigned transaction and submits them to Vortex.

##### `getTransactionToBroadcast(tx: UnsignedTx): EvmTransactionData`
Returns the EVM transaction data for an `"evm-transaction"` transaction. Throws for typed-data or unsupported transaction shapes.

##### `submitUserTxHash(rampId: string, tx: UnsignedTx, hash: string): Promise<RampProcess>`
Submits the on-chain transaction hash for a user-broadcast EVM transaction.

##### `submitUserTransactions(rampId: string, unsignedTransactions: UnsignedTx[], handlers: SubmitUserTransactionsHandlers): Promise<RampProcess>`
Processes every user-owned transaction returned by `registerRamp`. The SDK classifies each entry, calls your `signTypedData` or `sendTransaction` callback, and submits the resulting signatures or hashes back to Vortex. Wallet prompts stay under your application's control; the SDK never receives a wallet object or private key.

## Error Handling

### Ephemeral Account Freshness

`registerRamp` will throw `EphemeralNotFreshError` if the SDK-generated ephemeral address already has on-chain history (non-zero nonce or balance on Substrate/EVM, or a pre-existing account on Stellar) on any chain the ramp route uses. This should not happen during normal operation because the SDK generates fresh keypairs on every call, but it can occur on environments where ephemeral storage is reused across processes or if the same keys are imported elsewhere.

`EphemeralFreshnessCheckError` (HTTP 503) is thrown when the backend cannot reach an RPC endpoint to verify freshness. This is a transient failure.

Both errors are recoverable by simply re-invoking `registerRamp` — the SDK generates new ephemerals on every call:

```typescript
import { EphemeralNotFreshError, EphemeralFreshnessCheckError } from "@vortexfi/sdk";

try {
  const { rampProcess } = await sdk.registerRamp(quote, additionalData);
} catch (err) {
  if (err instanceof EphemeralNotFreshError || err instanceof EphemeralFreshnessCheckError) {
    // The SDK regenerates ephemerals on every call - retry once.
    const { rampProcess } = await sdk.registerRamp(quote, additionalData);
  } else {
    throw err;
  }
}
```

## Configuration

```typescript
interface VortexSdkConfig {
  apiBaseUrl: string;
  publicKey?: string;
  secretKey?: string;
  accessTokenProvider?: () => Promise<string | null | undefined>;
  pendulumWsUrl?: string;
  moonbeamWsUrl?: string;
  hydrationWsUrl?: string;
  networkInitializationTimeoutMs?: number;
  autoReconnect?: boolean;
  alchemyApiKey?: string;
  storeEphemeralKeys?: boolean;
  storeEphemeralKeysCallback?: (keys: StoredEphemeralKey[], rampId: string) => Promise<void>;
  offrampFundingMode?: "prefunded" | "deferred";
}
```

Only the base Vortex API is required. Chain WebSocket APIs are initialized lazily when returned unsigned transactions require them; quote and registration HTTP requests do not wait for RPC connections. If the RPC URLs are not provided, default public ones are used. `networkInitializationTimeoutMs` defaults to 15 seconds and applies independently to each required network.

`offrampFundingMode` defaults to `"prefunded"`. Set it to `"deferred"` only when the
integration funds its source wallet after registration and can guarantee funding before
submitting user transactions and starting the ramp.

### Authentication

Each API credential has a public and secret key. Either key can be configured independently:

- `publicKey` (`pk_live_*` / `pk_test_*`): sent as `X-Public-Key` and retained in quote bodies for compatibility, enabling attribution and approved low-sensitivity reads such as `getRampInfo()`.
- `secretKey` (`sk_live_*` / `sk_test_*`): sent as the `X-API-Key` header on every request. SDK ramp registration requires it to resolve to a Vortex user, either directly or through a delegated partner key.
- `accessTokenProvider`: awaited before every request and, when it returns a token, sent as `Authorization: Bearer <token>`. Use it for renewable Supabase browser sessions. It is ignored when `secretKey` is configured.

The public key is optional for quotes. SDK `registerRamp` requires either the secret key or access token provider. Secret keys must be kept server-side and are returned only once when created. When both API keys are configured, they must belong to the same credential or requests fail with `VortexSdkError.code === "CREDENTIAL_MISMATCH"`. User-scoped credentials can be created through the OTP-authenticated `/v1/api-credentials` endpoint and revoked atomically by credential ID.

```typescript
const sdk = new VortexSdk({
  apiBaseUrl: "http://localhost:3000",
  publicKey: "pk_live_...",
  secretKey: "sk_live_..."
});
```


## Development

```bash
# Install dependencies
bun install

# Run example
bun run example.ts
```

### Native Base USDC → Stock Tokens

This route requires a backend with `STOCKS_USDC_ENABLED_DIRECTIONS` enabled and the SDK's `StockUsdcHandler`. Discover `GET /v1/supported-cryptocurrencies?network=robinhood&paymentMethod=usdc`; only use allowlisted contracts and enabled directions. It does not use a fiat identity or payment code.

```ts
const quote = await sdk.createQuote({
  rampType: RampDirection.BUY,
  from: Networks.Base, to: Networks.Robinhood, network: Networks.Robinhood,
  inputCurrency: EvmToken.USDC, outputCurrency: EvmToken.NVDA,
  inputAmount: "1000", destinationAddress: walletAddress
});
const { rampProcess, unsignedTransactions } = await sdk.registerRamp(quote, {
  walletAddress, destinationAddress: walletAddress
});
```

Fund native USDC in that wallet on Base first. Registration persists fresh ephemeral keys and presigns their transactions before returning the owner's exact-amount EIP-2612 permit on Base (BUY) or Robinhood Chain (SELL). Validate delivery, token, chain, owner, ephemeral spender, amount, nonce and deadline before signing. Submit with `submitUserTransactions`/`submitUserSignature`, then explicitly call `startRamp`; do not use the fiat `updateRamp` helper to fund this flow. SELL reverses the route with a stock input and USDC output on Base. Both addresses must match. User ETH is not required; execution gas is included in the quote and sponsored by Vortex.

A registration failure after keys were saved must resume that operation rather than register another. Persist a wallet-scoped recovery record before keys, including the generated ephemeral address and pinned source amount/permit nonce. An ambiguous bridge refund or spent-nonce delivery pauses for reconciliation; it does not start a second deposit. Partial, excess or late transfers into the user's wallet are independent of the ramp and never authorize a trade by themselves.
