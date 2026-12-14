-- "Delivered N days after the order" for pre-orders. Nullable and additive:
-- existing pre-orders keep their fixed date and read as NULL here.
ALTER TABLE "seller_offers" ADD COLUMN "preOrderLeadDays" INTEGER;
