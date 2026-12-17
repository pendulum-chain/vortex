import {
  AlfredpayApiService,
  AlfredpayChain,
  type AlfredpayFee,
  type AlfredpayFiatPaymentInstructions,
  AlfredpayOfframpStatus,
  type AlfredpayOfframpTransaction,
  AlfredpayOnrampStatus,
  type AlfredpayOnrampStatusMetadata,
  type AlfredpayOnrampTransaction,
  AlfredpayPaymentMethodType,
  AlfredpayTradeLimitError,
  AveniaTicketStatus,
  BrlaApiError,
  BrlaApiService,
  type CreateAlfredpayOfframpQuoteRequest,
  type CreateAlfredpayOfframpRequest,
  type CreateAlfredpayOfframpResponse,
  type CreateAlfredpayOnrampQuoteRequest,
  type CreateAlfredpayOnrampRequest,
  type CreateAlfredpayOnrampResponse,
  type DomesticFiatAccount,
  type DomesticOfframpQuote,
  type DomesticOnrampQuote,
  type GetAlfredpayOnrampTransactionResponse,
  MykoboApiError,
  MykoboApiService,
  type MykoboCreateIntentRequest,
  type MykoboCreateIntentResponse,
  type MykoboFeeResponse,
  type MykoboGetProfileResponse,
  type MykoboGetTransactionResponse,
  type MykoboTransaction,
  MykoboTransactionStatus,
  MykoboTransactionType
} from "@vortexfi/shared";
import Big from "big.js";

function unimplementedProxy<T extends object>(impl: object, label: string): T {
  return new Proxy(impl, {
    get: (obj, prop) => {
      if (prop in obj) {
        return (obj as Record<string | symbol, unknown>)[prop];
      }
      if (prop === "then") {
        return undefined;
      }
      throw new Error(`${label}.${String(prop)} is not implemented — extend src/test-utils/fake-world/fake-anchors.ts.`);
    }
  }) as T;
}

/**
 * Fake Mykobo anchor. Creates deterministic transactions/intents in memory;
 * fees and per-call failures are scripted through the public fields.
 */
export class FakeMykobo {
  depositFeeTotal = "1.00";
  withdrawFeeTotal = "1.00";
  /** When set, the next createTransactionIntent call rejects with this error. */
  failNextIntent: Error | null = null;
  /**
   * KYC review status served by getProfileByEmail ("approved" | "pending" |
   * "rejected"); null means Mykobo knows no such profile (404).
   */
  profileKycReviewStatus: string | null = "approved";
  /** On-chain receivables address handed out in WITHDRAW intent instructions. */
  withdrawReceivablesAddress = "0x5afe0000000000000000000000000000005e9a00";

  readonly intents: MykoboCreateIntentRequest[] = [];
  readonly transactions = new Map<string, MykoboTransaction>();
  private counter = 0;

  setTransactionStatus(id: string, status: MykoboTransactionStatus): void {
    const transaction = this.transactions.get(id);
    if (!transaction) {
      throw new Error(`FakeMykobo: unknown transaction ${id}`);
    }
    transaction.status = status;
  }

  private readonly impl = {
    createTransactionIntent: async (request: MykoboCreateIntentRequest): Promise<MykoboCreateIntentResponse> => {
      if (this.failNextIntent) {
        const error = this.failNextIntent;
        this.failNextIntent = null;
        throw error;
      }
      this.intents.push(request);
      this.counter += 1;
      const transaction: MykoboTransaction = {
        created_at: new Date().toISOString(),
        fee: this.depositFeeTotal,
        id: `mykobo-tx-${this.counter}`,
        incoming_currency: "EUR",
        network: "BASE",
        outgoing_currency: "EURC",
        reference: `TESTREF${this.counter}`,
        status: MykoboTransactionStatus.PENDING_PAYER,
        transaction_type: request.transaction_type,
        tx_hash: null,
        updated_at: new Date().toISOString(),
        value: request.value,
        wallet_address: request.wallet_address
      };
      this.transactions.set(transaction.id, transaction);
      return {
        instructions:
          request.transaction_type === MykoboTransactionType.WITHDRAW
            ? { address: this.withdrawReceivablesAddress }
            : { bank_account_name: "Vortex Test Account", iban: "DE89370400440532013000" },
        transaction
      };
    },
    defaultDepositFee: async (): Promise<MykoboFeeResponse> => ({ total: this.depositFeeTotal }),
    defaultWithdrawFee: async (): Promise<MykoboFeeResponse> => ({ total: this.withdrawFeeTotal }),
    getProfileByEmail: async (email: string): Promise<MykoboGetProfileResponse> => {
      if (this.profileKycReviewStatus === null) {
        throw new MykoboApiError(404, { error: "profile not found" }, "profile not found");
      }
      return {
        profile: {
          bank_account_number: "DE89370400440532013000",
          created_at: new Date().toISOString(),
          email_address: email,
          first_name: "Test",
          kyc_status: { received_at: new Date().toISOString(), review_status: this.profileKycReviewStatus },
          last_name: "User"
        }
      };
    },
    getTransaction: async (transactionId: string): Promise<MykoboGetTransactionResponse> => {
      const transaction = this.transactions.get(transactionId);
      if (!transaction) {
        throw new Error(`FakeMykobo: unknown transaction ${transactionId}`);
      }
      return { transaction };
    },
    lookupFees: async (): Promise<MykoboFeeResponse> => ({ total: this.depositFeeTotal })
  };

  asService(): MykoboApiService {
    return unimplementedProxy<MykoboApiService>(this.impl, "FakeMykobo");
  }
}

/**
 * Fake BRLA/Avenia anchor with an in-memory subaccount and generous limits.
 * Quote responses apply a flat, scriptable BRL/USD-style rate.
 */
export class FakeBrla {
  /** outputAmount = inputAmount * payInRate for pay-in quotes. */
  payInRate = 1;
  payOutRate = 1;
  subaccountId = "test-subaccount-id";
  subaccountEvmWallet = "0x7ba99e99bc669b3508aff9cc0a898e869459f877";
  /** KYC state served in subaccountInfo().accountInfo; production gates ramps on CONFIRMED. */
  identityStatus: "NOT-IDENTIFIED" | "CONFIRMED" = "CONFIRMED";
  /** Holder name and alpha-3 tax residence served in subaccountInfo().accountInfo. */
  accountHolderName = "TEST USER";
  countryTaxResidence = "BRA";
  /**
   * Internal Avenia subaccount balances served by getAccountBalance; script per test.
   * Numbers here for ergonomic scripting — the wire (and the fake's response) carries
   * decimal strings.
   */
  accountBalances = { BRLA: 0, USDC: 0, USDM: 0, USDT: 0 };
  /** Status reported for every pay-in ticket by getAveniaPayinTicket and getAveniaPayinTickets. */
  payinTicketStatus: AveniaTicketStatus = AveniaTicketStatus.PAID;
  /** Called before getAveniaPayinTicket answers; throw from it to script an Avenia error. */
  onPayinTicketRead?: () => void;
  /** Status reported for every payout ticket by getAveniaPayoutTicket. */
  payoutTicketStatus: AveniaTicketStatus = AveniaTicketStatus.PAID;
  /** Called before createPayOutQuote answers; throw from it to script an Avenia error. */
  onPayOutQuote?: () => void;
  /** Called after createPixOutputTicket succeeds; use it to apply the on-chain mint effect. */
  onPixOutputTicket?: (ticket: { id: string; walletAddress?: string }) => void;
  readonly pixInputTickets: Array<{ id: string; brCode: string }> = [];
  readonly pixOutputTickets: Array<{ id: string; ticketBlockchainOutput?: Record<string, unknown> }> = [];
  /** The BRL amount of every payout quote requested. */
  readonly payoutQuoteAmounts: string[] = [];
  /** The parameters of every pay-in quote, by the quote token issued for it. */
  readonly payInQuotes = new Map<string, { inputAmount: string; outputPurposeCode?: string }>();
  private counter = 0;

  private readonly impl = {
    createPayInQuote: async (quoteParams: { inputAmount: string; outputPurposeCode?: string }) => {
      const quoteToken = `payin-quote-token-${++this.counter}`;
      this.payInQuotes.set(quoteToken, quoteParams);
      return {
        appliedFees: [],
        basePrice: "1",
        inputAmount: quoteParams.inputAmount,
        inputCurrency: "BRL",
        inputPaymentMethod: "PIX",
        outputAmount: (Number(quoteParams.inputAmount) * this.payInRate).toString(),
        quoteToken
      };
    },
    createPayOutQuote: async (quoteParams: { outputAmount: string }) => {
      this.payoutQuoteAmounts.push(quoteParams.outputAmount);
      this.onPayOutQuote?.();
      return {
        appliedFees: [],
        basePrice: "1",
        inputAmount: (Number(quoteParams.outputAmount) / this.payOutRate).toString(),
        inputCurrency: "BRLA",
        inputPaymentMethod: "INTERNAL",
        outputAmount: quoteParams.outputAmount,
        quoteToken: `payout-quote-token-${++this.counter}`
      };
    },
    createPixInputTicket: async () => {
      const ticket = {
        brCode: `brcode-${++this.counter}`,
        expiration: new Date(Date.now() + 3600_000).toISOString(),
        id: `pix-in-${this.counter}`
      };
      this.pixInputTickets.push(ticket);
      return ticket;
    },
    createPixOutputTicket: async (payload?: {
      quoteToken?: string;
      ticketBlockchainOutput?: Record<string, unknown> & { walletAddress?: string };
    }) => {
      const output = payload?.ticketBlockchainOutput;
      // Like Avenia: a payout to a raw wallet address must carry the wallet qualification.
      if (output?.walletAddress) {
        const missing = ["isSelfCustody", "counterpartyName", "counterpartyCountry"].find(
          field => output[field] === undefined || output[field] === ""
        );
        if (missing) {
          throw new BrlaApiError({
            endpoint: "/v2/account/tickets",
            method: "POST",
            responseBody: JSON.stringify({
              error: `InvalidFieldError: ticketBlockchainOutput.${missing} is invalid`,
              extraInfo: `${missing} is required for a complete qualification`
            }),
            status: 400
          });
        }
        // Like Avenia: a payout to a wallet outside Brazil is international and needs a purpose code on its quote.
        if (output.counterpartyCountry !== "BR" && !this.payInQuotes.get(payload?.quoteToken ?? "")?.outputPurposeCode) {
          throw new BrlaApiError({
            endpoint: "/v2/account/tickets",
            method: "POST",
            responseBody: JSON.stringify({ error: "outputPurposeCode is required for an international payout" }),
            status: 400
          });
        }
      }
      const ticket = { id: `pix-out-${++this.counter}`, ticketBlockchainOutput: output };
      this.pixOutputTickets.push(ticket);
      this.onPixOutputTicket?.({ id: ticket.id, walletAddress: payload?.ticketBlockchainOutput?.walletAddress });
      return ticket;
    },
    getAccountBalance: async () => ({
      balances: {
        BRLA: String(this.accountBalances.BRLA),
        USDC: String(this.accountBalances.USDC),
        USDM: String(this.accountBalances.USDM),
        USDT: String(this.accountBalances.USDT)
      }
    }),
    getAveniaPayinTicket: async (ticketId: string) => {
      this.onPayinTicketRead?.();
      if (!this.pixInputTickets.some(ticket => ticket.id === ticketId)) {
        throw new BrlaApiError({ endpoint: "/v2/account/tickets", method: "GET", responseBody: "{}", status: 404 });
      }
      return { id: ticketId, status: this.payinTicketStatus };
    },
    getAveniaPayinTickets: async () => this.pixInputTickets.map(ticket => ({ id: ticket.id, status: this.payinTicketStatus })),
    getAveniaPayoutTicket: async (ticketId: string) => ({
      id: ticketId,
      status: this.payoutTicketStatus
    }),
    getSubaccountUsedLimit: async () => ({
      limitInfo: {
        blocked: false,
        createdAt: new Date().toISOString(),
        limits: [
          {
            currency: "BRL",
            maxChainIn: "10000000",
            maxChainOut: "10000000",
            maxFiatIn: "10000000",
            maxFiatOut: "10000000",
            usedLimit: {
              month: new Date().getUTCMonth() + 1,
              usedChainIn: "0",
              usedChainOut: "0",
              usedFiatIn: "0",
              usedFiatOut: "0",
              year: new Date().getUTCFullYear()
            }
          }
        ]
      }
    }),
    subaccountInfo: async () => ({
      accountInfo: {
        accountType: "INDIVIDUAL",
        countryTaxResidence: this.countryTaxResidence,
        fullName: this.accountHolderName,
        identityStatus: this.identityStatus,
        name: this.accountHolderName
      },
      brCode: "test-brcode",
      createdAt: new Date().toISOString(),
      id: this.subaccountId,
      pixKey: "test-pix-key",
      wallets: [{ chain: "EVM", id: "wallet-1", walletAddress: this.subaccountEvmWallet }]
    }),
    validatePixKey: async () => ({ bankName: "Test Bank", name: "Test Receiver", taxId: "12345678900" })
  };

  asService(): BrlaApiService {
    return unimplementedProxy<BrlaApiService>(this.impl, "FakeBrla");
  }
}

/**
 * Fake Alfredpay anchor. Onramp quotes apply a flat, scriptable rate; orders
 * and transaction polling run against in-memory state. The status served by
 * getOnrampTransaction is scripted through `onrampStatus`; the on-chain mint
 * effect belongs in the test via `onCreateOnramp` (mirroring FakeBrla's
 * onPixOutputTicket). Extend as Alfredpay corridors gain test coverage.
 */
export class FakeAlfredpay {
  /** toAmount = fromAmount * onrampRate for onramp quotes. */
  onrampRate = 1;
  /** Fees attached to every quote; the fee engine sums them per currency. */
  quoteFees: AlfredpayFee[] = [];
  /** Status reported for every order by getOnrampTransaction. */
  onrampStatus: AlfredpayOnrampStatus = AlfredpayOnrampStatus.TRADE_COMPLETED;
  onrampStatusMetadata: AlfredpayOnrampStatusMetadata | null = null;
  /** Called after createOnramp succeeds; use it to apply the on-chain mint effect. */
  onCreateOnramp?: (order: { transactionId: string; depositAddress: string }) => void;
  readonly onrampOrders: CreateAlfredpayOnrampRequest[] = [];
  readonly transactions = new Map<string, AlfredpayOnrampTransaction>();
  /** toAmount = fromAmount * offrampRate for offramp quotes. */
  offrampRate = 1;
  /** Optional provider-side maximum input used to exercise capped quote boundaries. */
  offrampMaxFromAmount: string | null = null;
  /** Optional hook for deterministic provider-latency/clock tests. */
  onCreateOfframpQuote?: (request: CreateAlfredpayOfframpQuoteRequest) => void;
  /** One-shot quote output adjustment for registration drift/retry tests. */
  offrampQuoteToAmountAdjustmentOnce: string | null = null;
  /** Optional one-shot quote expiration for quote-lifetime tests. */
  nextOfframpQuoteExpiration: string | null = null;
  /** Optional one-shot quote chain for recovery-boundary tests. */
  nextOfframpQuoteChain: AlfredpayChain | null = null;
  /** Optional one-shot transaction id for provider-length boundary tests. */
  nextOfframpTransactionId: string | null = null;
  /** Optional one-shot order expiration for recovery-boundary tests. */
  nextOfframpExpiration: string | null = null;
  /** Optional one-shot lifecycle status returned by createOfframp. */
  nextOfframpOrderStatus: AlfredpayOfframpStatus | null = null;
  /** Optional one-shot lifecycle status returned when that new order is re-read. */
  nextOfframpRereadStatus: AlfredpayOfframpStatus | null = null;
  /** Status reported for every order by getOfframpTransaction. */
  offrampStatus: AlfredpayOfframpStatus = AlfredpayOfframpStatus.CREATED;
  /** Deposit address handed out for every offramp order. */
  offrampDepositAddress = "0x5afe00000000000000000000000000000000d0e5";
  readonly offrampOrders: CreateAlfredpayOfframpRequest[] = [];
  readonly issuedOfframpQuotes = new Map<string, DomesticOfframpQuote>();
  readonly offrampTransactions = new Map<string, AlfredpayOfframpTransaction>();
  /** Per-order lifecycle overrides; persistent to model monotonic provider state. */
  readonly offrampStatusOverrides = new Map<string, AlfredpayOfframpStatus>();
  /** Accounts served by listFiatAccounts, keyed by Alfredpay customer id. */
  readonly fiatAccountsByCustomer = new Map<string, DomesticFiatAccount[]>();
  private counter = 0;

  /**
   * Rail-realistic fiat payment instructions handed out per BUY currency
   * (MXN: SPEI/CLABE, USD & COP: ACH bank fields, ARS: CBU). Tests can
   * override entries to script other shapes.
   */
  fiatPaymentInstructionsByCurrency: Record<string, AlfredpayFiatPaymentInstructions> = {
    ARS: {
      accountHolderName: "Vortex Test Account",
      bankAccountNumber: "2850590940090418135201",
      bankName: "Banco de Prueba",
      paymentType: "CBU",
      reference: "VORTEX-TEST"
    },
    COP: {
      accountHolderName: "Vortex Test Account",
      bankAccountNumber: "01234567890",
      bankName: "Bancolombia de Prueba",
      bankRoutingNumber: "007",
      paymentType: "ACH",
      reference: "VORTEX-TEST"
    },
    MXN: {
      clabe: "646180157000000004",
      paymentType: "SPEI",
      reference: "VORTEX-TEST"
    },
    USD: {
      accountHolderName: "Vortex Test Account",
      bankAccountNumber: "000123456789",
      bankName: "Test Bank USA",
      bankRoutingNumber: "021000021",
      paymentType: "ACH",
      reference: "VORTEX-TEST"
    }
  };

  private instructionsFor(currency: string): AlfredpayFiatPaymentInstructions {
    const instructions = this.fiatPaymentInstructionsByCurrency[currency];
    if (!instructions) {
      throw new Error(
        `FakeAlfredpay: no fiatPaymentInstructions configured for ${currency} — extend fiatPaymentInstructionsByCurrency.`
      );
    }
    return { ...instructions };
  }

  private onrampQuote(request: CreateAlfredpayOnrampQuoteRequest): DomesticOnrampQuote {
    const fromAmount = request.fromAmount ?? "0";
    return {
      chain: request.chain,
      expiration: new Date(Date.now() + 5 * 60_000).toISOString(),
      fees: [...this.quoteFees],
      fromAmount,
      fromCurrency: request.fromCurrency,
      metadata: {},
      paymentMethodType: request.paymentMethodType,
      quoteId: `alfredpay-quote-${++this.counter}`,
      rate: this.onrampRate.toString(),
      toAmount: (Number(fromAmount) * this.onrampRate).toString(),
      toCurrency: request.toCurrency
    };
  }

  private offrampQuote(request: CreateAlfredpayOfframpQuoteRequest): DomesticOfframpQuote {
    const fee = AlfredpayApiService.sumFeesByCurrency(this.quoteFees, request.toCurrency);
    const fromAmount = request.fromAmount
      ? new Big(request.fromAmount)
      : new Big(request.toAmount ?? "0").plus(fee).div(this.offrampRate).round(6, Big.roundUp);
    if (this.offrampMaxFromAmount && fromAmount.gt(this.offrampMaxFromAmount)) {
      throw AlfredpayTradeLimitError.above(this.offrampMaxFromAmount, request.fromCurrency);
    }
    let toAmount = fromAmount.mul(this.offrampRate).minus(fee);
    if (this.offrampQuoteToAmountAdjustmentOnce !== null) {
      toAmount = toAmount.plus(this.offrampQuoteToAmountAdjustmentOnce);
      this.offrampQuoteToAmountAdjustmentOnce = null;
    }
    const expiration = this.nextOfframpQuoteExpiration ?? new Date(Date.now() + 5 * 60_000).toISOString();
    this.nextOfframpQuoteExpiration = null;
    const quote = {
      chain: this.nextOfframpQuoteChain ?? request.chain,
      expiration,
      fees: [...this.quoteFees],
      fromAmount: fromAmount.toString(),
      fromCurrency: request.fromCurrency,
      metadata: {},
      paymentMethodType: request.paymentMethodType,
      quoteId: `alfredpay-offramp-quote-${++this.counter}`,
      rate: this.offrampRate.toString(),
      toAmount: toAmount.toString(),
      toCurrency: request.toCurrency
    };
    this.nextOfframpQuoteChain = null;
    this.issuedOfframpQuotes.set(quote.quoteId, quote);
    return quote;
  }

  private readonly impl = {
    createOfframp: async (request: CreateAlfredpayOfframpRequest): Promise<CreateAlfredpayOfframpResponse> => {
      const quote = this.issuedOfframpQuotes.get(request.quoteId);
      if (!quote) {
        throw new Error(`FakeAlfredpay: unknown offramp quote ${request.quoteId}`);
      }
      if (
        Date.parse(quote.expiration) <= Date.now() ||
        quote.chain !== request.chain ||
        quote.fromCurrency !== request.fromCurrency ||
        quote.toCurrency !== request.toCurrency ||
        !new Big(quote.fromAmount).eq(request.amount)
      ) {
        throw new Error(`FakeAlfredpay: offramp order request does not match quote ${request.quoteId}`);
      }
      this.offrampOrders.push(request);
      const transactionId = this.nextOfframpTransactionId ?? `alfredpay-offramp-${++this.counter}`;
      this.nextOfframpTransactionId = null;
      const expiration = this.nextOfframpExpiration ?? new Date(Date.now() + 30 * 60_000).toISOString();
      this.nextOfframpExpiration = null;
      const status = this.nextOfframpOrderStatus ?? AlfredpayOfframpStatus.CREATED;
      this.nextOfframpOrderStatus = null;
      const now = new Date().toISOString();
      const transaction: AlfredpayOfframpTransaction = {
        chain: request.chain,
        createdAt: now,
        customerId: request.customerId,
        depositAddress: this.offrampDepositAddress,
        expiration,
        fiatAccountId: request.fiatAccountId,
        fromAmount: request.amount,
        fromCurrency: request.fromCurrency,
        memo: request.memo,
        quote,
        status,
        toAmount: quote.toAmount,
        toCurrency: request.toCurrency,
        transactionId,
        updatedAt: now
      };
      this.offrampTransactions.set(transactionId, transaction);
      if (this.nextOfframpRereadStatus !== null) {
        this.offrampStatusOverrides.set(transactionId, this.nextOfframpRereadStatus);
        this.nextOfframpRereadStatus = null;
      }
      return transaction;
    },
    createOfframpQuote: async (request: CreateAlfredpayOfframpQuoteRequest): Promise<DomesticOfframpQuote> => {
      this.onCreateOfframpQuote?.(request);
      return this.offrampQuote(request);
    },
    createOnramp: async (request: CreateAlfredpayOnrampRequest): Promise<CreateAlfredpayOnrampResponse> => {
      this.onrampOrders.push(request);
      const transactionId = `alfredpay-onramp-${++this.counter}`;
      const now = new Date().toISOString();
      const transaction: AlfredpayOnrampTransaction = {
        chain: request.chain,
        createdAt: now,
        customerId: request.customerId,
        depositAddress: request.depositAddress,
        email: "test@example.com",
        externalId: `external-${transactionId}`,
        fromAmount: request.amount,
        fromCurrency: request.fromCurrency,
        memo: "",
        metadata: null,
        paymentMethodType: request.paymentMethodType,
        quote: this.onrampQuote({
          fromAmount: request.amount,
          fromCurrency: request.fromCurrency,
          metadata: { businessId: "vortex", customerId: request.customerId },
          paymentMethodType: request.paymentMethodType,
          toCurrency: request.toCurrency
        }),
        quoteId: request.quoteId,
        status: AlfredpayOnrampStatus.CREATED,
        toAmount: (Number(request.amount) * this.onrampRate).toString(),
        toCurrency: request.toCurrency,
        transactionId,
        txHash: null,
        updatedAt: now
      };
      this.transactions.set(transactionId, transaction);
      this.onCreateOnramp?.({ depositAddress: request.depositAddress, transactionId });
      return { fiatPaymentInstructions: this.instructionsFor(request.fromCurrency), transaction };
    },
    createOnrampQuote: async (request: CreateAlfredpayOnrampQuoteRequest): Promise<DomesticOnrampQuote> =>
      this.onrampQuote(request),
    getOfframpTransaction: async (transactionId: string): Promise<CreateAlfredpayOfframpResponse> => {
      const transaction = this.offrampTransactions.get(transactionId);
      if (!transaction) {
        throw new Error(`FakeAlfredpay: unknown offramp transaction ${transactionId}`);
      }
      return { ...transaction, status: this.offrampStatusOverrides.get(transactionId) ?? this.offrampStatus };
    },
    getOnrampTransaction: async (transactionId: string): Promise<GetAlfredpayOnrampTransactionResponse> => {
      const transaction = this.transactions.get(transactionId);
      if (!transaction) {
        throw new Error(`FakeAlfredpay: unknown onramp transaction ${transactionId}`);
      }
      return {
        ...transaction,
        fiatPaymentInstructions: this.instructionsFor(transaction.fromCurrency),
        metadata: this.onrampStatusMetadata,
        status: this.onrampStatus
      };
    },
    listFiatAccounts: async (customerId: string): Promise<DomesticFiatAccount[]> =>
      this.fiatAccountsByCustomer.get(customerId) ?? []
  };

  asService(): AlfredpayApiService {
    return unimplementedProxy<AlfredpayApiService>(this.impl, "FakeAlfredpay");
  }
}

export function installFakeAnchors(): {
  fakeMykobo: FakeMykobo;
  fakeBrla: FakeBrla;
  fakeAlfredpay: FakeAlfredpay;
  restore: () => void;
} {
  const originals = {
    alfredpay: AlfredpayApiService.getInstance,
    brla: BrlaApiService.getInstance,
    mykobo: MykoboApiService.getInstance
  };

  const fakeMykobo = new FakeMykobo();
  const fakeBrla = new FakeBrla();
  const fakeAlfredpay = new FakeAlfredpay();

  MykoboApiService.getInstance = () => fakeMykobo.asService();
  BrlaApiService.getInstance = () => fakeBrla.asService();
  AlfredpayApiService.getInstance = () => fakeAlfredpay.asService();

  return {
    fakeAlfredpay,
    fakeBrla,
    fakeMykobo,
    restore: () => {
      MykoboApiService.getInstance = originals.mykobo;
      BrlaApiService.getInstance = originals.brla;
      AlfredpayApiService.getInstance = originals.alfredpay;
    }
  };
}
