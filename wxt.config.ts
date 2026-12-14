import { defineConfig, type PluginOption } from 'wxt';
import { transformTypstCompilerModuleSource } from './src/exporters/pdf/csp-shim';

function typstMv3CspShimPlugin(): PluginOption {
  return {
    name: 'threadvault-typst-mv3-csp-shim',
    enforce: 'pre',
    transform(code, id) {
      if (!id.includes('typst_ts_web_compiler.mjs')) return null;
      return {
        code: transformTypstCompilerModuleSource(code),
        map: null,
      };
    },
  };
}

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  manifest: ({ browser }) => {
    const isFirefox = browser === 'firefox';
    return {
      name: 'ThreadVault',
      description:
        'Archive and export complete ChatGPT conversations to professional PDF, Markdown, HTML, JSON, and ZIP locally.',
      version: '1.0.0',
      icons: {
        16: 'icons/icon-16.png',
        32: 'icons/icon-32.png',
        48: 'icons/icon-48.png',
        128: 'icons/icon-128.png',
      },
      action: {
        default_title: 'ThreadVault',
        default_icon: {
          16: 'icons/icon-16.png',
          32: 'icons/icon-32.png',
          48: 'icons/icon-48.png',
          128: 'icons/icon-128.png',
        },
      },
      permissions: isFirefox
        ? ['storage', 'unlimitedStorage', 'downloads', 'activeTab']
        : ['storage', 'unlimitedStorage', 'downloads', 'offscreen', 'activeTab'],
      host_permissions: [
        'https://chatgpt.com/*',
        'https://chat.openai.com/*',
        'https://images.openai.com/*',
        'https://*.oaiusercontent.com/*',
        'https://oaiusercontent.com/*',
        'https://*.oaistatic.com/*',
        'https://*/*',
      ],
      content_security_policy: {
        extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';",
      },
      ...(isFirefox
        ? {
            browser_specific_settings: {
              gecko: {
                id: 'threadvault@threadvault.local',
                strict_min_version: '128.0',
                data_collection_permissions: {
                  required: ['none'],
                },
              },
            },
          }
        : {}),
    };
  },
  vite: () => ({
    plugins: [typstMv3CspShimPlugin()],
    worker: {
      plugins: () => [typstMv3CspShimPlugin()],
    },
    build: {
      target: 'es2022',
    },
  }),
});
