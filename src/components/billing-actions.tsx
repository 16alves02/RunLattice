"use client";

import { useState } from "react";

type CheckoutPlan = "pro" | "team" | "business";
type BillingInterval = "month" | "year";
type Availability = Record<CheckoutPlan, Record<BillingInterval, boolean>>;
type Pricing = Record<CheckoutPlan, Record<BillingInterval, string>>;

export function BillingActions({
  availability,
  pricing,
  portalReady,
  termsVersion,
  termsUrl,
}: {
  availability: Availability;
  pricing: Pricing;
  portalReady: boolean;
  termsVersion: string | null;
  termsUrl: string | null;
}) {
  const [interval, setInterval] = useState<BillingInterval>("month");
  const [selectedPlan, setSelectedPlan] = useState<CheckoutPlan | null>(null);
  const [busy, setBusy] = useState<CheckoutPlan | "portal" | null>(null);
  const [error, setError] = useState("");
  const [acceptedRecurringBilling, setAcceptedRecurringBilling] = useState(false);

  async function redirectTo(action: "checkout" | "portal", plan?: CheckoutPlan) {
    setError("");
    setBusy(plan ?? "portal");
    try {
      const response = await fetch("/api/billing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action === "checkout"
          ? { action, plan, interval, acceptedRecurringBilling, termsVersion }
          : { action }),
      });
      const result = await response.json() as { url?: string; error?: string };
      if (!response.ok || !result.url) throw new Error(result.error || "The billing action could not be completed.");
      window.location.assign(result.url);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The billing action could not be completed.");
      setBusy(null);
    }
  }

  const plans: { key: CheckoutPlan; label: string }[] = [
    { key: "pro", label: "Pro" },
    { key: "team", label: "Teams" },
    { key: "business", label: "Business" },
  ];
  const selected = plans.find((plan) => plan.key === selectedPlan);
  const selectedPrice = selectedPlan ? pricing[selectedPlan][interval] : "";

  return <div className="billing-actions">
    <div className="billing-interval" role="group" aria-label="Billing interval">
      <button type="button" className={interval === "month" ? "btn btn-primary" : "btn"} onClick={() => { setInterval("month"); setSelectedPlan(null); setAcceptedRecurringBilling(false); }} aria-pressed={interval === "month"}>Monthly</button>
      <button type="button" className={interval === "year" ? "btn btn-primary" : "btn"} onClick={() => { setInterval("year"); setSelectedPlan(null); setAcceptedRecurringBilling(false); }} aria-pressed={interval === "year"}>Annual</button>
    </div>

    <div className="billing-plan-choice" role="group" aria-label="Choose a subscription plan">
      {plans.map((plan) => {
        const ready = availability[plan.key][interval];
        const chosen = selectedPlan === plan.key;
        return <button
          key={plan.key}
          type="button"
          className={chosen ? "btn btn-primary" : "btn"}
          disabled={busy !== null || !ready}
          aria-pressed={chosen}
          onClick={() => { setSelectedPlan(plan.key); setAcceptedRecurringBilling(false); setError(""); }}
        >
          {chosen ? "Selected" : ready ? `Select ${plan.label}` : `${plan.label} unavailable`} · {pricing[plan.key][interval]}
        </button>;
      })}
    </div>

    {selected && <div className="billing-consent">
      <p className="panel-subtitle">Selected plan: <strong>{selected.label}</strong> · {selectedPrice}</p>
      <label>
        <input
          type="checkbox"
          checked={acceptedRecurringBilling}
          onChange={(event) => setAcceptedRecurringBilling(event.target.checked)}
          disabled={!termsVersion || !termsUrl || busy !== null}
        />
        <span>I understand that the 14-day trial converts automatically into a recurring {interval === "month" ? "monthly" : "annual"} subscription for {selected.label} at {selectedPrice}, plus applicable taxes where required. A payment method is required. The first charge is taken when the 14-day trial ends unless I cancel before then. The subscription renews until cancelled under the cancellation terms. I agree to the <a href={termsUrl || undefined} target="_blank" rel="noopener noreferrer">Terms of Service</a>, version {termsVersion || "(not configured)"}.</span>
      </label>
    </div>}

    {(!termsVersion || !termsUrl) && <p role="status" className="panel-subtitle">Checkout is disabled until the reviewed Terms of Service are published and both BILLING_TERMS_VERSION and TERMS_OF_SERVICE_URL are configured.</p>}

    <button
      type="button"
      className="btn btn-primary"
      disabled={busy !== null || !selectedPlan || !availability[selectedPlan][interval] || !acceptedRecurringBilling || !termsVersion || !termsUrl}
      onClick={() => selectedPlan && void redirectTo("checkout", selectedPlan)}
    >
      {busy && busy !== "portal" ? "Opening checkout…" : "Continue to Stripe Checkout"}
    </button>

    {!plans.some((plan) => availability[plan.key][interval]) && (
      <p className="panel-subtitle">Active EUR Stripe prices for this billing interval and reviewed terms are required before checkout can be opened.</p>
    )}
    {portalReady && <button className="btn" disabled={busy !== null} onClick={() => void redirectTo("portal")}>
      {busy === "portal" ? "Opening portal…" : "Manage subscription"}
    </button>}
    {error && <p role="alert" className="billing-error">{error}</p>}
  </div>;
}
