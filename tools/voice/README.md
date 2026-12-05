# Voice lint (`tools/voice/`)

The voice lint applies the project's writing rules to text. `lint.mjs` holds the rules (`RULES`) and the functions `lintText`, `lintMarkdown` and `lintHtml`. `texts.mjs` finds the user-facing text: the UI strings, the generated HTML pages, the Rust string literals, the documentation files, the MCP tool list and agent skill, the setup texts of every platform, and the other user and reference documents of docs/ (the reference documents only for the vague tails of rule LT63). `check.mjs` runs the lint over each of those areas with what is allowed and why, and returns the hits left, one line each. The bar is zero hits. `ui/tests/voice-lint.test.mjs` and `tools/manual/build.mjs` call `check.mjs`. Run `node tools/voice/lint.mjs FILE_OR_FOLDER` for a file or folder (exit code 1 on any hit), or `node tools/voice/check.mjs [ui|pages|rust|docs|manual|examples|website|whatsnew|codedocs|agent|installer|userdocs|refdocs]` for a whole area.

## Files

| File | What it does |
|---|---|
| `check.mjs` | The per-area runs: which text each area covers, the allowances, and the printed hits. The examples, website, whatsnew and codedocs areas also forbid semicolons. The website area adds the rules W0 to W7 below. |
| `lint.mjs` | The rules and the functions `lintText`, `lintMarkdown`, `lintHtml`, plus a command line. |
| `texts.mjs` | Finds the user-facing text: `uiTexts`, `pageTexts`, `rustTexts` and `docFiles`, each piece with file and line. |

## The website area

`check.mjs website` reads every text a visitor, a search engine or an AI crawler reads on the site (`the design mockup`, or the folder in `BS_SITE_SRC`): the prose, the title, alt, aria and data-label, data-cap, data-alt and data-tip attributes, the description, title and image-alt meta tags in any attribute order, every JSON-LD string, and llms.txt and robots.txt. Besides the lint and the semicolon rule it runs these rules:

| Rule | What it finds |
|---|---|
| W0 | A JSON-LD block that does not parse |
| W1 | Generator faults in the text: `.html.html`, `undefined`, `NaN`, `[object Object]`, `${...}` |
| W2 | A title or heading in Title Case (VOICE.md AI23). Names such as KiCad or Monte Carlo and words in brackets are left alone |
| W3 | Straight and curly apostrophes on one page (P5) |
| W4 | A hyphen used as a minus sign before a number (N8) |
| W5 | One term spelled two ways on the site: catalog and catalogue, I2C and I²C, open source and source-available (AI7) |
| W6 | The author written as both "I" and "we" |
| W7 | A figure that disagrees with what it counts: the features counter and "N features" against the rows of features.html, the manual page count against the PDF (through Poppler's `pdfinfo`), the number of calculators against the pages in calculators/, and one .dmg and Mac Full installer size on every page |

`the design mockup` runs this area before `check` and `live` and stops on any hit. `--allow-voice "<reason>"` goes on and logs the reason in `.claude/voice-override.log`.
