/**
 * What the last transport probe of a node died of, while it is silent. "Not sealed" has two
 * causes, an old agent and one that is off, and only the first is cured by an upgrade: a refusal
 * reads this to say which. The probe in lib/agentClient.ts sets it, and clears it on any answer.
 */
const silent = new Map<number, string>();

export const noteNodeSilence = (serverId: number, reason: string | null): void => {
  if (reason === null) silent.delete(serverId);
  else silent.set(serverId, reason);
};
export const nodeSilence = (serverId: number | undefined): string | null => (serverId === undefined ? null : silent.get(serverId) ?? null);
