# File-size allowances for #5005 child D (refund as account credit)

The refund queue offers a cancelled imported booking's refund as account credit
(owner decision O1) as a second button beside "Mark paid back". The button, its
confirmation and its request already live in their own component
(`manual-refund-task-imported-credit.tsx`); what stays in the queue is the
import, the row field that says the task qualifies, and the one line that
renders the button in the row's action cluster. Moving that line elsewhere
would split the row's buttons across files.

file: src/components/admin/manual-refund-task-queue.tsx
lines: 1179
reason: one import, one optional row field and the one render line for the "Give as account credit" button, beside "Mark paid back" in the same action cluster.

function: src/components/admin/manual-refund-task-queue.tsx#ManualRefundTaskQueue
lines: 796
reason: the one render line (and its comment) for the "Give as account credit" button, beside "Mark paid back" in the row's action cluster.
