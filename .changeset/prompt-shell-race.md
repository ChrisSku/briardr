---
"briardr": patch
---

**A new agent no longer starts without its prompt now and then.** With Herdr TUI, Briardr looks at the new pane's
shell before it hands the prompt over. Asked in the pane's first moments, Herdr names itself there, which
Briardr took for a shell it can't hand a prompt to. It now waits for the shell.
