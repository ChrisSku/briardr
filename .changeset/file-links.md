---
"briardr": patch
---

**Files named in the terminal open with a click or a tap.** A path like `src/main.rs:12:5`, in a compiler's
error, a diff or what an agent writes, opens in the Files tab at that line, and a folder in its tree; so do
hyperlinks to files, which Briardr refused before. Only names of files in the stream's folder are links, which
the host is asked about, so other text with a slash or a dot stays text. Holding one, or right-clicking it,
offers to open it or copy its path. Plugins can take these files with `onTerminalFile`.
