# Voice lint (`tools/voice/`)

The voice lint applies the project's writing rules to text. `lint.mjs` holds the rules (`RULES`) and the functions `lintText`, `lintMarkdown` and `lintHtml`. `texts.mjs` finds the user-facing text: the UI strings, the generated HTML pages, the Rust string literals, the documentation files, the MCP tool list and agent skill, the setup texts of every platform, and the other user and reference documents of docs/ (the reference documents only for the vague tails of rule LT63). `check.mjs` runs the lint over each of those areas with what is allowed and why, and returns the hits left, one line each. The bar is zero hits. `ui/tests/voice-lint.test.mjs` and `tools/manual/build.mjs` call `check.mjs`. Run `node tools/voice/lint.mjs FILE_OR_FOLDER` for a file or folder (exit code 1 on any hit), or `node tools/voice/check.mjs [ui|pages|rust|docs|manual|examples|website|whatsnew|codedocs|agent|installer|userdocs|refdocs]` for a whole area.

## Files

| File | What it does |
|---|---|
| `check.mjs` | The per-area runs: which text each area covers, the allowances, and the printed hits. The examples, website, whatsnew and codedocs areas also forbid semicolons. |
| `lint.mjs` | The rules and the functions `lintText`, `lintMarkdown`, `lintHtml`, plus a command line. |
| `texts.mjs` | Finds the user-facing text: `uiTexts`, `pageTexts`, `rustTexts` and `docFiles`, each piece with file and line. |
