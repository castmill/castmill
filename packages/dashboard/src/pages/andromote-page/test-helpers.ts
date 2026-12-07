import { encodeJsonFrame, FrameType } from './protocol';

/** Minimal WebSocket stand-in for Andromote tests. */
export class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static reset() {
    MockWebSocket.instances = [];
  }
  static get last() {
    return MockWebSocket.instances[MockWebSocket.instances.length - 1];
  }

  readyState = 0;
  binaryType = 'blob';
  bufferedAmount = 0;
  sent: Uint8Array[] = [];
  closeCode: number | undefined;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(public url: string) {
    MockWebSocket.instances.push(this);
  }

  send(data: Uint8Array) {
    this.sent.push(new Uint8Array(data));
  }

  close(code?: number) {
    this.closeCode = code;
    this.readyState = 3;
  }

  open() {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }

  receive(bytes: Uint8Array) {
    const buffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength
    );
    this.onmessage?.({ data: buffer } as MessageEvent);
  }

  receiveJson(type: number, message: unknown) {
    this.receive(encodeJsonFrame(type, message));
  }

  event(message: unknown) {
    this.receiveJson(FrameType.Event, message);
  }

  system(message: unknown) {
    this.receiveJson(FrameType.System, message);
  }

  /** Simulates the server or network closing the socket. */
  drop() {
    this.readyState = 3;
    this.onerror?.(new Event('error'));
    this.onclose?.({ code: 1006 } as CloseEvent);
  }

  /** Decoded CONTROL messages sent by the client. */
  controls(): any[] {
    const decoder = new TextDecoder();
    return this.sent
      .filter((frame) => frame[0] === FrameType.Control)
      .map((frame) => JSON.parse(decoder.decode(frame.subarray(1))));
  }
}

export const asWebSocket = MockWebSocket as unknown as typeof WebSocket;
