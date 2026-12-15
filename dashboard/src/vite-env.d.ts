/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE_URL?: string;
  readonly VITE_WS_BASE_URL?: string;
  readonly VITE_REPO?: string;
  readonly VITE_AUTH_TOKEN?: string;
  readonly VITE_DEFAULT_MODE?: 'auto' | 'live' | 'simulation';
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
