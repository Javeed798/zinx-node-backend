export function callSocketRoom(callId: string): string {
  return `call:${callId}`;
}

export type ChatCallMode = 'audio' | 'video';

export type ChatCallParticipant = {
  userId: string;
  userName: string;
};

export type ActiveChatCall = {
  callId: string;
  workspaceId: string;
  channelId: string;
  mode: ChatCallMode;
  hostId: string;
  startedAt: number;
  participants: ChatCallParticipant[];
  channelName?: string;
  channelType?: 'DIRECT' | 'CHANNEL';
};
