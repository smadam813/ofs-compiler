export interface SecretProvider { get(name: string): string | undefined }

/** Reads secrets from an environment map. An empty value counts as absent. */
export class EnvSecretProvider implements SecretProvider {
  constructor(private readonly env: Record<string, string | undefined>) {}
  get(name: string): string | undefined {
    const v = this.env[name];
    return v === undefined || v === "" ? undefined : v;
  }
}
