# Turning on AI Diagnostics

Audience: Operator

## What it is

AI Diagnostics answers "why is this booking, member, payment or job in the state it
is in?" from the Help button on any admin screen. It reads the system and
explains; it never changes anything. It is **not** the AI help assistant: it has
its own Anthropic key and its own monthly budget, and it is off until you switch
it on. Its setup page is **Admin → Help & system → AI Diagnostics**
(`/admin/system/ai-diagnostics`), and it does not exist until the module is on.

Setup is four screens, in this order. The order matters: the key and budget
boxes are on the setup page, and the setup page is Not Found while the module is
off.

## When you'd use it

- The club wants officers to ask why something is stuck, instead of chasing a
  developer.
- You switched it on earlier and the Help panel says it is not ready.

## Step-by-step

You need someone with edit access to Support & System for steps 1 and 4, and a
**Full Admin** for step 3. One person can hold both.

1. **Switch the module on.** Open **Admin → Club settings → Modules**. The
   AI Diagnostics card begins "Switch the module on first". Tick the card.
   A second tick appears: "I understand that switching on AI Diagnostics sends
   these excerpts to Anthropic, which may process them outside New Zealand."
   Until you tick it, Save stays greyed and says "Tick the statement about where
   AI Diagnostics sends data before saving." Tick it, press **Save**, and you
   should see "Module settings saved." If "Confirm it's you" opens, confirm.
2. **Open the setup page.** Go to **Admin → Help & system → AI Diagnostics**.
   Under **Status** you should see "Not ready yet", Module "On", Credential
   "Not configured", and under "What is still needed" the first item reads "No
   Anthropic API key has been saved for AI Diagnostics. A Full Admin needs to
   enter one." with a **Go to the API key** link.
3. **Save the key** (Full Admin). In the **Anthropic API key** card, whose
   state reads "Not configured", paste a key from the club's own Anthropic
   account into **API key** and press **Save API key**. It must not be the AI help
   assistant's key. You should see "Saved. The key is write-only and never shown
   again." and the state change to "Saved".
4. **Set the monthly budget.** In **Monthly budget**, change the **Monthly budget (NZD)** box
   from zero to an amount and press **Save**. You should see "Saved." and the
   "What is still needed" list disappear. The budget starts at zero, which stops
   every paid question.
5. **Check it.** The status now reads "Ready to use". Open the **Help** button on
   any admin screen or the finance area, choose **Diagnostics**, and ask. On the
   bookings, booking requests, waitlist, payments and refund lists, the
   stethoscope beside a row makes that row the subject.

"Record lookups" ("Working" or "Not available") sits beside the verdict and
never changes it: questions are answered either way, and the deploy repairs the
read-only database login for you.

## Cost per question

The budget is a hard monthly cutoff in the club's currency; the figures below are
New Zealand dollars. Every question is made of up to 8 round trips to the
model, and before each one the budget holds back 72 cents, the most it could
cost. The most one question can therefore cost is **NZ$5.76**, and a budget
under NZ$0.72 cannot start a question at all. What a question actually costs
is settled afterwards and is "usually far smaller" than that ceiling. No typical
figure has been measured, so read it from your own budget card: after a week,
**Spent this month** divided by **Questions asked** is your cost per question.

**A suggested first month: NZ$10**, the figure the AI help assistant starts with.
That is an assumption borrowed from the sibling product, not a measurement of
Diagnostics. It covers one worst-case question with room to spare. Raise it
if **Spent this month** approaches it; the most you can set is $5,000.00.

## Settings reference

| Setting | Where | Who | Default |
| --- | --- | --- | --- |
| AI Diagnostics module | Admin → Club settings → Modules | Edit access to Support & System | Off |
| API key | Anthropic API key card | Full Admin | Not configured |
| Monthly budget | Monthly budget section | Edit access to Support & System | Zero |

## Troubleshooting

| On screen | Meaning | Do |
| --- | --- | --- |
| "AI Diagnostics is switched off" in the Help panel | The module is off | **Open Modules** and do step 1 |
| "The monthly budget is zero, so no question can be answered." | Budget never set | **Go to the monthly budget**; someone with edit access to Support & System sets it above zero |
| "The monthly budget is not shown to your admin role." | You lack support access | Ask someone with support access |
| "Diagnostics has not been given its own API key yet." | No key saved | A Full Admin does step 3 |
| "The saved Anthropic API key can no longer be read, because the app's encryption settings changed." (Re-enter required) | The stored key will not decrypt | A Full Admin enters the key again |
| "Anthropic rejected the API key saved for Diagnostics" | The key is wrong or revoked | A Full Admin enters a working key |
| "Diagnostics has reached this month's spending limit" | Budget used up | Raise the budget, or wait for next month |
| "Diagnostics is not ready to answer questions in this deployment yet." | Something above is missing | Open the setup page and follow "What is still needed" |
| "The club's settings could not be read just now" | A temporary read fault | Try again shortly. Do not switch the module on |
| "Setup could not be checked just now" | A temporary check fault | Try again shortly |
| "AI Diagnostics cannot see this page" | The page is not one it knows | Ask from a bookings, member or payment screen |
| Record lookups "Not available" | The read-only database login is not set up yet | Nothing to do; the next deploy fixes it |

## Related links

- [Documentation hub](../README.md)
- [Modules](modules.md) and [AI Help Assistant](ai-help.md)
- [Deployment and operator reference](../ai-diagnostics/deployment.md), [the screens in detail](../ai-diagnostics/ux.md)
