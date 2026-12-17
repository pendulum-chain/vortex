import {afterEach, describe, expect, mock, spyOn, test} from "bun:test";
import {BrlaApiService} from "@vortexfi/shared";
import Big from "big.js";
import {createUsdcBaseRebalanceState, UsdcBaseRebalancePhase} from "../../services/stateManager.ts";
import {NonceManager} from "../../utils/nonce.ts";
import {
  aveniaCreateSwapToUsdcBaseTicket,
  ensurePolygonBrlaAvailableForSquidSwap,
  recoverAveniaPolygonTransferFromBalance,
  recoverSquidUsdcOutputFromBaseBalance,
  resetFailedNablaSwapOnResume,
  resetFailedSquidRouterSwapOnResume,
  sendNablaApproveAndSwap
} from "./steps.ts";

describe("USDC Base SquidRouter steps", () => {
  test("clears a persisted Nabla swap when the Base receipt failed", async () => {
    const state = createUsdcBaseRebalanceState("1000000000", UsdcBaseRebalancePhase.NablaApprove);
    state.nablaSwapHash = "0xfailed";

    const savedStates: Array<{ nablaSwapHash: string | null }> = [];
    const stateManager = {
      saveState: async () => {
        savedStates.push({ nablaSwapHash: state.nablaSwapHash });
      }
    };
    const publicClient = {
      getTransactionReceipt: async () => ({ status: "reverted" as const })
    };

    await expect(resetFailedNablaSwapOnResume("0xfailed", state, stateManager, publicClient)).resolves.toBe(true);
    expect(state.nablaSwapHash).toBeNull();
    expect(savedStates).toEqual([{ nablaSwapHash: null }]);
  });

  test("keeps a persisted Nabla swap when the Base receipt succeeded", async () => {
    const state = createUsdcBaseRebalanceState("1000000000", UsdcBaseRebalancePhase.NablaApprove);
    state.nablaSwapHash = "0xsuccess";

    const stateManager = {
      saveState: async () => {
        throw new Error("successful receipts should not rewrite state");
      }
    };
    const publicClient = {
      getTransactionReceipt: async () => ({ status: "success" as const })
    };

    await expect(resetFailedNablaSwapOnResume("0xsuccess", state, stateManager, publicClient)).resolves.toBe(false);
    expect(state.nablaSwapHash).toBe("0xsuccess");
  });

  test("clears a stale persisted Nabla swap when the Base receipt is missing", async () => {
    const state = createUsdcBaseRebalanceState("1000000000", UsdcBaseRebalancePhase.NablaApprove);
    state.nablaSwapHash = "0xmissing";
    state.updatedTime = new Date(Date.now() - 16 * 60_000).toISOString();

    const savedStates: Array<{ nablaSwapHash: string | null }> = [];
    const stateManager = {
      saveState: async () => {
        savedStates.push({ nablaSwapHash: state.nablaSwapHash });
      }
    };
    const publicClient = {
      getTransactionReceipt: async () => {
        throw new Error("Transaction not found");
      }
    };

    await expect(resetFailedNablaSwapOnResume("0xmissing", state, stateManager, publicClient)).resolves.toBe(true);
    expect(state.nablaSwapHash).toBeNull();
    expect(savedStates).toEqual([{ nablaSwapHash: null }]);
  });

  test("keeps a fresh persisted Nabla swap when the Base receipt is temporarily missing", async () => {
    const state = createUsdcBaseRebalanceState("1000000000", UsdcBaseRebalancePhase.NablaApprove);
    state.nablaSwapHash = "0xmissing";

    const stateManager = {
      saveState: async () => {
        throw new Error("fresh missing receipts should not rewrite state");
      }
    };
    const publicClient = {
      getTransactionReceipt: async () => {
        throw new Error("Transaction not found");
      }
    };

    await expect(resetFailedNablaSwapOnResume("0xmissing", state, stateManager, publicClient)).rejects.toThrow(
      "Transaction not found"
    );
    expect(state.nablaSwapHash).toBe("0xmissing");
  });

  test("clears a persisted SquidRouter swap when the Polygon receipt failed", async () => {
    const state = createUsdcBaseRebalanceState("1000000000", UsdcBaseRebalancePhase.SquidRouterApproveAndSwap);
    state.squidRouterSwapHash = "0xfailed";
    state.squidRouterQuoteUsdc = "999060253";

    const savedStates: Array<{ squidRouterQuoteUsdc: string | null; squidRouterSwapHash: string | null }> = [];
    const stateManager = {
      saveState: async () => {
        savedStates.push({ squidRouterQuoteUsdc: state.squidRouterQuoteUsdc, squidRouterSwapHash: state.squidRouterSwapHash });
      }
    };
    const publicClient = {
      waitForTransactionReceipt: async () => ({ status: "reverted" })
    };

    await expect(
      resetFailedSquidRouterSwapOnResume("0xfailed", state, stateManager, publicClient as never)
    ).resolves.toBe(true);
    expect(state.squidRouterSwapHash).toBeNull();
    expect(state.squidRouterQuoteUsdc).toBeNull();
    expect(savedStates).toEqual([{ squidRouterQuoteUsdc: null, squidRouterSwapHash: null }]);
  });

  test("keeps a persisted SquidRouter swap when the Polygon receipt succeeded", async () => {
    const state = createUsdcBaseRebalanceState("1000000000", UsdcBaseRebalancePhase.SquidRouterApproveAndSwap);
    state.squidRouterSwapHash = "0xsuccess";
    state.squidRouterQuoteUsdc = "999060253";

    const stateManager = {
      saveState: async () => {
        throw new Error("successful receipts should not rewrite state");
      }
    };
    const publicClient = {
      waitForTransactionReceipt: async () => ({ status: "success" })
    };

    await expect(
      resetFailedSquidRouterSwapOnResume("0xsuccess", state, stateManager, publicClient as never)
    ).resolves.toBe(false);
    expect(state.squidRouterSwapHash).toBe("0xsuccess");
    expect(state.squidRouterQuoteUsdc).toBe("999060253");
  });

  test("recovers SquidRouter output from Base USDC balance delta", async () => {
    const state = createUsdcBaseRebalanceState("1000000000", UsdcBaseRebalancePhase.SquidRouterApproveAndSwap);
    state.squidRouterQuoteUsdc = "999000000";

    const savedStates: Array<{ squidRouterQuoteUsdc: string | null }> = [];
    const stateManager = {
      saveState: async () => {
        savedStates.push({ squidRouterQuoteUsdc: state.squidRouterQuoteUsdc });
      }
    };

    await expect(
      recoverSquidUsdcOutputFromBaseBalance(
        "999000000",
        "1000000",
        state,
        stateManager,
        async () => "999500000"
      )
    ).resolves.toBe("998500000");
    expect(state.squidRouterQuoteUsdc).toBe("998500000");
    expect(savedStates).toEqual([{ squidRouterQuoteUsdc: "998500000" }]);
  });

  test("recovers SquidRouter output with a missing Squid quote using the persisted Avenia quote", async () => {
    const state = createUsdcBaseRebalanceState("1000000000", UsdcBaseRebalancePhase.SquidRouterApproveAndSwap);
    state.aveniaQuoteUsdc = "997124681";
    state.squidRouterQuoteUsdc = null;

    const savedStates: Array<{ squidRouterQuoteUsdc: string | null }> = [];
    const stateManager = {
      saveState: async () => {
        savedStates.push({ squidRouterQuoteUsdc: state.squidRouterQuoteUsdc });
      }
    };

    await expect(
      recoverSquidUsdcOutputFromBaseBalance(null, "22337450", state, stateManager, async () => "1021377450")
    ).resolves.toBe("999040000");
    expect(state.squidRouterQuoteUsdc as string | null).toBe("999040000");
    expect(savedStates).toEqual([{ squidRouterQuoteUsdc: "999040000" }]);
  });

  test("recovers a SquidRouter fill below the quote but within the route slippage", async () => {
    // Production run of 2026-10-09: quoted 1001.046291 USDC, filled 995.188613 USDC on top of 103.860411 USDC.
    const state = createUsdcBaseRebalanceState("1000000000", UsdcBaseRebalancePhase.SquidRouterApproveAndSwap);
    state.squidRouterQuoteUsdc = "1001046291";

    const stateManager = { saveState: async () => {} };

    await expect(
      recoverSquidUsdcOutputFromBaseBalance("1001046291", "103860411", state, stateManager, async () => "1099049024")
    ).resolves.toBe("995188613");
    expect(state.squidRouterQuoteUsdc).toBe("995188613");
  });

  test("does not recover SquidRouter output when Base USDC delta is below the route slippage floor", async () => {
    const state = createUsdcBaseRebalanceState("1000000000", UsdcBaseRebalancePhase.SquidRouterApproveAndSwap);
    state.squidRouterQuoteUsdc = "999000000";

    const stateManager = {
      saveState: async () => {
        throw new Error("insufficient recovery delta should not rewrite state");
      }
    };

    await expect(
      recoverSquidUsdcOutputFromBaseBalance(
        "999000000",
        "1000000",
        state,
        stateManager,
        async () => "950000000"
      )
    ).resolves.toBeNull();
    expect(state.squidRouterQuoteUsdc).toBe("999000000");
  });

  test("blocks SquidRouter swaps when Polygon BRLA is below the required input", () => {
    expect(() => ensurePolygonBrlaAvailableForSquidSwap("499999999999999999999", "500000000000000000000")).toThrow(
      "Insufficient Polygon BRLA"
    );
    expect(() => ensurePolygonBrlaAvailableForSquidSwap("500000000000000000000", "500000000000000000000")).not.toThrow();
  });

  test("recovers Avenia Polygon transfer from BRLA balance delta", async () => {
    const state = createUsdcBaseRebalanceState("1000000000", UsdcBaseRebalancePhase.AveniaTransferToPolygon);
    const savedStates: Array<{ brlaAmountDecimal: string | null; brlaAmountRaw: string | null }> = [];
    const stateManager = {
      saveState: async () => {
        savedStates.push({ brlaAmountDecimal: state.brlaAmountDecimal, brlaAmountRaw: state.brlaAmountRaw });
      }
    };

    await expect(
      recoverAveniaPolygonTransferFromBalance(
        "5229427423000000000000",
        "4045105000000000000",
        state,
        stateManager,
        async () => "5233472528000000000000"
      )
    ).resolves.toBe("5229427423000000000000");
    expect(state.brlaAmountRaw).toBe("5229427423000000000000");
    expect(state.brlaAmountDecimal).toBe("5229.427423");
    expect(savedStates).toEqual([{ brlaAmountDecimal: "5229.427423", brlaAmountRaw: "5229427423000000000000" }]);
  });

  test("does not recover Avenia Polygon transfer when BRLA delta is below tolerance", async () => {
    const state = createUsdcBaseRebalanceState("1000000000", UsdcBaseRebalancePhase.AveniaTransferToPolygon);
    const stateManager = {
      saveState: async () => {
        throw new Error("insufficient recovery delta should not rewrite state");
      }
    };

    await expect(
      recoverAveniaPolygonTransferFromBalance(
        "5229427423000000000000",
        "4045105000000000000",
        state,
        stateManager,
        async () => "4900000000000000000000"
      )
    ).resolves.toBeNull();
    expect(state.brlaAmountRaw).toBeNull();
    expect(state.brlaAmountDecimal).toBeNull();
  });
});

describe("sendNablaApproveAndSwap", () => {
  const approve = { data: "0xapprovedata", gas: "50000", maxFeePerGas: "0", maxPriorityFeePerGas: "0", nonce: 0, to: "0xtoken", value: "0" } as const;
  const swap = { data: "0xswapdata", gas: "300000", maxFeePerGas: "0", maxPriorityFeePerGas: "0", nonce: 0, to: "0xrouter", value: "0" } as const;

  function setup(receiptStatus: "success" | "reverted" = "success") {
    const events: string[] = [];
    const sent: Array<Record<string, unknown>> = [];
    const publicClient = {
      estimateFeesPerGas: async () => {
        events.push("estimate");
        return { maxFeePerGas: 7n, maxPriorityFeePerGas: 2n };
      },
      waitForTransactionReceipt: async ({ hash }: { hash: string }) => {
        events.push(`confirm:${hash}`);
        return { status: receiptStatus };
      }
    };
    const walletClient = {
      account: { address: "0xexecutor" },
      sendTransaction: async (tx: Record<string, unknown>) => {
        sent.push(tx);
        events.push(`send:${tx.to}`);
        return `0xhash${sent.length}`;
      }
    };
    const params = {
      approve,
      baseNonce: new NonceManager(5),
      existingApproveHash: null as string | null,
      label: "Nabla",
      onApproveSent: async (hash: string) => {
        events.push(`persist-approve:${hash}`);
      },
      onSwapSent: async (hash: string) => {
        events.push(`persist-swap:${hash}`);
      },
      publicClient: publicClient as never,
      swap,
      walletClient: walletClient as never
    };
    return { events, params, sent };
  }

  test("sends the approve, waits for it, then sends the swap with the next nonce", async () => {
    const { events, params, sent } = setup();

    await expect(sendNablaApproveAndSwap(params)).resolves.toEqual({ approveHash: "0xhash1", swapHash: "0xhash2" });

    expect(events).toEqual([
      "estimate",
      "send:0xtoken",
      "persist-approve:0xhash1",
      "confirm:0xhash1",
      "estimate",
      "send:0xrouter",
      "persist-swap:0xhash2"
    ]);
    expect(sent[0]).toMatchObject({
      account: { address: "0xexecutor" },
      data: "0xapprovedata",
      gas: 50000n,
      maxFeePerGas: 7n,
      maxPriorityFeePerGas: 2n,
      nonce: 5,
      to: "0xtoken",
      value: 0n
    });
    expect(sent[1]).toMatchObject({ data: "0xswapdata", gas: 300000n, nonce: 6, to: "0xrouter", value: 0n });
    expect((sent[0]?.chain as { id: number }).id).toBe(8453);
  });

  test("reuses a recorded approve hash instead of sending a new approve", async () => {
    const { events, params, sent } = setup();

    await expect(sendNablaApproveAndSwap({ ...params, existingApproveHash: "0xapproved" })).resolves.toEqual({
      approveHash: "0xapproved",
      swapHash: "0xhash1"
    });

    expect(events).toEqual(["confirm:0xapproved", "estimate", "send:0xrouter", "persist-swap:0xhash1"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ nonce: 5, to: "0xrouter" });
  });

  test("does not send the swap when the approve did not succeed", async () => {
    const { events, params, sent } = setup("reverted");

    await expect(sendNablaApproveAndSwap(params)).rejects.toThrow("Error waiting for transaction confirmation");

    expect(sent).toHaveLength(1);
    expect(events).not.toContain("send:0xrouter");
    expect(events.some(event => event.startsWith("persist-swap"))).toBe(false);
  });
});

describe("aveniaCreateSwapToUsdcBaseTicket", () => {
  afterEach(() => mock.restore());

  function avenia(countryTaxResidence: string) {
    const createOnchainSwapQuote = mock(async () => ({outputAmount: "19.5", quoteToken: "quote-token"}));
    const createOnchainSwapTicket = mock(async () => ({id: "ticket-1"}));
    spyOn(BrlaApiService, "getInstance").mockReturnValue({
      createOnchainSwapQuote,
      createOnchainSwapTicket,
      getMainAccountInfo: async () => ({
        accountInfo: {accountType: "COMPANY", countryTaxResidence, fullName: "Example Company", name: ""}
      })
    } as never);
    return {createOnchainSwapQuote, createOnchainSwapTicket};
  }

  test("quotes a payout to the company's wallet in Brazil without a purpose code", async () => {
    const {createOnchainSwapQuote} = avenia("BRA");

    await aveniaCreateSwapToUsdcBaseTicket(new Big(100), "0x00000000000000000000000000000000000000bb");
    expect(createOnchainSwapQuote).toHaveBeenCalledWith(expect.objectContaining({outputPurposeCode: undefined}));
  });

  test("quotes a payout abroad with the same-person purpose code Avenia requires, and qualifies the wallet", async () => {
    const {createOnchainSwapQuote, createOnchainSwapTicket} = avenia("GBR");

    await aveniaCreateSwapToUsdcBaseTicket(new Big(100), "0x00000000000000000000000000000000000000bb");
    expect(createOnchainSwapQuote).toHaveBeenCalledWith(expect.objectContaining({outputPurposeCode: "67995"}));
    expect(createOnchainSwapTicket).toHaveBeenCalledWith(
      expect.objectContaining({
        ticketBlockchainOutput: expect.objectContaining({counterpartyCountry: "GB", isSameEconomicGroup: true, isSelfCustody: true})
      })
    );
  });
});
