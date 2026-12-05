# Size allowances for #5707 (clearing a hut-fee item code deletes it)

file: src/app/api/admin/xero/item-code-mappings/route.ts
lines: 345
reason: the save's audit row lists the cells it cleared and the code each
  held, which only the delete statements themselves can tell (each clear
  finds its row, deletes it by id and records the code that delete returned;
  a row already gone is not listed), inside the save's one transaction
  (#5628). The lines sit at those statements and the audit write beside them;
  moving the write loop to its own module would split one transaction's
  statements across two files for a dozen-line change.
