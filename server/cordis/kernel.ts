import type { PluginDescriptor } from '../../shared/types.ts';

export type Disposer = () => void;

export interface PluginMetadata {
  id: string;
  name: string;
  packageName: string;
  category: PluginDescriptor['category'];
  description: string;
  inject?: string[];
  provides?: string[];
  scope?: 'root' | 'agent';
  removable?: boolean;
  sourceCode?: string;
}

export type PluginFactory<TConfig = unknown> = (ctx: CordisContext, config: TConfig) => void | Disposer;

export interface CordisPlugin<TConfig = unknown> extends PluginMetadata {
  apply: PluginFactory<TConfig>;
}

interface InternalFiber {
  meta: PluginMetadata;
  state: 'active' | 'unloaded' | 'failed';
  tools: Set<string>;
  disposers: Disposer[];
  childContexts: CordisContext[];
  error?: string;
}

type EventListener = (...args: unknown[]) => void;

/**
 * Lightweight, portable Cordis-compatible IoC container for Cortex Harness.
 * Implements hierarchical contexts, scoped service provisioning, effect lifecycles,
 * dependency checks (`inject`), and deterministic reverse-order disposal.
 */
export class CordisContext {
  readonly parent: CordisContext | null;
  readonly services: Map<string, unknown>;
  readonly fibers: Map<string, InternalFiber>;
  readonly listeners: Map<string, Set<EventListener>>;
  readonly scopeName: 'root' | 'agent';
  private activeFiber: InternalFiber | null = null;
  private disposed = false;

  constructor(parent: CordisContext | null = null, scopeName: 'root' | 'agent' = 'root') {
    this.parent = parent;
    this.scopeName = scopeName;
    this.services = parent ? parent.services : new Map<string, unknown>();
    this.fibers = parent ? parent.fibers : new Map<string, InternalFiber>();
    this.listeners = parent ? parent.listeners : new Map<string, Set<EventListener>>();
  }

  fork(scopeName: 'root' | 'agent' = 'agent'): CordisContext {
    return new CordisContext(this, scopeName);
  }

  provide(name: string, instance: unknown): Disposer {
    this.services.set(name, instance);
    const disposer = () => {
      if (this.services.get(name) === instance) {
        this.services.delete(name);
      }
    };
    if (this.activeFiber) {
      this.activeFiber.disposers.push(disposer);
    }
    return disposer;
  }

  get<T = unknown>(name: string): T | undefined {
    return this.services.get(name) as T | undefined;
  }

  require<T = unknown>(name: string): T {
    const svc = this.services.get(name);
    if (svc === undefined) {
      throw new Error(`Cordis dependency "${name}" is not mounted in the current Context.`);
    }
    return svc as T;
  }

  on(event: string, listener: EventListener): Disposer {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set<EventListener>();
      this.listeners.set(event, set);
    }
    set.add(listener);
    const disposer = () => {
      set?.delete(listener);
    };
    if (this.activeFiber) {
      this.activeFiber.disposers.push(disposer);
    }
    return disposer;
  }

  emit(event: string, ...args: unknown[]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(...args);
      } catch {
        // Isolate listener failures from emitter flow
      }
    }
  }

  effect(callback: () => void | Disposer): Disposer {
    const maybeDisposer = callback();
    const disposer: Disposer = typeof maybeDisposer === 'function' ? maybeDisposer : () => {};
    if (this.activeFiber) {
      this.activeFiber.disposers.push(disposer);
    }
    return disposer;
  }

  registerToolOwnership(toolName: string, disposer: Disposer): void {
    if (this.activeFiber) {
      this.activeFiber.tools.add(toolName);
      this.activeFiber.disposers.push(() => {
        this.activeFiber?.tools.delete(toolName);
        disposer();
      });
    }
  }

  plugin<TConfig = unknown>(plugin: CordisPlugin<TConfig>, config?: TConfig): Disposer {
    if (this.disposed) {
      throw new Error(`Cannot mount plugin "${plugin.id}" on a disposed CordisContext.`);
    }

    if (this.fibers.has(plugin.id)) {
      this.unmount(plugin.id);
    }

    const missingDeps = (plugin.inject ?? []).filter((dep) => !this.services.has(dep));
    const fiber: InternalFiber = {
      meta: {
        id: plugin.id,
        name: plugin.name,
        packageName: plugin.packageName,
        category: plugin.category,
        description: plugin.description,
        inject: plugin.inject ?? [],
        provides: plugin.provides ?? [],
        scope: plugin.scope ?? this.scopeName,
        removable: plugin.removable ?? false,
        sourceCode: plugin.sourceCode,
      },
      state: 'active',
      tools: new Set<string>(),
      disposers: [],
      childContexts: [],
    };

    this.fibers.set(plugin.id, fiber);

    if (missingDeps.length > 0) {
      fiber.state = 'failed';
      fiber.error = `Missing injected services: ${missingDeps.join(', ')}`;
      return () => this.unmount(plugin.id);
    }

    const pluginCtx = this.fork(plugin.scope ?? this.scopeName);
    pluginCtx.activeFiber = fiber;
    fiber.childContexts.push(pluginCtx);

    try {
      const cleanup = plugin.apply(pluginCtx, (config ?? {}) as TConfig);
      if (typeof cleanup === 'function') {
        fiber.disposers.push(cleanup);
      }
      this.emit('cordis/plugin-mounted', plugin.id);
    } catch (err) {
      fiber.state = 'failed';
      fiber.error = err instanceof Error ? err.message : String(err);
      this.runDisposers(fiber);
    }

    return () => this.unmount(plugin.id);
  }

  unmount(pluginId: string): boolean {
    const fiber = this.fibers.get(pluginId);
    if (!fiber) return false;
    this.runDisposers(fiber);
    fiber.state = 'unloaded';
    this.fibers.delete(pluginId);
    this.emit('cordis/plugin-unmounted', pluginId);
    return true;
  }

  private runDisposers(fiber: InternalFiber): void {
    const list = [...fiber.disposers].reverse();
    fiber.disposers = [];
    for (const dispose of list) {
      try {
        dispose();
      } catch {
        // Best-effort deterministic teardown
      }
    }
    fiber.tools.clear();
  }

  inspect(): PluginDescriptor[] {
    return [...this.fibers.values()].map((fiber) => ({
      id: fiber.meta.id,
      name: fiber.meta.name,
      packageName: fiber.meta.packageName,
      category: fiber.meta.category,
      description: fiber.meta.description,
      inject: fiber.meta.inject ?? [],
      provides: fiber.meta.provides ?? [],
      tools: [...fiber.tools],
      state: fiber.state,
      scope: fiber.meta.scope ?? 'root',
      removable: fiber.meta.removable ?? false,
      sourceCode: fiber.meta.sourceCode,
    }));
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const ids = [...this.fibers.keys()].reverse();
    for (const id of ids) {
      this.unmount(id);
    }
  }
}
