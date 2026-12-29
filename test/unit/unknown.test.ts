import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { errorMessage } from "../../src/shared/unknown.ts";

nodeTest("startup failures retain exact text for non-Error throws", () => {
  assert.equal(errorMessage("CONTROLLED_SDK_STARTUP_TEXT"), "CONTROLLED_SDK_STARTUP_TEXT");
  assert.equal(errorMessage(7n), "7");
  assert.equal(errorMessage(undefined), "undefined");
  assert.equal(
    errorMessage({ code: "ENOENT", path: "/tmp/config.json" }),
    '{"code":"ENOENT","path":"/tmp/config.json"}',
  );
  assert.equal(
    errorMessage({
      code: "EACCES",
      path: "/tmp/config.json",
      token: "secret-token",
      headers: { authorization: "Bearer secret" },
    }),
    '{"code":"EACCES","path":"/tmp/config.json"}',
  );
  assert.equal(errorMessage({ token: "secret-token" }), "Unserializable failure");
});
