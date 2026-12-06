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
