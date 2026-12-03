ALTER TABLE "BillingSubscription"
ADD COLUMN "stripeEventCreatedAt" TIMESTAMP(3);

ALTER TABLE "StripeEvent"
ADD COLUMN "stripeCreatedAt" TIMESTAMP(3),
ADD COLUMN "processingToken" TEXT,
ADD COLUMN "processingUntil" TIMESTAMP(3);

CREATE UNIQUE INDEX "StripeEvent_processingToken_key"
ON "StripeEvent"("processingToken");
