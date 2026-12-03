ALTER TABLE "BillingCustomer"
ADD COLUMN "checkoutSessionId" TEXT,
ADD COLUMN "checkoutPriceId" TEXT,
ADD COLUMN "checkoutExpiresAt" TIMESTAMP(3),
ADD COLUMN "checkoutRequestId" TEXT,
ADD COLUMN "checkoutRequestedAt" TIMESTAMP(3),
ADD COLUMN "trialUsedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "BillingCustomer_checkoutSessionId_key"
ON "BillingCustomer"("checkoutSessionId");

CREATE UNIQUE INDEX "BillingCustomer_checkoutRequestId_key"
ON "BillingCustomer"("checkoutRequestId");
