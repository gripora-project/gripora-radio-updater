import assert from "node:assert/strict";
import { test } from "node:test";
import { mayBeCardFault } from "../dist/app/card-fault.js";
import { BrowserCardStore, setRetryPauses } from "../dist/app/browser-store.js";
import { SourceMissing } from "../dist/app/transaction.js";

test("a failed read-back or a refused file call points to the card, anything else does not", () => {
  assert(mayBeCardFault(new Error("File verification failed: SCRIPTS/GR/gr.lua")));
  assert(!mayBeCardFault(new SourceMissing("File verification failed: GRUPDATE/staging/a")));
  assert(!mayBeCardFault(new DOMException("full", "QuotaExceededError")));
  assert(!mayBeCardFault(new Error("Select the root of a EdgeTX radio card.")));
});

test("a refused file call points to the card only when the card refused it", async () => {
  setRetryPauses([0]);
  for (const [name, card] of Object.entries({ NotReadableError: true, InvalidStateError: true, QuotaExceededError: false })) {
    const refusal = () => new DOMException("refused", name), refuse = async () => { throw refusal(); };
    const store = new BrowserCardStore({ kind: "directory", name: "card", getFileHandle: refuse, getDirectoryHandle: refuse, async *values() { throw refusal(); } });
    for (const work of [() => store.read("a.lua"), () => store.list(""), () => store.write("a.lua", new Uint8Array(1)), () => store.remove("a.lua")])
      await assert.rejects(work(), (error) => error instanceof DOMException && error.name === name && mayBeCardFault(error) === card);
    assert(!mayBeCardFault(refusal()), "the same error of a ZIP on the computer or of a download");
  }
});
