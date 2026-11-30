import type { Provider } from './events';
import { sessionStatus, type Session } from './state';

export class WindowSessions {
  private keys = new Set<string>();
  private excluded = new Set<string>();
  private order: string[] = [];
  private running: string[] = [];
  private active?: string;
  provider?: Provider;

  get added(): ReadonlySet<string> { return this.keys; }

  included(sessions: readonly Session[], now = Date.now()): Session[] {
    const latest = new Map<string, Session>();
    for (const session of sessions) {
      const { identity, turn, updated } = session.root;
      if (!turn || identity.runtime === 'Exec') continue;
      const group = identity.provider + ':' + identity.workspace;
      const previous = latest.get(group);
      if (!previous || updated > previous.root.updated) latest.set(group, session);
    }
    const recent = new Set(latest.values());
    return sessions.filter(session => !this.excluded.has(session.key) &&
      (this.keys.has(session.key) || recent.has(session) || live(session, now)));
  }

  setAdded(keys: readonly string[]): void {
    this.keys = new Set(keys);
    for (const key of keys) this.excluded.delete(key);
  }

  remove(key: string): void {
    this.keys.delete(key);
    this.excluded.add(key);
    if (this.active === key) this.active = undefined;
  }

  detect(): void {
    this.setAdded([]);
    this.excluded.clear();
    this.order = [];
    this.running = [];
    this.active = undefined;
  }

  select(key: string, sessions: readonly Session[]): boolean {
    if (!this.visible(sessions).some(session => session.key === key)) return false;
    this.active = key;
    return true;
  }

  visible(sessions: readonly Session[], now = Date.now()): readonly Session[] {
    return this.candidates(this.included(sessions, now));
  }

  candidates(sessions: readonly Session[]): readonly Session[] {
    return this.provider ? sessions.filter(session => this.provider === session.root.identity.provider) : sessions;
  }

  /**
   * Running sessions first, in `running` order: newly running sessions join at the end, and drags between
   * running sessions reorder them. The rest keep the saved order.
   */
  ordered(sessions: readonly Session[], active?: string, now = Date.now()): Session[] {
    const saved = this.saved(sessions, active);
    const byKey = new Map(saved.filter(session => sessionStatus(session.root, now) === 'Running').map(session => [session.key, session]));
    this.running = this.running.filter(key => byKey.has(key));
    for (const key of byKey.keys()) if (!this.running.includes(key)) this.running.push(key);
    return [...this.running.map(key => byKey.get(key) as Session), ...saved.filter(session => !byKey.has(session.key))];
  }

  private saved(sessions: readonly Session[], active?: string): Session[] {
    if (active && !this.order.length && sessions.some(session => session.key === active)) this.order.push(active);
    const remaining = new Map(sessions.map(session => [session.key, session]));
    const ordered = this.order.flatMap(key => {
      const session = remaining.get(key);
      if (!session) return [];
      remaining.delete(key);
      return [session];
    });
    this.order.push(...remaining.keys());
    return [...ordered, ...remaining.values()];
  }

  move(source: string, target: string, after: boolean, sessions: readonly Session[], now = Date.now()): boolean {
    const visible = this.visible(sessions, now);
    if (source === target || !visible.some(session => session.key === source) || !visible.some(session => session.key === target)) return false;
    this.ordered(this.included(sessions, now), this.activeKey(visible, now), now);
    // A drag between two running sessions reorders the running group; any other drag edits the saved order.
    const list = this.running.includes(source) && this.running.includes(target) ? this.running : this.order;
    list.splice(list.indexOf(source), 1);
    list.splice(list.indexOf(target) + Number(after), 0, source);
    return true;
  }

  activeKey(visible: readonly Session[], now = Date.now()): string | undefined {
    if (visible.some(session => session.key === this.active)) return this.active;
    return visible.reduce<Session | undefined>((first, session) => {
      if (!first) return session;
      const firstLive = live(first, now);
      const sessionLive = live(session, now);
      if (sessionLive !== firstLive) return sessionLive ? session : first;
      return session.root.updated > first.root.updated ? session : first;
    }, undefined)?.key;
  }
}

function live(session: Session, now: number): boolean {
  const status = sessionStatus(session.root, now);
  return status === 'Running' || status === 'Waiting';
}
