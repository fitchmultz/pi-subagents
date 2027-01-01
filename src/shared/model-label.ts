const FIREWORKS_MODEL_PATH = /^accounts\/[^/]+\/(?:models|routers|deployments)\/([^/]+)$/u;

export function fireworksModelLeaf(model: string): string | undefined {
  return FIREWORKS_MODEL_PATH.exec(model)?.[1];
}
