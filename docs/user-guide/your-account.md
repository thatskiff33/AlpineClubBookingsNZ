# Managing your account

Audience: Member

## What it is

Everything about **your** login and personal details: your profile, changing
your email or password, two-factor authentication, the alternative sign-in
methods, which emails you receive, and your privacy rights. It all lives on your
**Profile** (`/profile`), reached from **Profile** in the top navigation or the
**View User Profile** button on your dashboard.

The profile is one long page with an on-page section rail down the left. The
sign-in security lifecycles are in
[`STATE_MACHINES.md`](../STATE_MACHINES.md#two-factor-login-lifecycle).

## When you'd use it

- You need to change your email address or password.
- You are setting up (or re-generating recovery codes for) two-factor
  authentication.
- You want to sign in with an email link or with Google instead of a password.
- You want to change which club emails you receive.
- You want to download your data or request account deletion.

## Step-by-step

### Account information

Open **Profile**. The **Account Information** section at the top shows your
membership at a glance: your **email**, membership **type** (e.g. USER) and
status (e.g. Active), your **Age Tier** (Adult / Youth / Child / Infant), **Member
Since** date, and your **Subscription** status for the current season (for
example "Not Required", or a paid/unpaid state). Your subscription status is what
decides whether you book at member rates.

![The member profile page showing Account Information, Security, and the section rail listing every profile section](../images/public/member-profile.png)

### Change your password

In the **Security** section, click **Change Password**. New passwords must meet
the club's current password policy (a minimum length and, optionally, required
character types), which the change form shows as live hints. Unless your club
has switched it off, a password that has appeared in a public data breach is
also refused, and you are asked to choose another. The policy applies when you
set a password, never at login.

### Change your email

In the **Change Email** section, enter your **New email** and click **Request
Email Change**. A verification link is sent to the **new** address; the change
only takes effect after you open that link and press **Confirm my new email**.
Your current email keeps working until then. While the change is waiting to be
confirmed, the section names the new address and when the link expires;
requesting another change replaces it.

### Two-factor authentication (2FA)

In the **Security** section, **Two-factor authentication** shows whether it is
enabled and by which method (for example "Authenticator app"). Depending on your
club's policy you may be required to set it up on first sign-in.

- **Authenticator app (TOTP):** you scan the QR code with an authenticator app
  (or type the setup key shown under it) and enter the 6-digit code to enrol.
  You are shown **recovery codes** — save them somewhere safe; they are your
  way back in if you lose the app. Use **Regenerate codes** to issue a fresh
  set (the old ones stop working). Each code from the app works once: the code
  you enrol with, or sign in or confirm it's you with, is not accepted again,
  so for the next time wait for the app to show a new code (a new one appears
  every 30 seconds).
- **Email code:** where the club uses email-based 2FA, a code is emailed to you
  at sign-in.

The two-factor states are in
[`STATE_MACHINES.md`](../STATE_MACHINES.md#two-factor-login-lifecycle).

### Signing in with a passkey

A passkey saved on your profile can sign you in by itself. On the sign-in
page, **Sign in with a passkey** asks your device for that passkey. You are
not asked for a password, and you are not sent to a second page. If it does
not work — including when you cancel the prompt — the page says it could not
sign in and to try again or use your password. It does not say whether an
account was found. Removing a passkey ends the sessions that signed in with
that passkey.

### Alternative sign-in methods

Your club may enable either or both of these in addition to password sign-in.
They appear on the sign-in page (`/login`) only when the club has turned them on,
so you may not see them:

- **Email me a sign-in link (magic link):** requests a single-use link emailed to
  you. Open it and press **Sign me in** to finish. It is additive to password login, only
  works for active verified members, and still challenges 2FA. See the
  [magic-link lifecycle](../STATE_MACHINES.md#magic-link-sign-in-lifecycle).
- **Continue with Google:** signs you in with a Google account **you have
  linked** from your profile. You link it yourself in **Profile → Security →
  Connected accounts** (Connect Google), which does an OAuth round-trip to pin
  your Google account without switching your current session; you can unlink it
  there any time and keep password login. Google sign-in only ever matches a
  member by the Google account they linked — never by email, and it never creates
  an account. See the
  [Google sign-in lifecycle](../STATE_MACHINES.md#google-sign-in-lifecycle-profile-initiated-linking).

### Personal details

The **Personal Details** section holds your name, phone, date of birth,
occupation, and physical/postal address. These are **synced with Xero**, the
club's accounting system. Your date of birth sets your membership age tier. The
**Show my phone number on the lodge lobby display** option is off by default —
turn it on only if you are happy for your number to appear on the lodge's public
display screen (lodge staff can still see it at check-in either way).

If your club has turned it on, the section also has **Dietary/allergy
information**, where you can note any dietary needs or allergies the club
should know about (up to 500 characters; leave it blank if there are none). It
is **not** synced with Xero. On your profile, only you and the club's membership
administrators can see it — not other members, including your family. When you
are added to a booking, it is copied to that stay, where the club's booking
officers and the hut leader running the stay can see it (see
[Being added to a booking](being-added-to-a-booking.md)). If the club turns the
field off later, what you wrote is kept, not deleted.

### Notification preferences

The **Notification Preferences** section lets you turn optional emails on or off —
for example **Check-in Reminders**, **Chore Roster**, and **Club
Communications**. Essential booking emails (**Booking Confirmations**, **Booking
Updates**, **Cancellation Notices**) are marked **Always sent** and cannot be
turned off, so you never miss news about a stay you have booked.

### Privacy and data

The **Privacy & Data** section gives you two rights:

- **Download My Data** — a machine-readable (JSON) copy of your profile,
  bookings, credits and other personal records, limited to a few downloads per
  day. It includes any dietary/allergy information you have recorded, even if
  the club has since turned that field off. The file lists anything it leaves
  out and why; ask the club's privacy officer for those, or for a dependant's
  record.
- **Request Account Deletion** — asks the club to permanently delete your
  account. This is **irreversible** and an admin reviews it first; on approval
  you are anonymised, your future bookings are cancelled, and your login is
  deactivated. You always receive a final privacy receipt when a deletion is
  approved. While your request is waiting for review, the section shows the
  date you asked instead of the button, so you can see it was received. If an
  admin declines it, the button comes back.

## What to expect

| Action | What to expect |
| --- | --- |
| Change password | Applies immediately; must meet the club's live password policy |
| Change email | Verification link sent to the **new** address; effective only after you open it and press **Confirm my new email** |
| Enrol in 2FA | You save recovery codes; regenerating them invalidates the old set |
| Magic link / Google | Only shown when the club enables them; both still respect 2FA |
| Notification preferences | Optional emails toggle; booking/cancellation emails are not affected by it. Rarely, the club arranges a particular booking with you directly rather than by email — if you expected a message about a booking and nothing arrived, contact us |
| Download My Data | JSON export, capped to a few per day |
| Request account deletion | Reviewed by an admin; irreversible on approval; anonymises you and cancels future bookings |

## Troubleshooting

| Symptom | Why it happens | What to do |
| --- | --- | --- |
| Your new password is rejected | It does not meet the club's password policy | Read the live hints on the change form and try a stronger password |
| Your new password is rejected as found in a data breach | That exact password is on a public list of leaked passwords, so attackers are likely to try it | Choose a different password you have not used on another site |
| Your email change did not take effect | You have not confirmed it from the **new** address | Check the new inbox (and spam), open the link and press **Confirm my new email** |
| You lost your authenticator app | 2FA cannot generate a code | Use a saved **recovery code** to sign in, then regenerate codes; if you have none, contact the club office |
| A correct authenticator code is refused | Each code works once, and you already used this one (for example, signing in twice within half a minute) | Wait for your app to show the next code and enter that one |
| You do not see "Email me a sign-in link" or "Continue with Google" | Your club has not enabled that method | Sign in with your password; ask the club if you expected it |
| "Couldn't sign in with a passkey" | The prompt was cancelled, or that passkey could not be used | Try again, or sign in with your password |
| "Trouble signing in? Reference: XXXXXXXX" on the login page | A server-side session failure bounced you back | Quote that reference code to an admin so they can find the recorded cause |
| You are asked to sign in again although you were using the site | For security, every sign-in lasts a fixed time set by your club (7 days unless it chose otherwise), however much you use the site | Sign in again; your bookings and settings are unchanged |
| Google sign-in is refused | No linked Google account, or the account is ineligible | Link Google first from **Profile → Security → Connected accounts**, then retry |

## Related links

- Back to the [Member & Guest Guide](README.md) and the
  [documentation hub](../README.md).
- Sibling guides: [Joining the club](joining-the-club.md) (first sign-in),
  [Managing your family & household](managing-your-family.md).
- Reference: the [two-factor](../STATE_MACHINES.md#two-factor-login-lifecycle),
  [magic-link](../STATE_MACHINES.md#magic-link-sign-in-lifecycle), and
  [Google sign-in](../STATE_MACHINES.md#google-sign-in-lifecycle-profile-initiated-linking)
  lifecycles, and the
  [membership lifecycle invariants](../invariants/membership-lifecycle.md).
  Operators set the password policy with the
  [Login & Security](../guides/security.md) guide and handle deletion requests
  with the [Deletion Requests](../guides/deletion-requests.md) guide.
