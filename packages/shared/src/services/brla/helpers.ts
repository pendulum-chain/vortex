import { toIsoAlpha2 } from "../../helpers/countryCodes";
import { AveniaAccountType, type AveniaSubaccountAccountInfo, type AveniaWalletQualification } from "./types";

export function verifyReferenceLabel(referenceLabel: string, memo: string): boolean {
  return referenceLabel === memo;
}

export function isValidReferenceLabel(label?: string): boolean {
  if (!label) return false;
  return label.length === 8;
}

type Quote = { id: string } | string;
export function generateReferenceLabel(quote: Quote): string {
  if (typeof quote === "string") {
    return quote.slice(0, 8);
  }
  return quote.id.slice(0, 8);
}

/**
 * Strips all non-digit characters from a tax ID so that
 * "758.444.017-77" and "75844401777" are stored/compared identically.
 */
export function normalizeTaxId(taxId: string): string {
  return taxId.replace(/\D/g, "");
}

export const CPF_REGEX = /^\d{3}(\.\d{3}){2}-\d{2}$|^\d{11}$/;
export const CNPJ_REGEX = /^(\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2})$/;

/**
 * Checks if all digits in a string are the same (e.g., "11111111111")
 */
function hasAllSameDigits(digits: string): boolean {
  if (digits.length === 0) return false;
  const firstDigit = digits[0];
  return digits.split("").every(d => d === firstDigit);
}

/**
 * Checks if digits form an ascending sequence (e.g., "12345678901" or "01234567890")
 */
function isAscendingSequence(digits: string): boolean {
  for (let i = 1; i < digits.length; i++) {
    const prev = parseInt(digits[i - 1], 10);
    const curr = parseInt(digits[i], 10);
    // Allow wrap-around from 9 to 0
    if (curr !== (prev + 1) % 10) {
      return false;
    }
  }
  return true;
}

/**
 * Checks if digits form a descending sequence (e.g., "98765432109" or "10987654321")
 */
function isDescendingSequence(digits: string): boolean {
  for (let i = 1; i < digits.length; i++) {
    const prev = parseInt(digits[i - 1], 10);
    const curr = parseInt(digits[i], 10);
    // Allow wrap-around from 0 to 9
    if (curr !== (prev - 1 + 10) % 10) {
      return false;
    }
  }
  return true;
}

/**
 * Checks if the input contains a trivial pattern (all same digits or sequential)
 */
function isTrivialPattern(input: string): boolean {
  // Extract only digits
  const digits = input.replace(/\D/g, "");
  if (digits.length === 0) return false;

  return hasAllSameDigits(digits) || isAscendingSequence(digits) || isDescendingSequence(digits);
}

/**
 * Computes a Brazilian mod-11 verifier digit over `digits` using the given weights.
 */
function mod11CheckDigit(digits: string, weights: number[]): number {
  const sum = weights.reduce((acc, weight, i) => acc + parseInt(digits[i], 10) * weight, 0);
  const remainder = sum % 11;
  return remainder < 2 ? 0 : 11 - remainder;
}

const CPF_FIRST_WEIGHTS = [10, 9, 8, 7, 6, 5, 4, 3, 2];
const CPF_SECOND_WEIGHTS = [11, 10, 9, 8, 7, 6, 5, 4, 3, 2];

const CNPJ_FIRST_WEIGHTS = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
const CNPJ_SECOND_WEIGHTS = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];

export function isValidCnpj(cnpj: string): boolean {
  if (!CNPJ_REGEX.test(cnpj)) return false;
  if (isTrivialPattern(cnpj)) return false;

  const digits = cnpj.replace(/\D/g, "");
  if (mod11CheckDigit(digits, CNPJ_FIRST_WEIGHTS) !== parseInt(digits[12], 10)) return false;
  if (mod11CheckDigit(digits, CNPJ_SECOND_WEIGHTS) !== parseInt(digits[13], 10)) return false;
  return true;
}

export function isValidCpf(cpf: string): boolean {
  if (!CPF_REGEX.test(cpf)) return false;
  if (isTrivialPattern(cpf)) return false;

  const digits = cpf.replace(/\D/g, "");
  if (mod11CheckDigit(digits, CPF_FIRST_WEIGHTS) !== parseInt(digits[9], 10)) return false;
  if (mod11CheckDigit(digits, CPF_SECOND_WEIGHTS) !== parseInt(digits[10], 10)) return false;
  return true;
}

const COUNTERPARTY_NAME_MAX_LENGTH = 100;

/**
 * Wallet qualification for a ticket that pays out to a wallet the Avenia account holder controls
 * itself: a ramp's ephemeral (its key is created in the user's browser and the user presigns its
 * transactions) or one of the company's own treasury wallets. The counterparty is therefore the
 * account holder, the wallet is self-custodied, and its country is the holder's tax residence.
 */
export function selfCustodyWalletQualification(
  account: Pick<AveniaSubaccountAccountInfo, "accountType" | "countryTaxResidence" | "fullName" | "name">
): AveniaWalletQualification {
  // Avenia leaves `name` empty on some accounts (the main company account among them) and fills `fullName`.
  const counterpartyName = (account.fullName || account.name || "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, COUNTERPARTY_NAME_MAX_LENGTH)
    .trim();
  if (!counterpartyName) {
    throw new Error("Avenia account has no name to declare as the wallet counterparty");
  }
  const counterpartyCountry = toIsoAlpha2(account.countryTaxResidence);
  if (!counterpartyCountry) {
    throw new Error(`Avenia account tax residence '${account.countryTaxResidence}' is not an ISO 3166-1 country code`);
  }

  return {
    counterpartyCountry,
    counterpartyName,
    isSelfCustody: true,
    // Required abroad for a company and rejected for an individual. The wallet is the company's own.
    ...(counterpartyCountry !== "BR" && account.accountType === AveniaAccountType.COMPANY ? { isSameEconomicGroup: true } : {})
  };
}

/**
 * Avenia's purpose code for "transfer between accounts of the same person (natural or legal)". It only
 * exists in the table for payouts up to USD 50,000 (band UP_TO_50K): a larger payout quoted with it is
 * refused with 400.
 */
export const AVENIA_SELF_TRANSFER_PURPOSE_CODE = "67995";

/**
 * Purpose code for a payout to the account holder's own wallet. Avenia treats an on-chain payout as
 * international unless the wallet's counterpartyCountry is BR, and refuses the ticket of an
 * international payout whose quote carries no outputPurposeCode. A domestic payout must carry none.
 */
export function payoutPurposeCode(qualification: Pick<AveniaWalletQualification, "counterpartyCountry">): string | undefined {
  return qualification.counterpartyCountry === "BR" ? undefined : AVENIA_SELF_TRANSFER_PURPOSE_CODE;
}
