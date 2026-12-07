"use strict";
/* MontClip#436: one place where a test asks for a browser.

   Each test file used to write

     const browser = (() => { try { return require("../server/export-jobs").findBrowser(); }
                              catch { return null; } })();

   and one of them (test/export-dialog-light-title.test.js) required `"../export-jobs"`, which does
   not exist. The catch turned that into "no Chrome / Edge", so the whole contrast suite was
   skipped: a green line in CI that measured nothing at all. The skip reason was false, and nothing
   said so.

   Two rules now:
   - a module that cannot be loaded is an error of the test file, not a reason to skip (load errors
     reach the runner, so a wrong path fails loudly);
   - only a machine without Chrome / Edge returns null, and the caller skips with that wording.

   MONTCLIP_CHROME still wins, exactly as before: server/export-jobs reads it. */
module.exports = {
  /** The browser server/export-jobs would use for a headless run, or null when this machine has none. */
  findBrowser() {
    const mod = require("../server/export-jobs");   // must not be swallowed: see the header
    if (typeof mod.findBrowser !== "function") throw new Error("server/export-jobs has no findBrowser()");
    return mod.findBrowser();
  },
};
