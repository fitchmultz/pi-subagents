import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { isRecord, isUnknownArray } from "../../src/shared/unknown.ts";
import type { ExternalLastBatchRow, ExternalTransport, Json } from "../../src/durable/index.ts";
import { records } from "../support/assertions.ts";
import { memory } from "../support/durable-engine-memory.ts";
import { collectElements, createRoamCardHarness } from "../support/roam-card-harness.ts";
import { captureRoamWebFacet } from "../support/roam-web-copy.ts";

const INTERCOM_TOOL = "fitchmultz__subagents__tools__intercom";
const RUNS_TOOL = "fitchmultz__subagents__tools__agent_runs";

function intercomCall(value: object) {
  return { name: INTERCOM_TOOL, args: { kind: "object", value } } as const;
}

function liveReceipt(
  call: ReturnType<typeof intercomCall>,
  receipt: Awaited<ReturnType<ReturnType<typeof memory>["execution"]>>,
) {
  return {
    ...call,
    status: receipt.isError === true ? "error" : "done",
    details: receipt.details,
    output: receipt.rawOutput,
  };
}

function callMethod(target: Record<string, unknown>, key: string, ...args: unknown[]): unknown {
  const fn = target[key];
  assert.ok(typeof fn === "function", `Expected function ${key}`);
  return Reflect.apply(fn, undefined, args);
}

function renderedTextValues(node: unknown): unknown[] {
  const out: unknown[] = [];
  for (const el of collectElements(node)) {
    const children = el.props["children"];
    if (isUnknownArray(children)) {
      out.push(...children);
    } else {
      out.push(children);
    }
  }
  return out;
}

nodeTest(
  "Roam tool cards format runs, Intercom deliveries, errors, and cut arguments",
  async (t) => {
    const harness = await createRoamCardHarness(t);
    const { cardMod, cardWordsMod, webMod } = harness;
    const intercom = cardMod["intercomCard"];
    const runsCard = cardMod["runsCard"];
    assert.ok(isRecord(intercom) && isRecord(runsCard));
    const { copy } = captureRoamWebFacet(webMod);
    const headline = (locale: string, call: unknown): string => {
      const label = callMethod(intercom, "describe", call);
      assert.ok(isRecord(label) && isRecord(label["verb"]));
      const { key, params } = label["verb"];
      assert.ok(typeof key === "string" && isUnknownArray(params));
      return copy(locale, key, ...params);
    };
    const callDetailLines = (call: unknown) =>
      collectElements(callMethod(intercom, "callDetail", { call })).map(
        (el) => el.props["children"],
      );

    await t.test(
      "Intercom claims classify message fallback, empty/control clears, and input",
      () => {
        const runningCases: readonly (readonly [object, string])[] = [
          [{ kind: "object", value: { action: "claim", message: "Reviewing parser" } }, "update"],
          [
            {
              kind: "object",
              value: { action: "claim", workingOn: "", message: "Reviewing parser" },
            },
            "clear",
          ],
          [{ kind: "object", value: { action: "claim", workingOn: " \t " } }, "clear"],
          [
            { kind: "object", value: { action: "claim", workingOn: "\u0000\u0007\u001b" } },
            "clear",
          ],
          [{ kind: "object", value: { action: "claim", message: "\u0085 \t" } }, "clear"],
          [{ kind: "cut", text: '{"action":"claim","workingOn":"\\u0000\\t "' }, "clear"],
          // Cut args without workingOn must not assume clearing.
          [{ kind: "cut", text: '{"action":"claim","message":"Review' }, "update"],
        ];
        for (const [args, key] of runningCases) {
          assert.deepEqual(
            callMethod(intercom, "running", { name: INTERCOM_TOOL, status: "running", args }),
            { kind: "agent", verb: { namespace: "fitchmultz.subagents", key, params: [true] } },
          );
        }
        assert.equal(
          callMethod(intercom, "input", {
            args: { kind: "object", value: { action: "claim", workingOn: "\u0000\u001b " } },
          }),
          null,
        );
        assert.deepEqual(
          callMethod(intercom, "input", {
            args: { kind: "object", value: { action: "claim", workingOn: "  ship\nfix " } },
          }),
          { code: "ship fix" },
        );
      },
    );

    await t.test("nested Intercom sends distinguish a stopped call from failed delivery", () => {
      const send = {
        name: INTERCOM_TOOL,
        args: { kind: "object", value: { action: "send", to: "Editor", message: "Review" } },
        toolCall: "send-1",
        depth: 1,
      };
      for (const [status, key] of [
        ["failed", "failedMessage"],
        ["uncertain", "uncertainMessage"],
      ] as const) {
        const call = { ...send, status: "done", error: JSON.stringify({ status }) };
        assert.deepEqual(callMethod(intercom, "describe", call), {
          kind: "agent",
          verb: { namespace: "fitchmultz.subagents", key, params: ["Editor"] },
          object: "Editor",
        });
      }
      const cancelled = { ...send, status: "cancelled", error: '{"status":"uncertain"}' };
      assert.deepEqual(callMethod(intercom, "description", cancelled), {
        namespace: "fitchmultz.subagents",
        key: "stopped",
        params: [],
      });
    });

    await t.test(
      "card details extract bracketed errors, refusal/guidance fields, and done answers while rejecting cut JSON",
      () => {
        const inspect = {
          name: RUNS_TOOL,
          args: { kind: "object", value: { action: "inspect", runId: 1 } },
          diagnostics: [],
          toolCall: "inspect-1",
        };
        const cutReceipt = '{"accepted":false,"reason":"off';
        for (const [fields, line] of [
          [
            {
              status: "error",
              error: cutReceipt,
              diagnostics: [{ severity: "error", message: "Provider is offline" }],
            },
            "Provider is offline",
          ],
          [{ status: "error", error: cutReceipt }, "callFailed"],
          [
            {
              status: "error",
              error: "[provider_error] denied",
              output: '{"text":"Access expired"}',
            },
            "Access expired",
          ],
          [{ status: "error", error: " [provider_error] denied \n" }, "[provider_error] denied"],
          [
            {
              status: "cancelled",
              diagnostics: [{ severity: "error", message: " {worker} stopped \n" }],
            },
            "{worker} stopped",
          ],
        ] as const) {
          const detail = callMethod(runsCard, "detail", { call: { ...inspect, ...fields } });
          assert.ok(renderedTextValues(detail).includes(line), line);
        }
        assert.equal(
          callMethod(runsCard, "detail", {
            call: { ...inspect, status: "done", output: '{"text":"unfinished answer' },
          }),
          null,
        );

        const errorOnlyCall = {
          name: INTERCOM_TOOL,
          status: "error",
          args: { kind: "object", value: { action: "last", to: "away" } },
          details: { action: "last", status: "failed" },
          output: JSON.stringify({ error: "Peer offline" }),
          diagnostics: [],
          toolCall: "last-err-1",
        };
        const guidanceCall = {
          name: INTERCOM_TOOL,
          status: "error",
          args: { kind: "object", value: { action: "send", to: "away", message: "hi" } },
          details: { action: "send", status: "failed", reason: "  ", guidance: "Check recipient" },
          output: JSON.stringify({ ok: false }),
          diagnostics: [],
          toolCall: "send-err-2",
        };
        const cutErrCall = {
          ...errorOnlyCall,
          output: '{"error":"trun',
          error: '{"guidance":"cut',
        };
        for (const [call, expected] of [
          [errorOnlyCall, "Peer offline"],
          [guidanceCall, "Check recipient"],
          [cutErrCall, "callFailed"],
        ] as const) {
          assert.equal(callMethod(cardWordsMod, "refusalReason", call), undefined);
          const detail = callMethod(intercom, "detail", { call });
          assert.ok(renderedTextValues(detail).includes(expected), expected);
        }

        const doneLast = {
          name: INTERCOM_TOOL,
          status: "done",
          args: { kind: "object", value: { action: "last", to: "away" } },
          details: { action: "last", truncated: true, nextOffset: 5, length: 20 },
          output: JSON.stringify({ text: "hello" }),
          diagnostics: [],
          toolCall: "last-ok-1",
        };
        const doneTexts = renderedTextValues(callMethod(intercom, "detail", { call: doneLast }));
        assert.ok(doneTexts.includes("hello"));
        assert.ok(doneTexts.includes("truncation"));
      },
    );

    await t.test(
      "Intercom shows mixed deliveries and one localized no-retry advisory",
      async () => {
        const args = {
          action: "send",
          external: true,
          to: ["Away@desk", "AlsoAway@desk", "Taken@phone", "Wait@desk", "Lost@phone", "Missing"],
          message: "Private message",
        };
        const h = memory({
          externalTransport: {
            send: async () => assert.fail("Expected batch send"),
            sendBatch: async ({ to }) => {
              assert.deepEqual(to, args.to);
              return {
                results: [
                  { to: "Away@desk", recipient: "pi-EXACT@desk", accepted: true, delivered: true },
                  {
                    to: "AlsoAway@desk",
                    recipient: "pi-EXACT@desk",
                    accepted: true,
                    delivered: true,
                  },
                  { to: "Taken@phone", accepted: false, reason: "Recipient no longer present" },
                  { to: "Wait@desk", accepted: true, delivered: false, queued: true },
                  {
                    to: "Lost@phone",
                    accepted: false,
                    delivered: false,
                    deliveryUnknown: true,
                    reason: "Connection reset",
                  },
                ],
              };
            },
          },
        });
        const call = intercomCall(args);
        const receipt = await h.execution("intercom", args);
        const lines = callDetailLines(liveReceipt(call, receipt));
        for (const text of [...args.to, "Recipient no longer present", "Connection reset"]) {
          assert.ok(lines.includes(text), text);
        }
        assert.equal(lines.filter((line) => line === "uncertainGuidance").length, 1);
        assert.equal(lines.filter((line) => line === "resolvedRecipient").length, 2);
        assert.equal(copy("en", "resolvedRecipient", "pi-EXACT@desk"), "Recipient: pi-EXACT@desk");
        assert.match(copy("en", "uncertainGuidance"), /Do not retry automatically/u);
        assert.match(copy("de", "uncertainGuidance"), /Nicht automatisch erneut senden/u);

        const history = { ...call, status: "done", subject: receipt.subject() };
        assert.equal(headline("en", history), "Message results for 6 peers · Partial success");
        assert.equal(
          headline("de", history),
          "Zustellstatus für 6 Agenten · Teilweise erfolgreich",
        );
        assert.deepEqual(callMethod(intercom, "description", history), {
          namespace: "fitchmultz.subagents",
          key: "result",
          params: ["", "partial"],
        });
        assert.equal(callDetailLines(history).length, 0);
      },
    );

    await t.test(
      "Intercom reply pages keep both forms of continuation and never draw blank replies",
      async () => {
        const args = {
          action: "last",
          external: true,
          to: ["Away@desk", "Paged@desk", "Empty@desk", "Taken@phone"],
          offset: 1,
        };
        const h = memory({
          externalTransport: {
            send: async () => assert.fail("Expected batch read"),
            lastBatch: async () => ({
              results: [
                { to: "Away@desk", ok: true, text: "🪴", offset: 1, nextOffset: 3 },
                { to: "Paged@desk", ok: true, text: "Reply page", nextOffset: 10, totalLength: 20 },
                { to: "Empty@desk", ok: true, text: "" },
                { to: "Taken@phone", ok: false, error: "No reply" },
              ],
            }),
          },
        });
        const call = intercomCall(args);
        const receipt = await h.execution("intercom", args);
        const lines = new Set(callDetailLines(liveReceipt(call, receipt)));
        for (const line of [
          ...args.to,
          "🪴",
          "Reply page",
          "truncation",
          "truncationAt",
          "No reply",
        ]) {
          assert.ok(lines.has(line), line);
        }
        assert.ok(!lines.has(""));
        assert.equal(copy("en", "truncationAt", 3), "More available at offset 3.");
        assert.equal(copy("de", "truncationAt", 3), "Weitere Inhalte ab Position 3.");
        const history = { ...call, status: "done", subject: receipt.subject() };
        assert.equal(headline("en", history), "Reply results for 4 peers · Partial success");
        assert.equal(
          headline("de", history),
          "Antwortstatus für 4 Agenten · Teilweise erfolgreich",
        );
      },
    );

    await t.test(
      "Intercom firstReply batches render skipped rows without error styling",
      async () => {
        const args = {
          action: "last",
          external: true,
          to: ["Fast@desk", "Slow@desk"],
          firstReply: true,
        };
        const h = memory({
          externalTransport: {
            send: async () => assert.fail("Expected batch read"),
            lastBatchFirstReply: true,
            lastBatch: async () => ({
              results: [
                { to: "Fast@desk", ok: true, text: "First answer", offset: 0, totalLength: 12 },
                { to: "Slow@desk", ok: false, skipped: true, error: "Skipped after first reply." },
              ],
            }),
          },
        });
        const call = intercomCall(args);
        const receipt = await h.execution("intercom", args);
        const live = liveReceipt(call, receipt);
        const elements = collectElements(callMethod(intercom, "callDetail", { call: live }));
        const lines = new Set(elements.map((el) => el.props["children"]));
        assert.ok(lines.has("Fast@desk"));
        assert.ok(lines.has("Slow@desk"));
        assert.ok(lines.has("First answer"));
        assert.equal(lines.has("Skipped after first reply."), false);
        assert.equal(
          elements.some(
            (el) =>
              typeof el.props["className"] === "string" && el.props["className"].includes("error"),
          ),
          false,
        );
        assert.equal(copy("en", "result", "", "skipped"), "Skipped");
        assert.equal(copy("de", "result", "", "skipped"), "Übersprungen");
        const history = { ...call, status: "done", subject: receipt.subject() };
        assert.equal(headline("en", history), "1 of 2 checked · 1 skipped");
        assert.equal(headline("de", history), "1 geprüft · 1 übersprungen");
        const summary = callMethod(intercom, "describe", history);
        assert.ok(isRecord(summary));
        assert.deepEqual(callMethod(intercom, "description", history), summary["verb"]);
      },
    );

    await t.test("Intercom previews exhaustive fallback before a held read finishes", async () => {
      const args = {
        action: "last",
        external: true,
        exact: true,
        firstReply: true,
        to: ["Held@desk", "Ready@desk", "Empty@desk", "Failed@desk"],
      };
      const release = Promise.withResolvers<undefined>();
      const publication = Promise.withResolvers<undefined>();
      const published: Json[] = [];
      let progress: ((row: ExternalLastBatchRow) => void) | undefined;
      const held = { to: "Held@desk", ok: true, text: "Held reply" };
      const ready = {
        to: "Ready@desk",
        recipient: "Pi-Ready@desk",
        ok: true,
        text: "Ready reply",
      };
      const empty = { to: "Empty@desk", ok: true, text: "\u200b" };
      const failed = { to: "Failed@desk", ok: false, error: "Offline" };
      const transport: ExternalTransport = {
        send: async () => assert.fail("Expected a history read"),
        lastBatch: async (input, _context, onProgress) => {
          if (input.firstReply === true) {
            assert.equal(onProgress, undefined);
            return { results: [ready] };
          }
          assert.equal(Object.hasOwn(input, "firstReply"), false);
          progress = onProgress;
          onProgress?.({ ...ready, to: "ready@desk", text: "Wrong ID case" });
          onProgress?.(ready);
          onProgress?.({ ...ready, text: "Duplicate row" });
          onProgress?.(empty);
          onProgress?.(failed);
          publication.resolve(undefined);
          await release.promise;
          return { results: [ready, failed, empty, held] };
        },
      };
      const h = memory(
        { externalTransport: transport },
        {
          toolDetails: async (details) => {
            published.push(details);
            // A slow UI commit must not hold the final tool result.
            await new Promise<never>(() => {});
          },
        },
      );
      const call = intercomCall(args);
      const running = h.execution("intercom", args);
      await publication.promise;
      try {
        assert.equal(published.length, 3);
        assert.deepEqual(published.at(-1), {
          action: "last",
          progress: {
            completed: 3,
            total: 4,
            latest: { to: "Ready@desk", recipient: "Pi-Ready@desk", text: "Ready reply" },
          },
        });
        const live = { ...call, status: "running", details: published.at(-1) };
        for (const key of ["detail", "callDetail"]) {
          const lines = renderedTextValues(callMethod(intercom, key, { call: live }));
          assert.equal(lines.filter((line) => line === "Ready reply").length, 1);
          assert.ok(lines.includes("replyReadProgress"));
          assert.ok(lines.includes("replyFrom"));
          assert.ok(!lines.includes("Held reply"));
        }
        assert.equal(copy("en", "replyReadProgress", 3, 4), "3 of 4 reads finished");
      } finally {
        release.resolve(undefined);
      }
      const final = await running;
      assert.equal(final.details["progress"], undefined);
      assert.deepEqual(
        records(final.output["results"]).map((row) => row["to"]),
        args.to,
      );
      progress?.(held);
      assert.equal(published.length, 3, "late progress after final");
      transport.lastBatchFirstReply = true;
      await h.execution("intercom", args);
      assert.equal(published.length, 3, "firstReply should not publish running details");
    });

    await t.test("Intercom one-peer batches retain their name and delivery status", async () => {
      const args = {
        action: "send",
        external: true,
        to: ["One@desk"],
        message: "Private body ".repeat(20),
      };
      const call = intercomCall(args);
      const h = memory({
        externalTransport: {
          send: async () => ({
            deliveryUnknown: true,
            reason: "Connection dropped after submission",
          }),
          sendBatch: async ({ operationId }) => {
            if (operationId === 12) {
              return { results: [{ to: "One@desk", accepted: false, reason: "Peer refused" }] };
            }
            if (operationId === 13) {
              throw new Error("Transport closed after dispatch");
            }
            return {
              results: [{ to: "One@desk", accepted: true, delivered: false, queued: true }],
            };
          },
        },
      });
      for (const [id, en, de] of [
        [11, "Message queued", "Nachricht in der Warteschlange"],
        [12, "Failed", "Fehlgeschlagen"],
        [13, "Delivery uncertain", "Zustellung ungewiss"],
      ] as const) {
        const receipt = await h.execution("intercom", args, id);
        const live = liveReceipt(call, receipt);
        assert.equal(headline("en", live), `Message results for One@desk · ${en}`);
        assert.equal(headline("de", live), `Zustellstatus für One@desk · ${de}`);
        const history = {
          ...call,
          status: live.status,
          args: { kind: "cut", text: `${JSON.stringify(args).slice(0, 197)}...` },
          subject: receipt.isError === true ? { action: "send", count: 1 } : receipt.subject(),
          ...(receipt.isError === true ? { error: receipt.rawOutput } : {}),
        };
        assert.equal(headline("en", history), `Message results for One@desk · ${en}`);
        if (id !== 11) {
          assert.ok(callMethod(intercom, "failure", history) !== undefined);
        }
      }
      const scalar = { ...args, to: "One@desk" };
      const receipt = await h.execution("intercom", scalar, 14);
      assert.deepEqual(
        callDetailLines(liveReceipt(intercomCall(scalar), receipt)).filter(
          (line) => typeof line === "string",
        ),
        ["uncertain", "Connection dropped after submission", "uncertainGuidance"],
      );
    });

    await t.test("Intercom live wording ends on failure or interruption", async () => {
      const h = memory({
        externalTransport: { send: async () => assert.fail("Expected batch operation") },
      });
      const args = { action: "last", external: true, to: ["Away@desk", "Taken@phone"] };
      const last = intercomCall(args);
      assert.equal(headline("en", { ...last, status: "running" }), "Reading replies from 2 peers");
      assert.equal(
        headline("de", { ...last, status: "running" }),
        "Antworten von 2 Agenten werden gelesen",
      );
      assert.equal(
        headline("en", { ...intercomCall({ ...args, to: ["Away@desk"] }), status: "running" }),
        "Reading a reply from Away@desk",
      );
      await assert.rejects(h.execution("intercom", args), (error: unknown) => {
        assert.ok(error instanceof Error);
        const failed = { ...last, status: "error", error: error.message };
        assert.equal(headline("en", failed), "Reply results for 2 peers · Failed");
        assert.ok(callDetailLines(failed).includes(error.message));
        return true;
      });
      const empty = { ...args, to: [] };
      await assert.rejects(h.execution("intercom", empty), (error: unknown) => {
        assert.ok(error instanceof Error);
        const failed = { ...intercomCall(empty), status: "error", error: error.message };
        assert.equal(headline("en", failed), "No peers to read replies from");
        assert.equal(headline("de", failed), "Keine Agenten für die Antwortabfrage");
        return true;
      });
      const send = intercomCall({ ...args, action: "send", message: "Private message" });
      assert.equal(
        headline("de", { ...send, status: "running" }),
        "Nachricht an 2 Agenten wird gesendet",
      );
      assert.equal(
        headline("en", { ...send, status: "interrupted" }),
        "Message results for 2 peers · Interrupted",
      );
    });

    await t.test("runs cards summarize list, unhandled, handled batches, and steered runs", () => {
      for (const [action, verb, descKey] of [
        ["list", "list", "runs"],
        ["unhandled", "listUnhandled", "unhandled"],
      ] as const) {
        const call = {
          name: RUNS_TOOL,
          status: "done",
          args: { kind: "object", value: { action } },
          subject: { action, total: 1 },
          output: '{"runs":[{"runId":1,"name":"Editor","status":"answered"}],"offset":0,"total":1}',
        };
        assert.deepEqual(callMethod(runsCard, "describe", call), {
          kind: "agent",
          verb: { namespace: "fitchmultz.subagents", key: verb, params: [false] },
        });
        assert.deepEqual(callMethod(runsCard, "description", call), {
          namespace: "fitchmultz.subagents",
          key: descKey,
          params: [1],
        });
        assert.equal(callMethod(runsCard, "detail", { call }), null);
      }
      const directBatch = {
        name: RUNS_TOOL,
        status: "done",
        args: { kind: "object", value: { action: "handled", ids: ["2", "1", "2"] } },
      };
      const retainedBatch = {
        ...directBatch,
        args: { kind: "cut", text: '{"action":"handled","ids":[' },
        subject: { action: "handled", status: "handled", count: 2 },
      };
      for (const call of [directBatch, retainedBatch]) {
        assert.deepEqual(callMethod(runsCard, "describe", call), {
          kind: "agent",
          verb: { namespace: "fitchmultz.subagents", key: "handledRuns", params: [2, false] },
        });
        assert.equal(callMethod(runsCard, "description", call), "");
      }
      const steered = {
        name: RUNS_TOOL,
        status: "done",
        args: {
          kind: "object",
          value: { action: "continue", runId: 1, prompt: "Focus on the parser." },
        },
        subject: { action: "continue", status: "steered", label: "Editor" },
      };
      assert.deepEqual(callMethod(runsCard, "describe", steered), {
        kind: "agent",
        verb: { namespace: "fitchmultz.subagents", key: "steer", params: ["Editor", false] },
        object: "Editor",
      });
    });

    await t.test(
      "linear JSON prefix scanner skips leading containers and null and stops on incomplete tokens",
      () => {
        const cases: readonly (readonly [string, string, Record<string, unknown>])[] = [
          [
            INTERCOM_TOOL,
            '{"attachments":[{"type":"snippet","name":"a","content":"{fake:\\"stop\\"}"}],"action":"send","to":"Editor","message":"trun',
            { action: "send", label: "Editor" },
          ],
          [RUNS_TOOL, '{"ids":["1","2"],"action":"handled"}', { action: "handled" }],
          [
            RUNS_TOOL,
            '{"model":null,"action":"continue","readOnly":true,"prompt":"next',
            { action: "continue", readOnly: true },
          ],
          [INTERCOM_TOOL, '{"attachments":[{"content":"\\"action\\":\\"send\\"', { action: "" }],
        ];
        for (const [name, text, expected] of cases) {
          const parsed = callMethod(cardWordsMod, "presentation", {
            name,
            status: "running",
            args: { kind: "cut", text },
          });
          assert.ok(isRecord(parsed));
          for (const [key, value] of Object.entries(expected)) {
            assert.equal(parsed[key], value);
          }
        }
      },
    );
  },
);
