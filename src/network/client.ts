/**
 * 浏览器端 WebSocket 客户端。
 *
 * 只负责连接与消息收发；房间状态、重连与会话恢复由 Pinia store 处理。
 */

import type { ClientMessage, ServerMessage } from './protocol';

export type NetworkStatus = 'idle' | 'connecting' | 'open' | 'closed' | 'error';

export class NetworkClient {
  private ws: WebSocket | null = null;
  private messageHandlers = new Set<(message: ServerMessage) => void>();
  private statusHandlers = new Set<(status: NetworkStatus, detail?: string) => void>();
  private currentUrl = '';
  private status: NetworkStatus = 'idle';

  get url(): string {
    return this.currentUrl;
  }

  get readyState(): NetworkStatus {
    return this.status;
  }

  connect(url: string): void {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.currentUrl = url;
    this.setStatus('connecting');
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch (error) {
      this.setStatus('error', error instanceof Error ? error.message : String(error));
      return;
    }
    this.ws = socket;
    socket.onopen = () => {
      if (this.ws !== socket) return;
      this.setStatus('open');
    };
    socket.onmessage = (event) => {
      if (this.ws !== socket) return;
      let message: ServerMessage;
      try {
        message = JSON.parse(String(event.data)) as ServerMessage;
      } catch {
        return;
      }
      for (const handler of this.messageHandlers) handler(message);
    };
    socket.onerror = () => {
      if (this.ws !== socket) return;
      this.setStatus('error', '连接失败');
    };
    socket.onclose = () => {
      if (this.ws !== socket) return;
      this.ws = null;
      // 握手失败时保留 error 状态，避免被 closed 覆盖后看起来像“正在重连”。
      if (this.status !== 'error') this.setStatus('closed');
    };
  }

  send(message: ClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  onMessage(handler: (message: ServerMessage) => void): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  onStatus(handler: (status: NetworkStatus, detail?: string) => void): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  close(): void {
    const socket = this.ws;
    this.ws = null;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        socket.close();
      } catch {
        // ignore
      }
    }
    this.setStatus('idle');
  }

  private setStatus(status: NetworkStatus, detail?: string): void {
    this.status = status;
    for (const handler of this.statusHandlers) handler(status, detail);
  }
}
