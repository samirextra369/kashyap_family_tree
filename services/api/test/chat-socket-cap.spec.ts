import { chatSocketCap, DEFAULT_CHAT_SOCKET_CAP } from '../src/modules/chat/chat-socket-cap';

describe('chat websocket cap (H-2)', () => {
  it('defaults to 500 and accepts a bounded override', () => {
    expect(chatSocketCap({})).toBe(DEFAULT_CHAT_SOCKET_CAP);
    expect(chatSocketCap({ CHAT_SOCKET_MAX_CONNECTIONS: '1200' })).toBe(1200);
  });
  it('ignores invalid or out-of-range values', () => {
    for (const v of ['abc', '50', '99999', '1.5', '']) expect(chatSocketCap({ CHAT_SOCKET_MAX_CONNECTIONS: v })).toBe(500);
  });
});
