export function modelSwitchChoices<T extends { channel: string; provider: string; modelId: string }>(
  catalog: T[],
  current?: { channel: string; provider: string; modelId: string },
): T[] {
  const usable = catalog.filter((item) => item.channel === "api_key" && item.modelId.trim().length > 0);
  if (!current) return usable;
  return usable.filter(
    (item) =>
      item.channel !== current.channel || item.provider !== current.provider || item.modelId !== current.modelId,
  );
}
