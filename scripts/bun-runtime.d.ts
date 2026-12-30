// Minimal ambient types for the Bun APIs used by the Plannotator preload.
// Bun supplies these at runtime when the preload is executed by `bun test`;
// the Node-based checkJs project does not install Bun's type package.
declare module "bun" {
  export interface BunResolveOptions {
    filter: RegExp;
  }

  export interface BunBuild {
    onResolve(
      options: BunResolveOptions,
      callback: () => { path: string },
    ): void;
  }

  export interface BunPlugin {
    name: string;
    setup(build: BunBuild): void;
  }

  export function plugin(plugin: BunPlugin): void;
}
