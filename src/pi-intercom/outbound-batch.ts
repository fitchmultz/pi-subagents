import type { DeviceTarget, RemoteDevices } from "./devices.ts";
import {
  deliveryFailure,
  missingLocalTarget,
  sendCancelled,
  sendFailure,
} from "./outbound-results.ts";
import { resolveSendTarget, targetsSelf } from "./outbound-target.ts";
import type { ToolResultLike } from "./runtime-types.ts";
import { toolError } from "./tool-arguments.ts";
import { dispatchToolBatch, type TargetPlan } from "./tool-batch.ts";
import type { IntercomTransport } from "./transport.ts";
import type { SendOptions, SendResult, SessionInfo } from "./types.ts";

interface SendBatch {
  readonly active: IntercomTransport;
  readonly devices: Readonly<
    Pick<RemoteDevices, "address" | "destination" | "resolveBatch" | "sendBatch">
  >;
  readonly options: SendOptions;
  readonly signal: AbortSignal | undefined;
  readonly from: Pick<SessionInfo, "id" | "name" | "cwd"> | undefined;
  readonly isReply: (to: string) => boolean;
  readonly accepted: (
    to: string,
    result: SendResult,
    recipient: string | undefined,
  ) => ToolResultLike;
  readonly confirm?:
    | ((targets: readonly string[]) => Promise<ToolResultLike | undefined>)
    | undefined;
  readonly begin?: () => void;
}

export async function executeSendBatch(
  targets: readonly string[],
  batch: SendBatch,
): Promise<ToolResultLike> {
  const { active, devices, options, signal, from, isReply, accepted } = batch;
  const receipt = (to: string, recipient: string | undefined, result: SendResult) => {
    if (!result.accepted) {
      return deliveryFailure(to, result);
    }
    try {
      return accepted(to, result, recipient);
    } catch (error) {
      return sendFailure(error, { kind: "acknowledged", result });
    }
  };
  const notSent = (error: unknown) =>
    signal?.aborted === true ? sendCancelled() : sendFailure(error, { kind: "not-sent" });

  async function plan(
    to: string,
    lookup: Pick<IntercomTransport, "listSessions">,
  ): Promise<TargetPlan<DeviceTarget>> {
    try {
      signal?.throwIfAborted();
      const target = await resolveSendTarget(lookup, devices, to, isReply);
      if (target === null) {
        return { result: missingLocalTarget(to) };
      }
      if (targetsSelf(target, active.sessionId)) {
        return { result: toolError("Cannot message the current session") };
      }
      if (target.kind === "remote") {
        return { remote: target };
      }
      if (target.exact !== true) {
        return { result: missingLocalTarget(to) };
      }
      return {
        local: target.to,
        run: async () => {
          if (signal?.aborted === true) {
            return sendCancelled();
          }
          try {
            return receipt(to, target.to, await active.send(target, options));
          } catch (error) {
            return sendFailure(error, { kind: "unconfirmed" });
          }
        },
      };
    } catch (error) {
      return { result: notSent(error) };
    }
  }
  return await dispatchToolBatch(targets, plan, {
    active,
    devices,
    resolve: (group) => devices.resolveBatch(group, signal),
    failed: notSent,
    async dispatch(group) {
      try {
        const result = await devices.sendBatch(
          active,
          group.map(({ target }) => target),
          { options, signal, from },
        );
        return group.map(({ to }, index) => {
          const item = result[index];
          return item?.ok === true
            ? receipt(to, item.value.recipient, item.value)
            : sendFailure(item?.error, { kind: "unconfirmed" });
        });
      } catch (error) {
        return group.map(() => notSent(error));
      }
    },
    confirm: batch.confirm,
    begin: batch.begin,
  });
}
