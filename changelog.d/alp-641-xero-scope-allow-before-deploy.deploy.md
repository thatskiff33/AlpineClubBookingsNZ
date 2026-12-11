## Who

owner

## What to do

Before or during the deploy, add `accounting.banktransactions` to the allowed scopes of the club's Xero app in the Xero developer portal (https://developer.xero.com/app/manage). The new release asks Xero for that scope on every connect, and Xero is expected to refuse a connect that asks for a scope the app does not allow.

## How to check it worked

The Xero app's allowed scopes in the developer portal list `accounting.banktransactions`.
