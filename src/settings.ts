import type { Lang } from './ui/i18n';

export interface Settings {
  lang: Lang;
  embed: boolean;
  onTop: boolean;
  autosave: boolean;
  recent: string[];
  hosts: string[];
}

const KEY = 'refcanvas.settings';

const defaults: Settings = {
  lang: navigator.language.startsWith('ar') ? 'ar' : 'en',
  embed: false,
  onTop: false,
  autosave: false,
  recent: [],
  hosts: [],
};

function read(): Settings {
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') };
  } catch {
    return { ...defaults };
  }
}

export const settings: Settings = read();

export function updateSettings(p: Partial<Settings>) {
  Object.assign(settings, p);
  localStorage.setItem(KEY, JSON.stringify(settings));
}

export function addRecent(path: string) {
  const same = (p: string) => p.toLowerCase() === path.toLowerCase();
  updateSettings({ recent: [path, ...settings.recent.filter((p) => !same(p))].slice(0, 8) });
}
