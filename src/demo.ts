import { appMessage, Connection, LinkEvents, OutgoingFile, SendResult } from "./link";

/**
 * A pretend second device, so LAN Link and plugins built on it can be tried
 * with one phone. It echoes everything and nothing leaves this device.
 */
export class DemoLink implements Connection {
  readonly peerName = "Demo device";
  readonly isDemo = true;
  readonly id = "demo";
  isOpen = false;

  constructor(private events: LinkEvents) {}

  start(): void {
    this.isOpen = true;
    this.events.onOpen();
  }

  sendMessage(text: string): void {
    this.later(() => this.events.onMessage(`Echo: ${text}`));
  }

  sendApp(channel: string, data: unknown): void {
    // Round-trips through JSON like the real link, so the same mistakes show up here.
    const m = JSON.parse(appMessage(channel, data)) as { data: unknown };
    this.later(() => this.events.onApp(channel, m.data));
  }

  async sendFile({ path, data, plugin }: OutgoingFile): Promise<SendResult> {
    if (!this.isOpen) throw new Error("The connection was lost");
    this.later(() => this.events.onMessage(`Pretended to receive ${plugin ? "a plugin" : path} (${data.byteLength} bytes)`));
    return { status: "saved", path };
  }

  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.events.onClose();
  }

  private later(run: () => void): void {
    if (!this.isOpen) throw new Error("Not connected");
    window.setTimeout(() => this.isOpen && run(), 300);
  }
}
