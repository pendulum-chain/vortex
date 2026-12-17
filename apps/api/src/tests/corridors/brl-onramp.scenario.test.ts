import { afterAll, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as shared from "@vortexfi/shared";
import {
  AveniaTicketStatus,
  EvmToken,
  evmTokenConfig,
  FiatToken,
  Networks,
  RampDirection,
  type RampPhase
} from "@vortexfi/shared";
import { decodeFunctionData, encodeFunctionData, erc20Abi, keccak256, parseTransaction, parseUnits } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import phaseProcessor from "../../api/services/phases/phase-processor";
import { SlackNotifier } from "../../api/services/slack.service";
import { config } from "../../config/vars";
import FinancialOperation from "../../models/financialOperation.model";
import QuoteTicket from "../../models/quoteTicket.model";
import RampState from "../../models/rampState.model";
import Subsidy from "../../models/subsidy.model";
import { resetTestDatabase, setupTestDatabase } from "../../test-utils/db";
import { createTestTaxId, createTestUser } from "../../test-utils/factories";
import { type FakeWorld, installFakeWorld } from "../../test-utils/fake-world";
import { installFakeSupabaseAuth, testUserToken } from "../../test-utils/fake-world/fake-auth";
import { startTestApp, type TestApp } from "../../test-utils/test-app";

// Plain copy taken before any mock.module call: mock.module rewrites the namespace in place.
const sharedSnapshot = { ...shared };

function requireBrlaOnBase() {
  const details = evmTokenConfig[Networks.Base][EvmToken.BRLA];
  if (!details) {
    throw new Error("BRLA token config missing for Base");
  }
  return details;
}
const brlaTokenDetails = requireBrlaOnBase();
const BRLA_ON_BASE = brlaTokenDetails.erc20AddressSourceChain as `0x${string}`;

const TAX_ID = "12345678901";
const HAPPY_PATH_PHASES: RampPhase[] = ["initial", "brlaOnrampMint", "fundEphemeral", "destinationTransfer", "complete"];

interface CorridorSetup {
  rampId: string;
  quoteId: string;
  /** Raw (18-decimal) BRLA amount the presigned transfer pays out. */
  amountRaw: bigint;
  signedTransfer: `0x${string}`;
  ephemeral: PrivateKeyAccount;
  destination: `0x${string}`;
}

/**
 * Corridor scenario tests for the BRL onramp direct path (pix → BRLA on Base):
 * quote and registration go through the real HTTP API, then the REAL
 * PhaseProcessor drives initial → brlaOnrampMint → fundEphemeral →
 * destinationTransfer → complete against the fake external world.
 */
describe("BRL onramp direct corridor (pix → BRLA on Base)", () => {
  let world: FakeWorld;
  let auth: { restore: () => void };
  let app: TestApp;

  beforeAll(async () => {
    world = installFakeWorld();
    auth = installFakeSupabaseAuth();
    await setupTestDatabase();
    app = await startTestApp();
  });

  afterAll(async () => {
    await app?.close();
    auth?.restore();
    world?.restore();
  });

  beforeEach(async () => {
    await resetTestDatabase();
    world.evm.failNextSends = 0;
    world.evm.failNextReceiptReads = 0;
    world.evm.onTransaction = undefined;
    world.brla.onPixOutputTicket = undefined;
    world.brla.accountBalances = { BRLA: 0, USDC: 0, USDM: 0, USDT: 0 };
    world.brla.payinTicketStatus = AveniaTicketStatus.PAID;
    world.brla.onPayinTicketRead = undefined;
    world.brla.countryTaxResidence = "BRA";
  });

  async function createQuoteViaApi(): Promise<{ id: string; outputAmount: string }> {
    const response = await app.request("/v1/quotes", {
      body: JSON.stringify({
        from: "pix",
        inputAmount: "100",
        inputCurrency: FiatToken.BRL,
        network: Networks.Base,
        outputCurrency: EvmToken.BRLA,
        rampType: RampDirection.BUY,
        to: Networks.Base
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST"
    });
    expect(response.status).toBe(201);
    return (await response.json()) as { id: string; outputAmount: string };
  }

  async function registerViaApi(
    quoteId: string,
    userId: string,
    ephemeral: PrivateKeyAccount,
    destination: `0x${string}`,
    extraAdditionalData: Record<string, unknown> = {}
  ): Promise<{ id: string }> {
    const response = await app.request("/v1/ramp/register", {
      body: JSON.stringify({
        additionalData: { destinationAddress: destination, taxId: TAX_ID, ...extraAdditionalData },
        quoteId,
        signingAccounts: [{ address: ephemeral.address, type: "EVM" }]
      }),
      headers: {
        Authorization: `Bearer ${testUserToken(userId)}`,
        "Content-Type": "application/json"
      },
      method: "POST"
    });
    expect(response.status).toBe(201);
    return (await response.json()) as { id: string };
  }

  /**
   * Creates quote + registration through the HTTP API with a fresh ephemeral
   * key pair (fresh addresses keep the in-memory EVM ledger isolated between
   * tests), then stores a REAL signed ERC-20 transfer as the presigned
   * destinationTransfer. Pass a recipient to sign a transfer that pays someone
   * other than the registered destination.
   */
  async function setUpRegisteredRamp(options: { nonce?: number; recipient?: `0x${string}` } = {}): Promise<CorridorSetup> {
    const ephemeral = privateKeyToAccount(generatePrivateKey());
    const destination = privateKeyToAccount(generatePrivateKey()).address as `0x${string}`;

    const user = await createTestUser();
    await createTestTaxId(user.id, { taxId: TAX_ID });
    const quote = await createQuoteViaApi();
    const ramp = await registerViaApi(quote.id, user.id, ephemeral, destination);

    const amountRaw = parseUnits(quote.outputAmount, brlaTokenDetails.decimals);
    const signedTransfer = await ephemeral.signTransaction({
      chainId: 8453,
      data: encodeFunctionData({
        abi: erc20Abi,
        args: [options.recipient ?? destination, amountRaw],
        functionName: "transfer"
      }),
      gas: 100_000n,
      maxFeePerGas: 1_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      nonce: options.nonce ?? 0,
      to: BRLA_ON_BASE,
      type: "eip1559"
    });

    const rampState = await RampState.findByPk(ramp.id);
    if (!rampState) {
      throw new Error("Ramp state not found after registration");
    }
    await rampState.update({
      presignedTxs: [
        {
          meta: {},
          network: Networks.Base,
          nonce: options.nonce ?? 0,
          phase: "destinationTransfer",
          signer: ephemeral.address,
          txData: signedTransfer
        }
      ]
    });

    return { amountRaw, destination, ephemeral, quoteId: quote.id, rampId: ramp.id, signedTransfer };
  }

  /**
   * Scripts the fake world so every polling loop in the corridor succeeds on
   * its first (immediate) check:
   * - the Avenia subaccount already holds the minted BRL,
   * - the ephemeral already has Base gas, so fundEphemeral sends nothing,
   * - the Avenia→Base transfer ticket credits the ephemeral's BRLA instantly,
   * - submitted raw ERC-20 transfers are applied to the in-memory ledger.
   */
  function scriptHappyWorld(setup: CorridorSetup): void {
    world.brla.accountBalances.BRLA = 1_000_000;
    world.evm.setNativeBalance(Networks.Base, setup.ephemeral.address, parseUnits("0.001", 18));
    world.brla.onPixOutputTicket = ({ walletAddress }) => {
      if (walletAddress) {
        world.evm.setErc20Balance(Networks.Base, BRLA_ON_BASE, walletAddress, parseUnits("1000000", 18));
      }
    };
    world.evm.onTransaction = tx => {
      if (!tx.serialized) {
        return;
      }
      const parsed = parseTransaction(tx.serialized as `0x${string}`);
      if (!parsed.to || !parsed.data) {
        return;
      }
      const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data: parsed.data });
      if (functionName !== "transfer") {
        return;
      }
      const [recipient, amount] = args as [`0x${string}`, bigint];
      world.evm.setErc20Balance(
        tx.network,
        parsed.to,
        recipient,
        world.evm.erc20Balance(tx.network, parsed.to, recipient) + amount
      );
    };
  }

  function submissionsOf(signedTransfer: `0x${string}`): number {
    return world.evm.sentTransactions.filter(tx => tx.serialized === signedTransfer).length;
  }

  it("registration stores only the documented additionalData inputs in ramp state", async () => {
    const ephemeral = privateKeyToAccount(generatePrivateKey());
    const destination = privateKeyToAccount(generatePrivateKey()).address as `0x${string}`;
    const user = await createTestUser();
    await createTestTaxId(user.id, { taxId: TAX_ID });
    const quote = await createQuoteViaApi();

    const ramp = await registerViaApi(quote.id, user.id, ephemeral, destination, {
      depositQrCode: "client-qr",
      destinationTransferTxHash: "0x1234",
      distributeFeeHash: "0xabcd",
      presignChecksPass: true,
      sessionId: "session-1"
    });

    const state = (await RampState.findByPk(ramp.id))?.state as unknown as Record<string, unknown>;
    expect(state.destinationAddress).toBe(destination);
    expect(state.sessionId).toBe("session-1");
    expect(state.depositQrCode).not.toBe("client-qr");
    for (const key of ["destinationTransferTxHash", "distributeFeeHash", "presignChecksPass"]) {
      expect(Object.hasOwn(state, key)).toBe(false);
    }
  });

  it(
    "happy path: processes initial → brlaOnrampMint → fundEphemeral → destinationTransfer → complete",
    async () => {
      const setup = await setUpRegisteredRamp();
      scriptHappyWorld(setup);
      const pixOutBefore = world.brla.pixOutputTickets.length;

      await phaseProcessor.processRamp(setup.rampId);

      const final = await RampState.findByPk(setup.rampId);
      expect(final?.currentPhase).toBe("complete");
      expect(final?.phaseHistory.map(entry => entry.phase)).toEqual(HAPPY_PATH_PHASES);
      expect(final?.processingLock).toEqual({ locked: false, lockedAt: null });
      expect(final?.state.destinationTransferTxHash).toBeTruthy();

      // Quote stays consumed; no subsidy is expected on the direct corridor.
      const quote = await QuoteTicket.findByPk(setup.quoteId);
      expect(quote?.status).toBe("consumed");
      expect(await Subsidy.count()).toBe(0);

      // The full Avenia mint flow ran (recovery shortcut not taken) and the
      // destination received exactly the quoted BRLA per the fake ledger.
      expect(world.brla.pixOutputTickets.length).toBe(pixOutBefore + 1);
      // Avenia rejects a raw-address payout without the wallet qualification: the ephemeral is
      // declared as the subaccount holder's own self-custodied wallet in their tax residence.
      expect(world.brla.pixOutputTickets.at(-1)?.ticketBlockchainOutput).toEqual({
        counterpartyCountry: "BR",
        counterpartyName: "TEST USER",
        isSelfCustody: true,
        walletAddress: setup.ephemeral.address,
        walletChain: "BASE"
      });
      expect(submissionsOf(setup.signedTransfer)).toBe(1);
      expect(world.evm.erc20Balance(Networks.Base, BRLA_ON_BASE, setup.destination)).toBe(setup.amountRaw);
    },
    30000
  );

  it(
    "a holder resident abroad: the mint quote carries the same-person purpose code Avenia requires",
    async () => {
      world.brla.countryTaxResidence = "GBR";
      const setup = await setUpRegisteredRamp();
      scriptHappyWorld(setup);

      await phaseProcessor.processRamp(setup.rampId);

      expect((await RampState.findByPk(setup.rampId))?.currentPhase).toBe("complete");
      expect(world.brla.pixOutputTickets.at(-1)?.ticketBlockchainOutput?.counterpartyCountry).toBe("GB");
      const mintQuotes = [...world.brla.payInQuotes.values()].filter(quote => quote.outputPurposeCode);
      expect(mintQuotes.length).toBeGreaterThan(0);
      expect(mintQuotes.every(quote => quote.outputPurposeCode === "67995")).toBe(true);
    },
    30000
  );

  function seedMintTicket(scopeId: string, status: "not_started" | "submitted" | "unknown" | "confirmed") {
    return FinancialOperation.create({
      attemptClass: "provider-mint-ticket",
      flowId: "test-flow",
      flowVersion: 1,
      operationKey: `mint-ticket-${scopeId}`,
      phase: "brlaOnrampMint",
      provider: "avenia",
      requestHash: "earlier-run",
      response: status === "confirmed" ? { expectedAmountReceived: "1", outputAmount: "1", ticketId: "earlier-ticket" } : null,
      scopeId,
      scopeType: "ramp",
      status
    });
  }

  it.each([
    ["no mint ticket", null],
    ["another ramp's confirmed mint ticket", "other-ramp"],
    ["its own mint ticket that was never claimed", "not_started"]
  ] as const)(
    "BRLA already on the ephemeral does not skip the mint with %s",
    async (_label, seeded) => {
      const setup = await setUpRegisteredRamp();
      scriptHappyWorld(setup);
      if (seeded === "other-ramp") await seedMintTicket(crypto.randomUUID(), "confirmed");
      if (seeded === "not_started") await seedMintTicket(setup.rampId, "not_started");
      world.evm.setErc20Balance(Networks.Base, BRLA_ON_BASE, setup.ephemeral.address, parseUnits("1000000", 18));
      let aveniaBalanceReads = 0;
      world.brla.accountBalances = {
        get BRLA(): number {
          aveniaBalanceReads++;
          throw new Error("Timeout: scripted Avenia balance stall");
        },
        USDC: 0,
        USDM: 0,
        USDT: 0
      };
      const pixOutBefore = world.brla.pixOutputTickets.length;

      await phaseProcessor.processRamp(setup.rampId);

      // The step waited for the Pix on Avenia instead of trusting the ephemeral's balance.
      const final = await RampState.findByPk(setup.rampId);
      expect(final?.currentPhase).toBe("brlaOnrampMint");
      expect(aveniaBalanceReads).toBeGreaterThan(0);
      expect(world.brla.pixOutputTickets.length).toBe(pixOutBefore);
      expect(submissionsOf(setup.signedTransfer)).toBe(0);
    },
    30000
  );

  it.each(["submitted", "unknown", "confirmed"] as const)(
    "recovery: resumes from the ramp's own %s mint ticket once the BRLA reached the ephemeral",
    async status => {
      const setup = await setUpRegisteredRamp();
      scriptHappyWorld(setup);
      // An earlier run created the mint ticket and the BRLA already left the Avenia subaccount.
      world.brla.accountBalances.BRLA = 0;
      world.evm.setErc20Balance(Networks.Base, BRLA_ON_BASE, setup.ephemeral.address, parseUnits("1000000", 18));
      await seedMintTicket(setup.rampId, status);
      const pixOutBefore = world.brla.pixOutputTickets.length;

      await phaseProcessor.processRamp(setup.rampId);

      const final = await RampState.findByPk(setup.rampId);
      expect(final?.currentPhase).toBe("complete");
      expect(world.brla.pixOutputTickets.length).toBe(pixOutBefore);
      expect(submissionsOf(setup.signedTransfer)).toBe(1);
    },
    30000
  );

  it(
    "ambiguous destination broadcast: pauses for reconciliation without paying the recipient",
    async () => {
      const setup = await setUpRegisteredRamp();
      scriptHappyWorld(setup);
      world.evm.failNextSends = 1;
      world.evm.sendFailureMessage = "FakeEvm: scripted RPC outage";
      const slackToken = config.integrations.slack.webhookToken;
      config.integrations.slack.webhookToken = "test-token";
      const alert = spyOn(SlackNotifier.prototype, "sendMessage").mockResolvedValue();

      await phaseProcessor.processRamp(setup.rampId).finally(() => {
        config.integrations.slack.webhookToken = slackToken;
      });

      // The operator hears about it.
      expect(alert).toHaveBeenCalledWith({
        text: expect.stringContaining(`Ramp ${setup.rampId} is paused in destinationTransfer`)
      });
      alert.mockRestore();
      const final = await RampState.findByPk(setup.rampId);
      expect(final?.currentPhase).toBe("destinationTransfer");
      expect(final?.processingLock).toEqual({ locked: false, lockedAt: null });

      const outageLogs = final?.errorLogs.filter(log => log.error.includes("scripted RPC outage")) ?? [];
      expect(outageLogs.length).toBe(1);
      expect(outageLogs.every(log => log.phase === "destinationTransfer")).toBe(true);
      expect(outageLogs.some(log => log.recoverable === true)).toBe(true);
      expect(final?.errorLogs.some(log => log.error.includes("requires reconciliation"))).toBe(true);
      expect(await FinancialOperation.findOne({ where: { phase: "destinationTransfer", scopeId: setup.rampId } })).toMatchObject({
        status: "unknown"
      });
      expect(submissionsOf(setup.signedTransfer)).toBe(0);
      expect(world.evm.erc20Balance(Networks.Base, BRLA_ON_BASE, setup.destination)).toBe(0n);
    },
    30000
  );

  it(
    "reverted destination transfer: holds the ramp in destinationTransfer instead of completing",
    async () => {
      const setup = await setUpRegisteredRamp();
      scriptHappyWorld(setup);
      // A reverted transfer moves no tokens.
      world.evm.onTransaction = undefined;
      world.evm.revertedReceiptHashes.add(keccak256(setup.signedTransfer));

      await phaseProcessor.processRamp(setup.rampId);
      // A later recovery cycle must not advance the ramp either.
      await phaseProcessor.processRamp(setup.rampId);

      const final = await RampState.findByPk(setup.rampId);
      expect(final?.currentPhase).toBe("destinationTransfer");
      expect(final?.phaseHistory.map(entry => entry.phase)).not.toContain("complete");
      expect(final?.state.destinationTransferTxHash).toBeUndefined();
      expect(final?.errorLogs.some(log => log.error.includes("requires manual reconciliation"))).toBe(true);
      expect(await FinancialOperation.findOne({ where: { phase: "destinationTransfer", scopeId: setup.rampId } })).toMatchObject({
        status: "failed"
      });
      expect(submissionsOf(setup.signedTransfer)).toBe(1);
      expect(world.evm.erc20Balance(Networks.Base, BRLA_ON_BASE, setup.destination)).toBe(0n);
    },
    30000
  );

  it(
    "destination receipt wait fails after the delivery mined: a later pass completes from its receipt",
    async () => {
      const setup = await setUpRegisteredRamp();
      scriptHappyWorld(setup);
      // The delivery empties the ephemeral, so a rerun cannot pass the pre-broadcast balance check.
      const credit = world.evm.onTransaction;
      world.evm.onTransaction = tx => {
        credit?.(tx);
        if (tx.serialized === setup.signedTransfer) {
          world.evm.setErc20Balance(Networks.Base, BRLA_ON_BASE, setup.ephemeral.address, 0n);
        }
      };
      world.evm.failNextReceiptReads = 1;

      await phaseProcessor.processRamp(setup.rampId);

      const final = await RampState.findByPk(setup.rampId);
      expect(final?.currentPhase).toBe("complete");
      expect(final?.state.destinationTransferTxHash).toBe(keccak256(setup.signedTransfer));
      expect(await FinancialOperation.findOne({ where: { phase: "destinationTransfer", scopeId: setup.rampId } })).toMatchObject({
        status: "confirmed"
      });
      expect(submissionsOf(setup.signedTransfer)).toBe(1);
      expect(world.evm.erc20Balance(Networks.Base, BRLA_ON_BASE, setup.destination)).toBe(setup.amountRaw);
    },
    30000
  );

  it(
    "destination receipt read error on a rerun with a stored hash: retries instead of failing",
    async () => {
      const setup = await setUpRegisteredRamp();
      const ramp = await RampState.findByPk(setup.rampId);
      const now = Date.now();
      await ramp?.update({
        currentPhase: "destinationTransfer",
        phaseHistory: [
          { phase: "initial", timestamp: new Date(now - 60_000) },
          { phase: "destinationTransfer", timestamp: new Date(now - 30_000) }
        ],
        state: { ...ramp.state, destinationTransferTxHash: keccak256(setup.signedTransfer) }
      });
      world.evm.failNextReceiptReads = 1;

      await phaseProcessor.processRamp(setup.rampId);

      const final = await RampState.findByPk(setup.rampId);
      expect(final?.currentPhase).toBe("complete");
      expect(final?.errorLogs.some(log => log.error.includes("scripted receipt read failure") && log.recoverable)).toBe(true);
      expect(submissionsOf(setup.signedTransfer)).toBe(0);
    },
    30000
  );

  it(
    "destination nonce gap: pauses for reconciliation instead of failing the ramp",
    async () => {
      // The live ephemeral nonce (0) trails the presigned transfer's nonce, as a lagging RPC read would report.
      const setup = await setUpRegisteredRamp({ nonce: 1 });
      scriptHappyWorld(setup);

      await phaseProcessor.processRamp(setup.rampId);

      const final = await RampState.findByPk(setup.rampId);
      expect(final?.currentPhase).toBe("destinationTransfer");
      expect(final?.processingLock).toEqual({ locked: false, lockedAt: null });
      expect(final?.errorLogs.some(log => log.error.includes("nonce gap") && log.recoverable === true)).toBe(true);
      expect(submissionsOf(setup.signedTransfer)).toBe(0);
    },
    30000
  );

  /**
   * Runs brlaOnrampMint 31 minutes after the phase began, with each balance wait ending in its chunk
   * timeout at once. Without `mintTicketCreated` no BRLA is credited, so the Avenia balance wait times
   * out; with it, the subaccount holds the BRLA, the mint ticket is created, and the wait for the
   * minted BRLA on Base times out instead.
   */
  async function runMintPastPaymentWindow(
    payinTicketStatus: AveniaTicketStatus,
    options: { ticketKnown?: boolean; ticketIdStored?: boolean; mintTicketCreated?: boolean } = {}
  ): Promise<RampState | null> {
    const setup = await setUpRegisteredRamp();
    world.brla.payinTicketStatus = payinTicketStatus;
    if (options.ticketKnown === false) world.brla.pixInputTickets.length = 0;
    if (options.mintTicketCreated) world.brla.accountBalances.BRLA = 1_000_000;
    const now = Date.now();
    await RampState.update(
      {
        currentPhase: "brlaOnrampMint",
        phaseHistory: [
          { phase: "initial", timestamp: new Date(now - 32 * 60 * 1000) },
          { phase: "brlaOnrampMint", timestamp: new Date(now - 31 * 60 * 1000) }
        ]
      },
      { where: { id: setup.rampId } }
    );
    if (options.ticketIdStored === false) {
      const ramp = await RampState.findByPk(setup.rampId, { rejectOnEmpty: true });
      const { aveniaTicketId: _dropped, ...stateWithoutTicket } = ramp.state;
      await ramp.update({ state: stateWithoutTicket as typeof ramp.state });
    }
    mock.module("@vortexfi/shared", () => ({
      ...sharedSnapshot,
      checkEvmBalancePeriodically: async () => {
        throw new sharedSnapshot.BalanceCheckError(sharedSnapshot.BalanceCheckErrorType.Timeout, "Timeout waiting for the minted BRLA");
      },
      waitUntilTrueWithTimeout: async (test: () => Promise<boolean>) => {
        if (await test()) return;
        throw new Error("Timeout waiting for condition after 300000 ms");
      }
    }));
    try {
      await phaseProcessor.processRamp(setup.rampId);
    } finally {
      mock.module("@vortexfi/shared", () => sharedSnapshot);
    }
    return RampState.findByPk(setup.rampId);
  }

  it(
    "payment window: a Pix held for compliance review keeps waiting past 30 minutes",
    async () => {
      const final = await runMintPastPaymentWindow(AveniaTicketStatus.ON_HOLD);

      expect(final?.currentPhase).toBe("brlaOnrampMint");
      expect(final?.state.onHold).toBe(true);
      expect(final?.processingLock).toEqual({ locked: false, lockedAt: null });
    },
    30000
  );

  /** Captures Slack webhook posts made while `run` executes. */
  async function captureSlackAlerts(run: () => Promise<RampState | null>): Promise<{ alerts: string[]; final: RampState | null }> {
    const alerts: string[] = [];
    const slackToken = config.integrations.slack.webhookToken;
    config.integrations.slack.webhookToken = "test-token";
    const guardedFetch = globalThis.fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).startsWith("https://hooks.slack.com/")) {
        alerts.push(JSON.parse(String(init?.body)).text);
        return new Response("ok");
      }
      return guardedFetch(input, init);
    }) as typeof fetch);
    try {
      return { alerts, final: await run() };
    } finally {
      fetchSpy.mockRestore();
      config.integrations.slack.webhookToken = slackToken;
    }
  }

  it(
    "payment window: a paid Pix still unminted past 30 minutes keeps waiting and alerts operators once",
    async () => {
      const { alerts, final } = await captureSlackAlerts(() => runMintPastPaymentWindow(AveniaTicketStatus.PAID));

      expect(final?.currentPhase).toBe("brlaOnrampMint");
      // Every retry of the phase reaches the window check, but operators hear about it once.
      expect(alerts).toEqual([expect.stringContaining(`Ramp ${final?.id} is past its Pix payment window`)]);
    },
    30000
  );

  it(
    "payment window: a pay-in ticket Avenia does not know cancels the ramp after 30 minutes",
    async () => {
      const { alerts, final } = await captureSlackAlerts(() =>
        runMintPastPaymentWindow(AveniaTicketStatus.PAID, { ticketKnown: false })
      );

      expect(final?.currentPhase).toBe("failed");
      expect(alerts).toEqual([]);
    },
    30000
  );

  it(
    "payment window: a ramp without a stored pay-in ticket cancels after 30 minutes",
    async () => {
      let ticketReads = 0;
      world.brla.onPayinTicketRead = () => {
        ticketReads++;
      };
      const final = await runMintPastPaymentWindow(AveniaTicketStatus.PAID, { ticketIdStored: false });

      expect(final?.currentPhase).toBe("failed");
      expect(ticketReads).toBe(0);
    },
    30000
  );

  it(
    "payment window: a paid Pix whose minted BRLA is late keeps waiting after the mint ticket",
    async () => {
      const final = await runMintPastPaymentWindow(AveniaTicketStatus.PAID, { mintTicketCreated: true });

      expect(final?.currentPhase).toBe("brlaOnrampMint");
      expect(
        await FinancialOperation.findOne({ where: { attemptClass: "provider-mint-ticket", scopeId: final?.id } })
      ).toMatchObject({ status: "confirmed" });
      expect(final?.errorLogs.some(log => log.error.includes("phase timeout reached") && log.recoverable === true)).toBe(
        true
      );
    },
    30000
  );

  it(
    "payment window: a failed pay-in ticket read past 30 minutes retries instead of cancelling",
    async () => {
      world.brla.onPayinTicketRead = () => {
        throw new Error("Avenia: scripted 503");
      };
      const final = await runMintPastPaymentWindow(AveniaTicketStatus.PAID);

      expect(final?.currentPhase).toBe("brlaOnrampMint");
      expect(
        final?.errorLogs.some(log => log.error.includes("could not read the Avenia pay-in ticket") && log.recoverable === true)
      ).toBe(true);
    },
    30000
  );

  it(
    "payment window: an unpaid Pix still cancels the ramp after 30 minutes",
    async () => {
      const final = await runMintPastPaymentWindow(AveniaTicketStatus.PENDING);

      expect(final?.currentPhase).toBe("failed");
    },
    30000
  );

  it(
    "security regression: presigned transfer paying the wrong recipient fails the ramp unrecoverably",
    async () => {
      const wrongRecipient = privateKeyToAccount(generatePrivateKey()).address as `0x${string}`;
      const setup = await setUpRegisteredRamp({ recipient: wrongRecipient });
      scriptHappyWorld(setup);

      await phaseProcessor.processRamp(setup.rampId);

      const final = await RampState.findByPk(setup.rampId);
      expect(final?.currentPhase).toBe("failed");
      expect(final?.phaseHistory.map(entry => entry.phase)).not.toContain("complete");
      expect(final?.processingLock).toEqual({ locked: false, lockedAt: null });
      expect(final?.errorLogs.some(log => log.error.includes("recipient mismatch"))).toBe(true);

      // The mismatching transfer must never reach the chain, and nobody gets paid.
      expect(submissionsOf(setup.signedTransfer)).toBe(0);
      expect(world.evm.erc20Balance(Networks.Base, BRLA_ON_BASE, wrongRecipient)).toBe(0n);
      expect(world.evm.erc20Balance(Networks.Base, BRLA_ON_BASE, setup.destination)).toBe(0n);

      const quote = await QuoteTicket.findByPk(setup.quoteId);
      expect(quote?.status).toBe("consumed");
    },
    30000
  );

  it(
    "reconciliation lock: clearing an RPC outage does not authorize an ambiguous broadcast retry",
    async () => {
      const setup = await setUpRegisteredRamp();
      scriptHappyWorld(setup);
      world.evm.failNextSends = 100;
      world.evm.sendFailureMessage = "FakeEvm: scripted permanent outage";

      await phaseProcessor.processRamp(setup.rampId);

      const stuck = await RampState.findByPk(setup.rampId);
      expect(stuck?.currentPhase).toBe("destinationTransfer");
      expect(stuck?.processingLock).toEqual({ locked: false, lockedAt: null });
      const outageLogs = stuck?.errorLogs.filter(log => log.error.includes("scripted permanent outage")) ?? [];
      expect(outageLogs.length).toBe(1);
      expect(submissionsOf(setup.signedTransfer)).toBe(0);
      expect(world.evm.erc20Balance(Networks.Base, BRLA_ON_BASE, setup.destination)).toBe(0n);

      // A later processing cycle may reconcile but must not blindly resubmit.
      world.evm.failNextSends = 0;
      await phaseProcessor.processRamp(setup.rampId);

      const final = await RampState.findByPk(setup.rampId);
      expect(final?.currentPhase).toBe("destinationTransfer");
      expect(final?.errorLogs.some(log => log.error.includes("requires reconciliation"))).toBe(true);
      expect(submissionsOf(setup.signedTransfer)).toBe(0);
      expect(world.evm.erc20Balance(Networks.Base, BRLA_ON_BASE, setup.destination)).toBe(0n);
    },
    30000
  );

  it(
    "lock takeover: an expired stale lock (e.g. from a crashed process) is reclaimed and the ramp completes",
    async () => {
      const setup = await setUpRegisteredRamp();
      scriptHappyWorld(setup);
      await RampState.update(
        { processingLock: { locked: true, lockedAt: new Date(Date.now() - 16 * 60 * 1000) } },
        { where: { id: setup.rampId } }
      );

      await phaseProcessor.processRamp(setup.rampId);

      const final = await RampState.findByPk(setup.rampId);
      expect(final?.currentPhase).toBe("complete");
      expect(final?.processingLock).toEqual({ locked: false, lockedAt: null });
      expect(world.evm.erc20Balance(Networks.Base, BRLA_ON_BASE, setup.destination)).toBe(setup.amountRaw);
    },
    30000
  );

  it(
    "lock respect: a fresh foreign lock is neither processed past nor clobbered",
    async () => {
      const setup = await setUpRegisteredRamp();
      scriptHappyWorld(setup);
      const foreignLockedAt = new Date();
      await RampState.update(
        { processingLock: { locked: true, lockedAt: foreignLockedAt } },
        { where: { id: setup.rampId } }
      );
      const sentBefore = world.evm.sentTransactions.length;

      await phaseProcessor.processRamp(setup.rampId);

      const final = await RampState.findByPk(setup.rampId);
      expect(final?.currentPhase).toBe("initial");
      expect(final?.processingLock.locked).toBe(true);
      expect(new Date(final?.processingLock.lockedAt as unknown as string).getTime()).toBe(foreignLockedAt.getTime());
      expect(world.evm.sentTransactions.length).toBe(sentBefore);
    },
    30000
  );

  it(
    "lock behavior: concurrent processRamp calls execute each phase exactly once",
    async () => {
      const setup = await setUpRegisteredRamp();
      scriptHappyWorld(setup);
      const pixOutBefore = world.brla.pixOutputTickets.length;

      await Promise.all([phaseProcessor.processRamp(setup.rampId), phaseProcessor.processRamp(setup.rampId)]);

      const final = await RampState.findByPk(setup.rampId);
      expect(final?.currentPhase).toBe("complete");
      expect(final?.processingLock).toEqual({ locked: false, lockedAt: null });
      // No duplicated phase execution: one mint ticket, one broadcast, one payout, a single clean history.
      expect(final?.phaseHistory.map(entry => entry.phase)).toEqual(HAPPY_PATH_PHASES);
      expect(world.brla.pixOutputTickets.length).toBe(pixOutBefore + 1);
      expect(submissionsOf(setup.signedTransfer)).toBe(1);
      expect(world.evm.erc20Balance(Networks.Base, BRLA_ON_BASE, setup.destination)).toBe(setup.amountRaw);
    },
    30000
  );
});
