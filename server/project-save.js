"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

function saveProject(file, document, options = {}) {
  const directory = path.dirname(file);
  const prefix = path.basename(file) + ".writer-";
  const name = prefix + process.pid + "-" + randomUUID();
  const lock = path.join(directory, name);
  const fd = fs.openSync(lock, "wx");
  try {
    // Each contender owns a unique name. A crashed writer's lease can be
    // reclaimed without ever unlinking a newer writer's lease.
    for (const other of fs.readdirSync(directory)) {
      if (other === name || !other.startsWith(prefix)) continue;
      const match = /^(\d+)-[\da-f-]{36}$/.exec(other.slice(prefix.length));
      if (!match) continue;
      try { process.kill(Number(match[1]), 0); }
      catch (err) {
        if (err.code === "ESRCH") {
          fs.rmSync(path.join(directory, other), { force: true });
          continue;
        }
      }
      throw new Error("CONFLICT: another writer is saving this project");
    }
    if (options.guard) options.guard();
    if (document && typeof document === "object") {
      if (typeof options.batchId === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(options.batchId)) document.lastBatchId = options.batchId;
      else delete document.lastBatchId;
    }
    writeDocument(file, document);
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}

function writeDocument(file, document) {
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temporary, JSON.stringify(document, null, 2), { flag: "wx" });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
module.exports = { saveProject };
