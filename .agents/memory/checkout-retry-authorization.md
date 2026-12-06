---
name: Checkout retry authorization
description: Why checkout retry scope must stay independent of later ownership changes.
---

Checkout retry authorization must remain tied to the original account or guest attempt, independently of an order's current owner.

**Why:** Account deletion can clear order ownership, and verified support recovery can assign it later. Recomputing retry scope from current ownership could turn a buyer's private receipt into a guest-accessible result or let another account inherit an earlier attempt.

**How to apply:** Keep the original attempt identity stable across account deletion and recovery. Treat a guest's random checkout key as a secret bearer capability; never expose it through receipt/history responses, logs, analytics, or URLs.
