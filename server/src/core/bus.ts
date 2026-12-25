import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import type { StreamEvent } from '../types.js';

interface Subscriber {
  id: string;
  res: Response;
  codes: Set<string>;
  /** 正在看哪个品种的图表。 */
  focus: string | null;
  visitor: string;
}

/** 同时在线的上限。再多就拒绝，避免有人开一堆空连接把内存占满。 */
export const MAX_CLIENTS = 500;
/** 同一个访客的上限。没有这条，一个人就能把上面的名额占满，别人全都连不上；定得宽是因为一间办公室常共用一个地址。 */
export const MAX_PER_VISITOR = 100;

/**
 * 单个连接最多允许积压的字节数。
 *
 * 合上盖子的笔记本、断了网的手机不会主动断开，继续往里写只会全堆在内存里；
 * 超过这个量就当它已经不在了，浏览器醒来后会自动重连并拿到完整快照。
 */
const MAX_BACKLOG_BYTES = 1024 * 1024;

/**
 * SSE 扇出中心。
 *
 * 所有浏览器共享服务端的同一份轮询数据 —— 100 个页面和 1 个页面消耗完全相同的
 * 金十额度，这是本项目能在 1500 次/天限制下做到"实时"的前提。
 */
export class StreamBus {
  private subs = new Map<string, Subscriber>();
  /** 所有人订阅的并集，问得很勤，有人进出或改订阅时才重算。 */
  private wanted: string[] | null = null;
  private listeners = new Set<() => void>();

  get size(): number {
    return this.subs.size;
  }

  /** 还能不能再接这个访客的一条连接。 */
  accepts(visitor: string): boolean {
    if (this.subs.size >= MAX_CLIENTS) return false;
    let mine = 0;
    for (const sub of this.subs.values()) if (sub.visitor === visitor) mine++;
    return mine < MAX_PER_VISITOR;
  }

  /** 现在开着页面的是哪些访客。 */
  visitors(): Set<string> {
    return new Set([...this.subs.values()].map((sub) => sub.visitor));
  }

  /** 所有在线客户端订阅的品种并集。 */
  subscribedCodes(): readonly string[] {
    return (this.wanted ??= [...new Set([...this.subs.values()].flatMap((sub) => [...sub.codes]))]);
  }

  /** 正在被人看图表的品种，各有哪些访客在看。 */
  charts(): Map<string, Set<string>> {
    const charts = new Map<string, Set<string>>();
    for (const { focus, visitor } of this.subs.values()) {
      if (focus) charts.set(focus, (charts.get(focus) ?? new Set()).add(visitor));
    }
    return charts;
  }

  /** 有人来、有人走、有人改订阅时触发。 */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify(): void {
    this.wanted = null;
    for (const fn of this.listeners) fn();
  }

  /** 返回的 id 是随机串：它是改订阅的唯一凭据，猜得到的话谁都能改别人的。 */
  add(res: Response, codes: string[], focus: string | null, visitor = ''): string {
    const id = randomUUID();
    this.subs.set(id, { id, res, codes: new Set(codes), focus, visitor });
    this.notify();
    return id;
  }

  /** 连接已经不在时返回 false。 */
  update(id: string, codes: string[], focus: string | null): boolean {
    const sub = this.subs.get(id);
    if (!sub) return false;
    sub.codes = new Set(codes);
    sub.focus = focus;
    this.notify();
    return true;
  }

  remove(id: string): void {
    if (this.subs.delete(id)) this.notify();
  }

  /** 广播给所有订阅者；行情事件只发给真正订阅了该品种的连接。 */
  broadcast(event: StreamEvent): void {
    const payload = frameOf(event);
    for (const sub of [...this.subs.values()]) {
      if (event.type === 'quote' && !sub.codes.has(event.quote.code)) continue;
      // K 线只推给正在看这个品种的连接
      if (event.type === 'kline' && sub.focus !== event.code) continue;
      this.write(sub, payload);
    }
  }

  sendTo(id: string, event: StreamEvent): void {
    const sub = this.subs.get(id);
    if (sub) this.write(sub, frameOf(event));
  }

  closeAll(): void {
    for (const sub of this.subs.values()) sub.res.end();
    this.subs.clear();
    this.wanted = null;
  }

  private write(sub: Subscriber, payload: string): void {
    if (sub.res.writableLength > MAX_BACKLOG_BYTES || sub.res.destroyed) {
      sub.res.destroy();
      this.remove(sub.id);
      return;
    }
    sub.res.write(payload);
  }
}

const frameOf = (event: StreamEvent): string => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
