-- ALP-1144 (INV-PAY-032): when a group organiser was last given the card payment
-- already on their settlement, so the clean-up does not release the group's beds
-- while they type their card. Expand only: one nullable column with no default and
-- no backfill. Every existing row reads NULL, which the clean-up treats as "not
-- given back", its behaviour before this. The deployed code never names the column.

-- AlterTable
ALTER TABLE "GroupBookingSettlement" ADD COLUMN     "cardPaymentReusedAt" TIMESTAMP(3);
