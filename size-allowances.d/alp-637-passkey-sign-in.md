# Size allowance for passkey sign-in (#4614)

file: src/lib/auth.ts
lines: 820
reason: the passkey provider has to sit with the other sign-in providers, and
  the session flags have to be set in the jwt callback after refreshSessionToken
  clears them. The ceremony itself lives in passkey-sign-in.ts so this file
  only keeps that wiring.
