---
name: API code generation validation
description: Non-obvious limits of the installed Orval Zod generator.
---

The installed Orval Zod generator defaults to generating response validators only for HTTP 200, and OpenAPI integer parameters are generated as numbers without integer validation.

**Why:** A recovery route's 201 response validator was absent after successful codegen, and a fractional path ID passed generated validation.

**How to apply:** Check generated exports before relying on response validators for non-200 statuses. Preserve appropriate HTTP semantics; configure generation or provide explicit validation when needed. Extend generated numeric ID schemas with `.int()` at the server boundary.
