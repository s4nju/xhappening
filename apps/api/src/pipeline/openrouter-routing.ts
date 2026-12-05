const DEEPSEEK_PROVIDER_ORDER = ['pearl-research', 'particle-ai'];

export function getOpenRouterProviderRouting(model: string) {
  if (!/^deepseek\//i.test(model)) return undefined;

  return {
    order: DEEPSEEK_PROVIDER_ORDER,
    only: DEEPSEEK_PROVIDER_ORDER,
    allow_fallbacks: true,
  };
}
