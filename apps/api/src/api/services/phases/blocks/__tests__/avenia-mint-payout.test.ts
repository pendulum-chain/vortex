import { describe, expect, it, mock } from "bun:test";
import { AveniaPaymentMethod, BrlaApiError, BrlaCurrency, type PayInQuoteParams } from "@vortexfi/shared";
import { ReconciliationRequiredPhaseError, RecoverablePhaseError } from "../../../../errors/phase-error";
import { resolveMintPayout } from "../phases/avenia-mint/payout";

const SUBACCOUNT = "subaccount-1";
const QUOTE: PayInQuoteParams = {
  inputAmount: "100",
  inputCurrency: BrlaCurrency.BRLA,
  inputPaymentMethod: AveniaPaymentMethod.INTERNAL,
  inputThirdParty: false,
  outputCurrency: BrlaCurrency.BRLA,
  outputPaymentMethod: AveniaPaymentMethod.BASE,
  outputThirdParty: false,
  subAccountId: SUBACCOUNT
};

const holder = (countryTaxResidence: string) => ({
  accountInfo: { accountType: "INDIVIDUAL", countryTaxResidence, fullName: "TEST USER", name: "TEST USER" }
});
const aveniaError = (status: number) =>
  new BrlaApiError({ endpoint: "/v2/account/account-info", method: "GET", responseBody: "{}", status });

function avenia({
  quote = async () => ({ quoteToken: "quote-token" }),
  subaccountInfo = async () => holder("BRA")
}: { quote?: (params: PayInQuoteParams) => Promise<unknown>; subaccountInfo?: () => Promise<unknown> } = {}) {
  return { createPayInQuote: mock(quote), subaccountInfo: mock(subaccountInfo) };
}

describe("resolveMintPayout", () => {
  it("qualifies a Brazilian holder's wallet as domestic, with no purpose code and no extra quote", async () => {
    const brla = avenia();

    expect(await resolveMintPayout(brla as never, SUBACCOUNT, QUOTE)).toEqual({
      outputPurposeCode: undefined,
      walletQualification: { counterpartyCountry: "BR", counterpartyName: "TEST USER", isSelfCustody: true }
    });
    expect(brla.subaccountInfo).toHaveBeenCalledWith(SUBACCOUNT);
    expect(brla.createPayInQuote).not.toHaveBeenCalled();
  });

  it("checks the same-person purpose code on a quote for a holder abroad, and returns it for the real quote", async () => {
    const brla = avenia({ subaccountInfo: async () => holder("GBR") });

    expect(await resolveMintPayout(brla as never, SUBACCOUNT, QUOTE)).toEqual({
      outputPurposeCode: "67995",
      walletQualification: { counterpartyCountry: "GB", counterpartyName: "TEST USER", isSelfCustody: true }
    });
    expect(brla.createPayInQuote).toHaveBeenCalledWith({ ...QUOTE, outputPurposeCode: "67995" });
  });

  it.each([0, 408, 429, 503])("retries an account lookup that failed with status %d", async status => {
    const brla = avenia({
      subaccountInfo: async () => {
        throw aveniaError(status);
      }
    });

    const error = await resolveMintPayout(brla as never, SUBACCOUNT, QUOTE).catch(e => e);
    expect(error).toBeInstanceOf(RecoverablePhaseError);
    expect(error).not.toBeInstanceOf(ReconciliationRequiredPhaseError);
  });

  it.each([
    [
      "a lookup Avenia refused",
      async () => {
        throw aveniaError(404);
      }
    ],
    ["no account info", async () => ({})],
    ["a holder with no name", async () => ({ accountInfo: { accountType: "INDIVIDUAL", countryTaxResidence: "BRA" } })],
    ["an unknown tax residence", async () => holder("XXX")]
  ])("pauses the paid ramp for an operator on %s", async (_label, subaccountInfo) => {
    const brla = avenia({ subaccountInfo });

    await expect(resolveMintPayout(brla as never, SUBACCOUNT, QUOTE)).rejects.toBeInstanceOf(ReconciliationRequiredPhaseError);
  });

  it("pauses the paid ramp when Avenia refuses the purpose code, as for a payout above USD 50,000", async () => {
    const brla = avenia({
      quote: async () => {
        throw aveniaError(400);
      },
      subaccountInfo: async () => holder("GBR")
    });

    await expect(resolveMintPayout(brla as never, SUBACCOUNT, QUOTE)).rejects.toBeInstanceOf(ReconciliationRequiredPhaseError);
  });

  it("retries when the purpose-code quote fails for a transient reason", async () => {
    const brla = avenia({
      quote: async () => {
        throw aveniaError(503);
      },
      subaccountInfo: async () => holder("GBR")
    });

    const error = await resolveMintPayout(brla as never, SUBACCOUNT, QUOTE).catch(e => e);
    expect(error).toBeInstanceOf(RecoverablePhaseError);
    expect(error).not.toBeInstanceOf(ReconciliationRequiredPhaseError);
  });

  it("lets a cancelled phase stop without classifying the cancellation", async () => {
    const controller = new AbortController();
    const cancelled = new Error("phase abandoned");
    controller.abort(cancelled);

    await expect(resolveMintPayout(avenia() as never, SUBACCOUNT, QUOTE, controller.signal)).rejects.toBe(cancelled);
  });
});
