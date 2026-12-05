-- #5355 (INV-PAY-175): the four-way Dismiss on a bank or cash hand-back. One
-- enum and four nullable columns on ManualRefundTask: why a dismissal was made
-- where it records something in the member-money journal (dismissalOutcome),
-- and the last "not now" an officer recorded on an open task (setAsideAt,
-- setAsideNote, setAsideByMemberId, a member foreign key that nulls on delete,
-- with its index). Expand only: every existing row reads NULL, no DML, no CHECK,
-- and the deployed code never names any of them.

-- CreateEnum
CREATE TYPE "ManualRefundTaskDismissalOutcome" AS ENUM ('CLUB_KEEPS', 'RAISED_IN_ERROR');

-- AlterTable
ALTER TABLE "ManualRefundTask" ADD COLUMN     "dismissalOutcome" "ManualRefundTaskDismissalOutcome",
ADD COLUMN     "setAsideAt" TIMESTAMP(3),
ADD COLUMN     "setAsideByMemberId" TEXT,
ADD COLUMN     "setAsideNote" VARCHAR(500);

-- CreateIndex
CREATE INDEX "ManualRefundTask_setAsideByMemberId_idx" ON "ManualRefundTask"("setAsideByMemberId");

-- AddForeignKey
ALTER TABLE "ManualRefundTask" ADD CONSTRAINT "ManualRefundTask_setAsideByMemberId_fkey" FOREIGN KEY ("setAsideByMemberId") REFERENCES "Member"("id") ON DELETE SET NULL ON UPDATE CASCADE;
