import { isAddressName } from "./validation.ts";

export const REMOTE_CLI_MODEL = "remote-cli";
export const REMOTE_BRIDGE_MODEL = "remote-bridge";

export function validReturnAddress(value: Readonly<Record<string, unknown>>): boolean {
  return value["returnAddress"] === undefined || isAddressName(value["returnAddress"]);
}

function validDurableMailbox(value: Readonly<Record<string, unknown>>): boolean {
  return (
    value["durableMailbox"] === undefined ||
    (value["model"] === REMOTE_BRIDGE_MODEL && value["durableMailbox"] === true)
  );
}

function validNativeSender(value: Readonly<Record<string, unknown>>): boolean {
  return (
    value["nativeSender"] === undefined ||
    (value["model"] === REMOTE_CLI_MODEL && value["nativeSender"] === true)
  );
}

function validRelaySenderId(value: Readonly<Record<string, unknown>>): boolean {
  return (
    value["relaySenderId"] === undefined ||
    (value["model"] === REMOTE_CLI_MODEL &&
      typeof value["relaySenderId"] === "string" &&
      /^remote-[a-f0-9]{32}$/.test(value["relaySenderId"]))
  );
}

export function validRemoteSessionMetadata(value: Readonly<Record<string, unknown>>): boolean {
  return validDurableMailbox(value) && validNativeSender(value) && validRelaySenderId(value);
}
