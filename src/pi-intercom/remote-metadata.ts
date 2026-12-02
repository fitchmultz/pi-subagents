import { isAddressName } from "./validation.ts";

export const REMOTE_CLI_MODEL = "remote-cli";
export const REMOTE_CLI_NATIVE_MODEL = "remote-cli-native";
export const REMOTE_BRIDGE_MODEL = "remote-bridge";

export function validReturnAddress(value: Readonly<Record<string, unknown>>): boolean {
  return (
    value.returnAddress === undefined ||
    (isAddressName(value.returnAddress) &&
      value.expectsReply !== true &&
      value.replyTo === undefined)
  );
}

export function validDurableMailbox(value: Readonly<Record<string, unknown>>): boolean {
  return (
    value.durableMailbox === undefined ||
    (value.model === REMOTE_BRIDGE_MODEL && value.durableMailbox === true)
  );
}
