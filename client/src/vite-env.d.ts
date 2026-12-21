/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE_URL?: string;
  readonly VITE_GOOGLE_MAPS_JS_KEY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
