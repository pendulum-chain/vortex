import {
  type AveniaWalletQualification,
  BrlaApiError,
  type BrlaApiService,
  type PayInQuoteParams,
  payoutPurposeCode,
  selfCustodyWalletQualification
} from "@vortexfi/shared";
import { ReconciliationRequiredPhaseError, RecoverablePhaseError } from "../../../../../errors/phase-error";
import { abortableCall } from "../../core/cancellation";

export interface MintPayout {
  /** Sent on the quote. Set only for a payout wallet outside Brazil. */
  outputPurposeCode?: string;
  /** Sent on the ticket: who owns the payout wallet. */
  walletQualification: AveniaWalletQualification;
}

/** No answer, a timeout, rate limiting or a server error: asking again later can succeed. */
export function isTransientAveniaError(error: unknown): boolean {
  return (
    error instanceof BrlaApiError && (error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500)
  );
}

function payoutError(error: unknown, signal: AbortSignal | undefined, context: string): unknown {
  if (signal?.aborted) return error;
  const detail = error instanceof Error ? error.message : String(error);
  return isTransientAveniaError(error)
    ? new RecoverablePhaseError(`BrlaOnrampMintExecutor: ${context}: ${detail}`)
    : new ReconciliationRequiredPhaseError(`BrlaOnrampMintExecutor: ${context}: ${detail}`);
}

/**
 * What the mint ticket must say about its payout wallet, read before the financial operation so that a failure
 * here leaves no attempt in an unknown state. The Pix deposit is already credited, so nothing here fails the
 * ramp: a provider hiccup is retried, and anything no ticket can be built from pauses the ramp for an operator.
 *
 * A wallet outside Brazil needs a purpose code on the quote. The same-person transfer code only covers payouts
 * up to USD 50,000, so the quote is tried with it here first: Avenia refuses a larger one with 400.
 */
export async function resolveMintPayout(
  brlaApiService: Pick<BrlaApiService, "createPayInQuote" | "subaccountInfo">,
  subAccountId: string,
  quote: PayInQuoteParams,
  signal?: AbortSignal
): Promise<MintPayout> {
  let walletQualification: AveniaWalletQualification;
  try {
    const subaccount = await abortableCall(signal, () => brlaApiService.subaccountInfo(subAccountId));
    if (!subaccount?.accountInfo) {
      throw new Error(`no account info for subaccount ${subAccountId}`);
    }
    walletQualification = selfCustodyWalletQualification(subaccount.accountInfo);
  } catch (error) {
    throw payoutError(error, signal, "cannot qualify the payout wallet");
  }

  const outputPurposeCode = payoutPurposeCode(walletQualification);
  if (outputPurposeCode) {
    try {
      await abortableCall(signal, () => brlaApiService.createPayInQuote({ ...quote, outputPurposeCode }));
    } catch (error) {
      throw payoutError(
        error,
        signal,
        `Avenia refused purpose code ${outputPurposeCode} for a payout to a wallet in ${walletQualification.counterpartyCountry} (the code only covers up to USD 50,000)`
      );
    }
  }
  return { outputPurposeCode, walletQualification };
}
