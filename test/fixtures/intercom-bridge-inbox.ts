import { subscribe } from "node:diagnostics_channel";
import { IncomingMessage, ServerResponse } from "node:http";
import { isRecord } from "../../src/shared/unknown.ts";

// Observe pending long polls after Node dispatches the HTTP request, outside the audit sink.
subscribe("http.server.request.start", (event) => {
  if (
    !isRecord(event) ||
    !(event["request"] instanceof IncomingMessage) ||
    !(event["response"] instanceof ServerResponse)
  ) {
    return;
  }
  const url = new URL(event["request"].url ?? "", "https://localhost");
  const response = event["response"];
  if (url.pathname === "/v1/inbox" && Number(url.searchParams.get("waitMs")) > 0) {
    setImmediate(() => {
      if (!response.writableEnded) {
        console.log(
          JSON.stringify({ event: "fixture_inbox", after: Number(url.searchParams.get("after")) }),
        );
      }
    });
  }
});

await import("../../src/pi-intercom/bridge.ts");
