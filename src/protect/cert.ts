export type { ConsoleCert } from '../../homebridge-ui/transport.js'
export { fetchConsoleCert, fingerprintOf, pinnedTlsOptions } from '../../homebridge-ui/transport.js'

/**
 * The one place the fail-closed wording lives, so the log and the Homebridge UI
 * cannot drift apart. Carries no credential — fingerprints and a hostname only.
 */
export function certMismatchMessage(host: string, trusted: string, presented: string): string {
  return `The certificate presented by the UniFi console at ${host} does not match the one this plugin trusts, `
    + `so the connection was refused before the API key was sent. `
    + `Trusted: ${trusted}. Presented: ${presented}. `
    + `If you know why it changed — the console was reinstalled, reset, or its certificate regenerated — re-trust it `
    + `deliberately: use "Trust this certificate" in the plugin settings, or delete the "consoleCert" line from the `
    + `UniFiProtect block in config.json and restart Homebridge. If you do not know why it changed, treat it as an `
    + `interception attempt and do not re-trust it.`
}
