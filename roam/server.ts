import {
  bool,
  type Context,
  defineFacet,
  keyed,
  method,
  nul,
  obj,
  type Static,
} from "@earendil-works/pi-roam/v1";
import { switchSchemas } from "@earendil-works/pi-roam/v1/harness";
import { checkLocks, policySnapshot, thingServer } from "@earendil-works/pi-roam/v1/server";
import { SUBAGENTS_SWITCHES, SubagentsToolsId, SubagentsToolsKind } from "./contract.ts";
import { subagentsPlugin } from "./plugin.ts";

const { Tool, Disabled } = switchSchemas(SUBAGENTS_SWITCHES);
type Disabled = Static<typeof Disabled>;
const Switches = obj({ disabled: Disabled });
const switches = subagentsPlugin.document("tool-switches", {
  version: 1,
  schema: Switches,
  keyed: true,
  persist: true,
  initial: () => ({ disabled: [] }),
  checkpointWhen: () => true,
});
const SwitchesStore = subagentsPlugin.local("switches-store", {
  version: 1,
  params: {},
  members: {
    switches: keyed(Switches),
    set: method(obj({ thing: SubagentsToolsId, disabled: Disabled }), nul()),
    toggle: method(obj({ thing: SubagentsToolsId, tool: Tool, on: bool() }), Disabled),
    clear: method(obj({ thing: SubagentsToolsId }), nul()),
  },
});

export default defineFacet((host) => {
  host.serve(SwitchesStore, (_params, self) => {
    const stored = self.document(switches);
    const policy = policySnapshot(self);
    const update = (
      thing: SubagentsToolsId,
      change: (before: Disabled) => Disabled,
      ctx: Context,
    ) =>
      self.tx(async (tx) => {
        const draft = await tx.draft(stored, thing);
        const from = [...draft.disabled];
        const to = change(from);
        tx.check(() =>
          checkLocks(
            policy,
            SubagentsToolsKind.name,
            thing,
            [{ field: "disabled", from, to }],
            ctx,
          ),
        );
        draft.disabled = to;
        return to;
      }, ctx);

    return {
      switches: stored,
      set: async ({ thing, disabled }, ctx) => {
        await update(thing, () => disabled, ctx);
        return null;
      },
      toggle: ({ thing, tool, on }, ctx) =>
        update(
          thing,
          (off) => (on ? off.filter((name) => name !== tool) : [...new Set([...off, tool])]),
          ctx,
        ),
      clear: async ({ thing }, ctx) => {
        await stored.retire(thing, ctx);
        return null;
      },
    };
  });
  thingServer(host, SubagentsToolsKind, {
    implement: ({ thing, self }) => {
      const store = self.get(SwitchesStore, {});
      const value = store.switches.at(thing);
      return {
        disabled: () => self.derive([value], ([{ disabled }]) => disabled),
        switchTool: ({ tool, on }, ctx) => store.toggle({ thing, tool, on }, ctx),
      };
    },
    making: async ({ thing, input }, ctx) => {
      await (await ctx.get(SwitchesStore, {})).set({ thing, disabled: input.disabled }, ctx);
    },
    deleted: async (thing, ctx) => {
      await (await ctx.get(SwitchesStore, {})).clear({ thing }, ctx);
    },
    policy: {
      value: {
        fields: { disabled: Disabled },
        read: async (thing, ctx) => ({
          disabled:
            (await (await ctx.get(SwitchesStore, {})).switches.get(thing, ctx))?.disabled ?? [],
        }),
        apply: async (thing, { disabled }, ctx) => {
          if (disabled === undefined) {
            return {};
          }
          await (await ctx.get(SwitchesStore, {})).set({ thing, disabled }, ctx);
          return { disabled: { kind: "written" } };
        },
      },
      lock: { withholds: ["edit"] },
    },
  });
});
