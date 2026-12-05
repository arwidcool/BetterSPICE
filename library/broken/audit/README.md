# Entries retired by the model audit

Generated 2026-11-07T03:10:05Z by `tools/model-index/audit_apply.py` from `tools/model-index/audit/*.json`.

The audit (one model per part, every model checked) found these entries wrong or junk, with no correct copy of the part and no clear fix from a datasheet. They are out of the catalog; the model files in `library/raw` are untouched. One row per entry in `index.csv`, full records in `<kind>.json`. `audit_apply.py restore` (or a rebuild without the decision) brings them back.

**715 entries retired.**

| kind | retired |
|---|---|
| other | 416 |
| diode | 92 |
| regulator | 72 |
| npn | 43 |
| pnp | 42 |
| opamp | 17 |
| zener | 17 |
| led | 5 |
| schottky | 4 |
| nmos | 3 |
| pmos | 2 |
| reference | 2 |
