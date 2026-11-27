import type { Provider } from './events';
import type { Session } from './state';

export class WindowSessions {
  private keys = new Set<string>();
  private active?: string;
  provider?: Provider;

  has(key: string): boolean {
    return this.keys.has(key);
  }

  replace(keys: readonly string[], sessions: readonly Session[]): void {
    this.keys = new Set(keys);
    if (this.active && !this.keys.has(this.active)) this.active = undefined;
    this.chooseDefault(sessions);
  }

  select(key: string, sessions: readonly Session[]): boolean {
    if (!this.visible(sessions).some(session => session.key === key)) return false;
    this.active = key;
    return true;
  }

  visible(sessions: readonly Session[]): Session[] {
    return sessions.filter(session => this.has(session.key) && (!this.provider || this.provider === session.root.identity.provider));
  }

  activeKey(sessions: readonly Session[]): string | undefined {
    this.chooseDefault(sessions);
    const visible = this.visible(sessions);
    return visible.some(session => session.key === this.active) ? this.active : this.first(visible)?.key;
  }

  private chooseDefault(sessions: readonly Session[]): void {
    if (!this.active) this.active = this.first(sessions.filter(session => this.has(session.key)))?.key;
  }

  private first(sessions: readonly Session[]): Session | undefined {
    return sessions.reduce<Session | undefined>((first, session) => {
      if (!first) return session;
      const before = session.root.identity.started ?? Infinity;
      const after = first.root.identity.started ?? Infinity;
      return before < after ? session : first;
    }, undefined);
  }
}
