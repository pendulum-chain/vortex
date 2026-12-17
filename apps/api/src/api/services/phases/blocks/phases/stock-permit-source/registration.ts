import { EvmClientManager, EvmToken, RampDirection, sanitizeRpcErrorMessage } from "@vortexfi/shared";
import httpStatus from "http-status";
import { Op, type Transaction } from "sequelize";
import { BaseError, erc20Abi, isAddress, parseUnits } from "viem";
import sequelize from "../../../../../../config/database";
import logger from "../../../../../../config/logger";
import { RAMP_START_EXPIRATION_TIME_SECONDS } from "../../../../../../constants/constants";
import RampState from "../../../../../../models/rampState.model";
import { APIError } from "../../../../../errors/api-error";
import { validateOfframpQuote } from "../../core/offramp-validation";
import { isBaseUsdcRobinhoodRoute, STOCK_USDC_MIN_BUY } from "../../core/robinhood-stocks";
import type { RegisterCtx, RegistrationResult } from "../../core/types";
import type { StockPermitSourceMetadata } from "./simulation";
import { stockSourcePin } from "./source";

export interface StockPermitSourceRegistrationInput extends Record<string, unknown> {
  walletAddress?: string;
  destinationAddress?: string;
}

export interface StockPermitSourceRegistrationFacts {
  owner: string;
}

/**
 * The stock sale, if any, that this account still has open: every non-terminal one except an unstarted one whose start
 * window has closed. Only the account is matched: registration does not prove control of the wallet, so another
 * account's sale from it neither blocks nor is revealed to this one.
 */
async function findActiveStockSale(userId: string, transaction?: Transaction): Promise<string | null> {
  if (transaction) {
    await sequelize.query("SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))", {
      replacements: { key: `stocks:sell:user:${userId}` },
      transaction
    });
  }
  const ramp = await RampState.findOne({
    attributes: ["id"],
    ...(transaction ? { transaction } : {}),
    where: {
      [Op.and]: [
        sequelize.literal("state->'blockState'->'stockPermitSource' IS NOT NULL"),
        { userId },
        { currentPhase: { [Op.notIn]: ["complete", "failed", "timedOut"] } },
        {
          [Op.or]: [
            { currentPhase: { [Op.ne]: "initial" } },
            { createdAt: { [Op.gt]: new Date(Date.now() - RAMP_START_EXPIRATION_TIME_SECONDS * 1000) } }
          ]
        }
      ]
    }
  });
  return ramp?.id ?? null;
}

/** A started sale that fails may have spent the funding wallet's gas, so an account gets this many a day. */
const MAX_STARTED_FAILED_SALES_PER_DAY = 3;

/**
 * This account's sales registered in the last day that were started (left `initial`) and then failed. Funding is sent
 * in `fundEphemeral`, and a sale can still fail there after it was sent, so every started sale counts.
 */
function countStartedFailedStockSales(userId: string, transaction?: Transaction): Promise<number> {
  return RampState.count({
    ...(transaction ? { transaction } : {}),
    where: {
      [Op.and]: [
        sequelize.literal("state->'blockState'->'stockPermitSource' IS NOT NULL"),
        sequelize.literal(`jsonb_path_exists(phase_history, '$[*] ? (@.phase != "initial")')`),
        { userId },
        { currentPhase: "failed" },
        { createdAt: { [Op.gt]: new Date(Date.now() - 24 * 60 * 60 * 1000) } }
      ]
    }
  });
}

export type ReadUsdcBalance = (owner: `0x${string}`) => Promise<bigint>;

function readBaseUsdcBalance(owner: `0x${string}`): Promise<bigint> {
  const { address, network } = stockSourcePin(EvmToken.USDC);
  return EvmClientManager.getInstance()
    .getClient(network)
    .readContract({ abi: erc20Abi, address, args: [owner], functionName: "balanceOf" });
}

/**
 * The buyer's permit moves exactly this amount, so it must be the quoted input and at least the buy minimum, and the
 * wallet must already hold it. A balance that cannot be read lets registration through: `fundEphemeral` checks again
 * before any gas is spent.
 */
async function assertBuyerCanPay(
  ctx: RegisterCtx<StockPermitSourceMetadata, StockPermitSourceRegistrationInput>,
  owner: `0x${string}`,
  readBalance: ReadUsdcBalance
): Promise<void> {
  const amountRaw = BigInt(ctx.metadata.amountRaw);
  if (amountRaw < parseUnits(STOCK_USDC_MIN_BUY, 6) || amountRaw !== parseUnits(String(ctx.quote.inputAmount), 6)) {
    throw new APIError({ isPublic: true, message: "This quote is invalid. Please request a new quote.", status: 400 });
  }
  let balance: bigint;
  try {
    balance = await readBalance(owner);
  } catch (error) {
    // A viem error's full message carries the RPC URL, and with it the provider key: log its short form only.
    const reason = error instanceof BaseError ? error.shortMessage : error instanceof Error ? error.message : String(error);
    logger.warn(`StockPermitSource: USDC balance read failed at registration: ${sanitizeRpcErrorMessage(reason)}`);
    return;
  }
  if (balance < amountRaw) {
    throw new APIError({ isPublic: true, message: "The wallet holds less USDC than this order needs.", status: 400 });
  }
}

export async function registerStockPermitSource(
  ctx: RegisterCtx<StockPermitSourceMetadata, StockPermitSourceRegistrationInput>,
  readBalance: ReadUsdcBalance = readBaseUsdcBalance
): Promise<RegistrationResult<StockPermitSourceRegistrationFacts, StockPermitSourceMetadata>> {
  const { walletAddress } = ctx.input;
  if (!walletAddress) {
    throw new APIError({ message: "walletAddress is required for offramping", status: httpStatus.BAD_REQUEST });
  }
  if (!isAddress(walletAddress, { strict: false })) {
    throw new APIError({ message: "walletAddress is not a valid EVM address", status: httpStatus.BAD_REQUEST });
  }
  if (isBaseUsdcRobinhoodRoute(ctx.quote)) {
    if (walletAddress.toLowerCase() !== ctx.input.destinationAddress?.toLowerCase()) {
      throw new APIError({ message: "Stock USDC funding and delivery must use the same wallet", status: 400 });
    }
    if (ctx.quote.rampType === RampDirection.BUY) {
      await assertBuyerCanPay(ctx, walletAddress as `0x${string}`, readBalance);
    }
  } else {
    validateOfframpQuote(ctx.quote as Parameters<typeof validateOfframpQuote>[0], [...ctx.signingAccounts], {
      requireSubstrateEphemeral: false
    });
  }
  const activeRampId = await findActiveStockSale(ctx.authenticatedUser.id, ctx.transaction);
  if (activeRampId) {
    throw new APIError({
      isPublic: true,
      message: `A stock sale is already in progress (${activeRampId}); wait for it to finish before starting another`,
      status: httpStatus.CONFLICT
    });
  }
  if ((await countStartedFailedStockSales(ctx.authenticatedUser.id, ctx.transaction)) >= MAX_STARTED_FAILED_SALES_PER_DAY) {
    throw new APIError({
      isPublic: true,
      message: "Too many stock sales failed in the last 24 hours; try again later",
      status: httpStatus.TOO_MANY_REQUESTS
    });
  }
  return { facts: { owner: walletAddress } };
}
