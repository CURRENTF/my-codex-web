import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import type { UiEvent, UiEventPayloads } from "@codex-web/shared-types";

type EventIds = Pick<UiEvent, "threadId" | "sideChatId">;
type EventArgs = {
  [Type in keyof UiEventPayloads]: [type: Type, payload: UiEventPayloads[Type], ids?: EventIds];
}[keyof UiEventPayloads];

export class EventGateway extends EventEmitter<{ event: [UiEvent] }> {
  private readonly server = new WebSocketServer({ noServer: true });
  private seq = 0;

  constructor(private readonly authenticate: (request: IncomingMessage) => boolean) {
    super();
    this.server.on("connection", (socket) => {
      socket.send(JSON.stringify(this.event("connection.ready", { connected: true })));
    });
  }

  get currentSeq(): number { return this.seq; }

  handleUpgrade(request: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer): void {
    if (!this.authenticate(request)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    this.server.handleUpgrade(request, socket, head, (webSocket) => this.server.emit("connection", webSocket, request));
  }

  publish(...args: EventArgs): UiEvent {
    const event = this.event(...args);
    const data = JSON.stringify(event);
    for (const client of this.server.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(data);
    }
    this.emit("event", event);
    return event;
  }

  close(): void {
    for (const client of this.server.clients) client.close(1001, "Server shutting down");
    this.server.close();
  }

  private event(...[type, payload, ids = {}]: EventArgs): UiEvent {
    // The tuple pairs each event type with its payload before adding the envelope.
    return { seq: ++this.seq, type, emittedAt: Date.now(), payload, ...ids } as UiEvent;
  }
}
