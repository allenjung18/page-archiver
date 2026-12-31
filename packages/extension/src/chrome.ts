export interface Tab {
  id?: number;
  url?: string;
  title?: string;
  incognito?: boolean;
}

export interface InjectionResult<T> {
  frameId: number;
  result?: T;
}

export interface ScriptTarget {
  tabId: number;
  allFrames?: boolean;
}

export interface Scripting {
  executeScript(details: { target: ScriptTarget; files: string[] }): Promise<InjectionResult<unknown>[]>;
  executeScript<A extends unknown[], R>(details: { target: ScriptTarget; func: (...args: A) => R; args?: A }): Promise<InjectionResult<Awaited<R>>[]>;
}

export interface StorageArea {
  get(keys: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

export interface DownloadItem {
  id: number;
  state: "in_progress" | "interrupted" | "complete";
  filename: string;
  error?: string;
}

export interface Downloads {
  search(query: { id: number }): Promise<DownloadItem[]>;
  download(options: { url: string; filename: string; conflictAction?: "uniquify" | "overwrite" | "prompt"; saveAs?: boolean }): Promise<number>;
}

export interface Event<F> {
  addListener(listener: F): void;
}

export interface MessageSender {
  id?: string;
  url?: string;
  tab?: Tab;
}

export interface Port {
  name: string;
  disconnect(): void;
  onDisconnect: Event<() => void>;
}

export interface TabEvents {
  onCreated: Event<(tab: Tab) => void>;
  onRemoved: Event<(tabId: number) => void>;
  onUpdated: Event<(tabId: number, change: { url?: string; status?: string }, tab?: Tab) => void>;
}

export type Browser = Chrome & { tabs: TabEvents };

export interface Chrome {
  runtime: {
    id: string;
    onInstalled: Event<() => void>;
    onConnect: Event<(port: Port) => void>;
    connect(info: { name: string }): Port;
    getPlatformInfo(): Promise<unknown>;
    onMessage: Event<(message: unknown, sender: MessageSender, sendResponse: (response: unknown) => void) => boolean | undefined>;
    sendMessage(message: unknown): Promise<unknown>;
  };
  tabs: {
    get(tabId: number): Promise<Tab>;
    query(q: { active?: boolean; currentWindow?: boolean }): Promise<Tab[]>;
    create(p: { url: string }): Promise<Tab>;
  };
  scripting: Scripting;
  storage: { local: StorageArea; session: StorageArea };
  downloads: Downloads;
  contextMenus: {
    create(p: { id: string; title: string; contexts: string[] }, callback?: () => void): void;
    removeAll(callback?: () => void): void;
    onClicked: Event<(info: { menuItemId: string | number }, tab?: Tab) => void>;
  };
  action: {
    setBadgeText(p: { tabId?: number; text?: string }): Promise<void>;
    setBadgeBackgroundColor(p: { tabId?: number; color: string }): Promise<void>;
  };
}
