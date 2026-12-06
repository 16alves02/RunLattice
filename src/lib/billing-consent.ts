export type BillingTermsConfig = { version: string; url: string };

/** Checkout stays unavailable until reviewed terms have a version and public HTTPS URL. */
export function readBillingTermsConfig(
  versionInput = process.env.BILLING_TERMS_VERSION,
  urlInput = process.env.TERMS_OF_SERVICE_URL,
): BillingTermsConfig | null {
  const version = versionInput?.trim() ?? "";
  if (!version || version.length > 80) return null;
  try {
    const url = new URL(urlInput?.trim() ?? "");
    if (url.protocol !== "https:" || !url.hostname || url.toString().length > 500) return null;
    return { version, url: url.toString() };
  } catch {
    return null;
  }
}

export function isBillingConsentValid(
  accepted: boolean,
  submittedVersion: string,
  configured: BillingTermsConfig | null,
): boolean {
  return accepted === true
    && configured !== null
    && submittedVersion === configured.version;
}


export type StripeRecurringPrice = {
  active: boolean;
  recurring: { interval: string; interval_count: number } | null;
  currency: string;
  unit_amount: number | null;
};

/** Only fixed, positive EUR prices with the exact disclosed interval may enter checkout. */
export function isStripePriceEligible(
  price: StripeRecurringPrice,
  expectedInterval: "month" | "year",
): boolean {
  return price.active === true
    && price.recurring !== null
    && price.recurring.interval === expectedInterval
    && price.recurring.interval_count === 1
    && price.currency === "eur"
    && typeof price.unit_amount === "number"
    && Number.isSafeInteger(price.unit_amount)
    && price.unit_amount > 0;
}

/** Refuse unexpected Stripe recurrence instead of silently treating it as monthly. */
export function readStripeBillingInterval(
  recurring: { interval: string; interval_count: number } | null | undefined,
): "month" | "year" | null {
  if (!recurring || recurring.interval_count !== 1) return null;
  return recurring.interval === "month" || recurring.interval === "year"
    ? recurring.interval
    : null;
}
