import { describe, expect, it } from "bun:test";
import { toIsoAlpha2 } from "../../helpers/countryCodes";
import {
  AVENIA_SELF_TRANSFER_PURPOSE_CODE,
  isValidCnpj,
  isValidCpf,
  normalizeTaxId,
  payoutPurposeCode,
  selfCustodyWalletQualification
} from "./helpers";
import { AveniaAccountType } from "./types";

describe("isValidCpf", () => {
  it("accepts a checksum-valid CPF in digits-only and formatted form", () => {
    expect(isValidCpf("52998224725")).toBe(true);
    expect(isValidCpf("529.982.247-25")).toBe(true);
    expect(isValidCpf("04821536951")).toBe(true);
  });

  it("rejects CPFs with wrong check digits", () => {
    expect(isValidCpf("52998224724")).toBe(false);
    expect(isValidCpf("529.982.247-24")).toBe(false);
    // shape-valid, non-trivial, but the verifier digits don't match
    expect(isValidCpf("12345678900")).toBe(false);
  });

  it("rejects trivial patterns", () => {
    expect(isValidCpf("11111111111")).toBe(false);
    expect(isValidCpf("00000000000")).toBe(false);
    expect(isValidCpf("12345678901")).toBe(false);
    expect(isValidCpf("98765432109")).toBe(false);
  });

  it("rejects malformed inputs", () => {
    expect(isValidCpf("")).toBe(false);
    expect(isValidCpf("5299822472")).toBe(false);
    expect(isValidCpf("529982247255")).toBe(false);
    expect(isValidCpf("529.982.24725")).toBe(false);
    expect(isValidCpf("abc.def.ghi-jk")).toBe(false);
    // a valid CNPJ is not a CPF
    expect(isValidCpf("12345678000195")).toBe(false);
  });
});

describe("isValidCnpj", () => {
  it("accepts a checksum-valid CNPJ in digits-only and formatted form", () => {
    expect(isValidCnpj("12345678000195")).toBe(true);
    expect(isValidCnpj("12.345.678/0001-95")).toBe(true);
    expect(isValidCnpj("11222333000181")).toBe(true);
    expect(isValidCnpj("11.222.333/0001-81")).toBe(true);
  });

  it("rejects CNPJs with wrong check digits", () => {
    expect(isValidCnpj("12345678000199")).toBe(false);
    expect(isValidCnpj("12.345.678/0001-99")).toBe(false);
    expect(isValidCnpj("11222333000182")).toBe(false);
  });

  it("rejects trivial patterns", () => {
    expect(isValidCnpj("11111111111111")).toBe(false);
    expect(isValidCnpj("00000000000000")).toBe(false);
  });

  it("rejects malformed inputs", () => {
    expect(isValidCnpj("")).toBe(false);
    expect(isValidCnpj("1234567800019")).toBe(false);
    expect(isValidCnpj("123456780001955")).toBe(false);
    // a valid CPF is not a CNPJ
    expect(isValidCnpj("52998224725")).toBe(false);
  });
});

describe("normalizeTaxId", () => {
  it("strips all non-digit characters", () => {
    expect(normalizeTaxId("529.982.247-25")).toBe("52998224725");
    expect(normalizeTaxId("12.345.678/0001-95")).toBe("12345678000195");
    expect(normalizeTaxId("52998224725")).toBe("52998224725");
  });
});

describe("toIsoAlpha2", () => {
  it("maps alpha-3 tax residences Avenia reports to alpha-2", () => {
    expect(toIsoAlpha2("BRA")).toBe("BR");
    expect(toIsoAlpha2("GBR")).toBe("GB");
    expect(toIsoAlpha2("USA")).toBe("US");
    expect(toIsoAlpha2("DEU")).toBe("DE");
    expect(toIsoAlpha2("ARG")).toBe("AR");
  });

  it("accepts alpha-2 and any case, rejects unknown codes", () => {
    expect(toIsoAlpha2("br")).toBe("BR");
    expect(toIsoAlpha2(" bra ")).toBe("BR");
    expect(toIsoAlpha2("XYZ")).toBeUndefined();
    expect(toIsoAlpha2("ZZ")).toBeUndefined();
    expect(toIsoAlpha2("")).toBeUndefined();
    expect(toIsoAlpha2(undefined)).toBeUndefined();
  });
});

describe("selfCustodyWalletQualification", () => {
  it("declares a Brazilian individual's own wallet as domestic self-custody", () => {
    expect(
      selfCustodyWalletQualification({
        accountType: AveniaAccountType.INDIVIDUAL,
        countryTaxResidence: "BRA",
        fullName: "FABIO EXAMPLE",
        name: "FABIO EXAMPLE"
      })
    ).toEqual({ counterpartyCountry: "BR", counterpartyName: "FABIO EXAMPLE", isSelfCustody: true });
  });

  it("uses fullName when name is empty and marks a foreign company's own wallet as same economic group", () => {
    expect(
      selfCustodyWalletQualification({
        accountType: AveniaAccountType.COMPANY,
        countryTaxResidence: "GBR",
        fullName: "Example Ltd",
        name: ""
      })
    ).toEqual({ counterpartyCountry: "GB", counterpartyName: "Example Ltd", isSameEconomicGroup: true, isSelfCustody: true });
  });

  it("never sends isSameEconomicGroup for an individual abroad", () => {
    expect(
      selfCustodyWalletQualification({
        accountType: AveniaAccountType.INDIVIDUAL,
        countryTaxResidence: "USA",
        fullName: "Jane Doe",
        name: "Jane Doe"
      })
    ).toEqual({ counterpartyCountry: "US", counterpartyName: "Jane Doe", isSelfCustody: true });
  });

  it("strips control characters and caps the name at 100 characters", () => {
    const result = selfCustodyWalletQualification({
      accountType: AveniaAccountType.INDIVIDUAL,
      countryTaxResidence: "BRA",
      fullName: `A\u0007${"B".repeat(150)}`,
      name: ""
    });
    expect(result.counterpartyName).toBe(`A${"B".repeat(99)}`);
  });

  it("refuses an account without a name or with an unknown country", () => {
    const base = { accountType: AveniaAccountType.INDIVIDUAL, countryTaxResidence: "BRA", fullName: "X", name: "X" };
    expect(() => selfCustodyWalletQualification({ ...base, fullName: "  ", name: "" })).toThrow(/no name/);
    expect(() => selfCustodyWalletQualification({ ...base, countryTaxResidence: "" })).toThrow(/not an ISO 3166-1/);
  });
});

describe("payoutPurposeCode", () => {
  it("sends no code for a payout to a wallet in Brazil, which Avenia treats as domestic", () => {
    expect(payoutPurposeCode({ counterpartyCountry: "BR" })).toBeUndefined();
  });

  it("sends the same-person transfer code for a wallet abroad", () => {
    expect(AVENIA_SELF_TRANSFER_PURPOSE_CODE).toBe("67995");
    expect(payoutPurposeCode({ counterpartyCountry: "GB" })).toBe(AVENIA_SELF_TRANSFER_PURPOSE_CODE);
  });
});
