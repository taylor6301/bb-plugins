# bb-plugin-date-line

A tiny bb mod: one line above the chat box with today's date and the days
left in this month, for example `Sunday 6 December 2026 · 25 days left in December`.
It refreshes itself just after midnight.

- `app.tsx` registers a bare composer banner (`app.composer.customize`).
- `server.ts` is an empty entry, because bb requires one.

Install:

```
bb plugin install git:https://github.com/taylor6301/bb-plugins.git@main --plugin date-line
```

Switch off: `bb plugin disable date-line`. Back on: `bb plugin enable date-line`.
