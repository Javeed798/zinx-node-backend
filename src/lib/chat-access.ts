/** Canonical DM slug for two workspace members (stable ordering). */
export function workspaceDirectChannelSlug(userIdA: string, userIdB: string): string {
  const [a, b] = userIdA < userIdB ? [userIdA, userIdB] : [userIdB, userIdA];
  return `dm:${a}:${b}`;
}

export function chatSocketRoom(workspaceId: string, channelId: string): string {
  return `chat:${workspaceId}:${channelId}`;
}

export function workspaceSocketRoom(workspaceId: string): string {
  return `workspace:${workspaceId}`;
}
