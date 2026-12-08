/**
 * Package wiring.
 *
 * `pi.extensions` lists ONE entry: index.ts loads the voice and media domains by
 * calling their factories. That is a structural claim no runtime test can reach
 * cheaply (it needs a full fake ExtensionAPI), so it is pinned here by reading
 * the two files. It exists because the split into three entries cost a second
 * config singleton, a second debug context and a globalThis-mirrored dispatcher
 * state — regressions there are invisible until something subtle breaks.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const read = (relative) => readFileSync(new URL(relative, import.meta.url), "utf8");

test("the package declares a single extension entry", () => {
  const pkg = JSON.parse(read("../package.json"));
  assert.deepEqual(pkg.pi.extensions, ["./extensions/index.ts"]);
});

test("index.ts loads the voice and media domains itself", () => {
  const source = read("../extensions/index.ts");
  assert.match(source, /import voiceExtension, \{ voiceStatusLine \} from "\.\/voice\.js"/);
  assert.match(source, /import mediaExtension, \{[^}]*\} from "\.\/media\.js"/);
  assert.match(source, /await voiceExtension\(pi\)/);
  assert.match(source, /await mediaExtension\(pi\)/);
});

test("the voice dispatcher state is plain module state, not a globalThis mirror", () => {
  // It only had to be mirrored while voice.ts was loaded as its own entry.
  const source = read("../extensions/voice.ts");
  assert.doesNotMatch(source, /DISPATCHER_STATE_KEY/);
  assert.doesNotMatch(source, /globalThis as unknown as Record<string, unknown>\)\[DISPATCHER_STATE_KEY\]/);
});
