// Medida de cada arquivo inteiro (ganho 1, pan 0) do Controle de volume, guardada neste computador
// e não no projeto: vale em qualquer música de qualquer projeto que use o mesmo arquivo, e não se
// perde quando o projeto não é salvo. A chave é a identidade do conteúdo (tamanho e impressão
// digital) e a taxa da medida. No limite de entradas saem as medidas mais antigas.
// Sem o armazenamento do navegador (testes no Node), fica só na memória.
import type { FileLevel } from '../types.ts';
import { FILE_CACHE_LIMIT, pruneFileLevels } from './trackLevelCache.ts';

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const FILE_CACHE_STORAGE_KEY = 'vsstage.controleVolume.arquivos.v1';

export interface FileLevelCache {
  get(key: string): FileLevel | null;
  put(key: string, level: FileLevel): void;
}

const valid = (v: unknown): v is FileLevel => {
  const f = v as FileLevel | null;
  return !!f && f.v === 1 && typeof f.rate === 'number' && typeof f.frames === 'number' && typeof f.peak === 'number';
};

export function createFileLevelCache(storage: KeyValueStorage | null, limit = FILE_CACHE_LIMIT): FileLevelCache {
  let files: Record<string, FileLevel> | null = null;
  const load = (): Record<string, FileLevel> => {
    if (files) return files;
    files = {};
    try {
      const raw = storage?.getItem(FILE_CACHE_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      for (const [k, v] of Object.entries(parsed ?? {})) if (valid(v)) files[k] = v;
    } catch {
      files = {};
    }
    return files;
  };
  const save = () => {
    if (!storage || !files) return;
    try {
      storage.setItem(FILE_CACHE_STORAGE_KEY, JSON.stringify(files));
    } catch {
      // armazenamento cheio: grava só a metade mais nova; a memória fica com tudo até fechar
      const half = pruneFileLevels(files, Math.max(1, Math.floor(Object.keys(files).length / 2)));
      try { storage.setItem(FILE_CACHE_STORAGE_KEY, JSON.stringify(half)); } catch { /* fica só na memória */ }
    }
  };
  return {
    get(key) {
      return load()[key] ?? null;
    },
    put(key, level) {
      files = pruneFileLevels({ ...load(), [key]: level }, limit);
      save();
    },
  };
}

const browserStorage = (): KeyValueStorage | null => {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
};

/** O cache deste computador. */
export const fileLevelCache: FileLevelCache = createFileLevelCache(browserStorage());
