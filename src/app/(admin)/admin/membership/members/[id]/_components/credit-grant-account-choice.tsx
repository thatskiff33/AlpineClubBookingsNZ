"use client"

import { Radio } from "@/components/ui/radio"
import {
  ADMIN_CREDIT_GRANT_ACCOUNTS,
  adminCreditGrantAccountLabel,
  OWN_MONEY_RECEIPT_ACCOUNT_LABEL,
  OWN_MONEY_RECEIPT_ACCOUNTS,
  type AdminCreditGrantAccount,
  type OwnMoneyReceiptAccount,
} from "@/lib/admin-credit-grant-account"
import type { OwnMoneyReceiptAccountCodes } from "../_types"

/** The account a positive manual credit belongs to (#4431): the member's own money, or goodwill. */
export function GrantAccountChoice({
  value,
  onChange,
}: {
  value: AdminCreditGrantAccount | null
  onChange: (account: AdminCreditGrantAccount) => void
}) {
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">Xero account</legend>
      {ADMIN_CREDIT_GRANT_ACCOUNTS.map((account) => (
        <label key={account} htmlFor={`adj-grant-account-${account}`} className="flex items-start gap-2 text-sm">
          <Radio
            id={`adj-grant-account-${account}`}
            name="adj-grant-account"
            className="mt-0.5"
            value={account}
            checked={value === account}
            onChange={() => onChange(account)}
          />
          <span>{adminCreditGrantAccountLabel(account)}</span>
        </label>
      ))}
    </fieldset>
  )
}

/**
 * #5527: where a member's own money arrived. Approval records it in Xero as an
 * overpayment received into that account. An account with no Xero code mapped
 * is shown but cannot be chosen.
 */
export function OwnMoneyReceiptChoice({
  value,
  onChange,
  accountCodes,
}: {
  value: OwnMoneyReceiptAccount | null
  onChange: (account: OwnMoneyReceiptAccount) => void
  accountCodes: OwnMoneyReceiptAccountCodes
}) {
  return (
    <fieldset className="space-y-2" aria-describedby="adj-receipt-account-hint">
      <legend className="text-sm font-medium">Where did the money arrive?</legend>
      {OWN_MONEY_RECEIPT_ACCOUNTS.map((account) => {
        const code = accountCodes[account]
        return (
          <label
            key={account}
            htmlFor={`adj-receipt-account-${account}`}
            className={`flex items-start gap-2 text-sm ${code ? "" : "text-muted-foreground"}`}
          >
            <Radio
              id={`adj-receipt-account-${account}`}
              name="adj-receipt-account"
              className="mt-0.5"
              value={account}
              disabled={!code}
              checked={value === account}
              onChange={() => onChange(account)}
            />
            <span>
              {OWN_MONEY_RECEIPT_ACCOUNT_LABEL[account]}
              {code ? ` (Xero account ${code})` : code === undefined
                ? " (not available: Xero account mappings could not be read; reload and try again)"
                : " (not available: set this account in Xero account mappings)"}
            </span>
          </label>
        )
      })}
      <p id="adj-receipt-account-hint" className="text-xs text-muted-foreground">
        On approval the app records this money in Xero as an overpayment received into that account; no credit note is
        raised. The treasurer then matches the bank line to it and never creates a second one. If Xero already shows this
        money as an overpayment or prepayment, do not use this: convert it from Xero Unallocated Payments instead.
      </p>
    </fieldset>
  )
}
