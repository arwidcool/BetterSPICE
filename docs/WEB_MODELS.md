# My models in the web app (app.bspicesim.com)

The hosted web app ships only openly licensed models. Users bring their own SPICE model files instead. Nothing is uploaded or redistributed: the files live in the user's browser (IndexedDB `betterspice-models`) and never leave it.

Wording rule: in the browser app every part runs on its generic model, and vendor SPICE models need the desktop app, the full experience.

## What happens to a file
- Added by the file picker (several at once) or by dropping it on the My models section. Extensions `.lib .mod .sub .subckt .cir .inc .sp .spi .spice .txt .ckt .cki .model .mdl`.
- Kept: name, size, SHA-256, every `.SUBCKT` (name, nodes) and `.MODEL` (name, type, parameters), the `.PARAM` values, an encrypted flag, and the text itself (a Blob, so a large file is not in the list).
- Chromium: "Open a model folder" (`showDirectoryPicker`). The folder's files are indexed in place and not copied. The handle is kept, and the browser asks permission again on the next visit (the Allow again button). Other browsers get the multi-select file picker.
- Limits: a file over 20 MB or with more than 2,000 `.SUBCKT` plus `.MODEL` cards is refused with a message, a binary file and a file with no card are refused, the stored copies together stay under 200 MB. Folder files do not count towards the 200 MB.
- The reader (`ui/src/web/modelParse.ts`) is linear and bounded: it walks the text with indexOf, cuts a logical line at 20,000 characters, has no backtracking regex, stops after 5 s, and reads parameter expressions with its own small parser. Nothing is evaluated with eval.

## What runs
- A plain `.MODEL` card of D, NPN, PNP, NMOS / PMOS (level 1 to 3), VDMOS, NJF, PJF becomes a part of that engine type with the card's numbers under their ngspice names (the same keys as the catalog's model-params). It runs in the live view and Simulate. Keys the engine does not read are listed in the placement toast and left out. Keys the card does not set are cleared so the engine default applies, as ngspice does.
- Other cards or levels (BSIM, VBIC, switches, ...) are listed with the reason and cannot be placed. No generic stand-in.
- A `.SUBCKT` is placed as a box with its own nodes. In the browser it does not run until a later version, the desktop app runs it (Diagnostics code `W_WEB_USERSUB`). "Part Wizard..." opens the wizard with the file attached to map the nodes to package pins.
- An encrypted model is placed with the existing message (`W_WEB_ENCRYPTED`, desktop app only).

## What travels with a circuit
The part carries one string, `p.userModel = "<card|sub|enc>|<file name>|<name>"`. The model text is never written into the .bsc or a share link. For a plain card the numeric parameters are on the part, because that is how it simulates, so they travel and the reader's copy runs the same. The share dialog gives one line for it ("N parts came from your own model files ... The model files themselves are not in the link").

Opening a circuit that names a model file the reader does not have never adds anything to the reader's store. A subcircuit part says its file is not in this browser. The reader adds the file under My models if they have it.

Desktop and the plain browser build: all of this is behind `IS_WEB_APP`. The desktop app is unchanged.
