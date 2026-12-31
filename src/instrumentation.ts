// Debe vivir en src/ (junto a app/): en la raíz, Next lo ignora sin avisar.
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return

  const vaultAddr = process.env.VAULT_ADDR
  const vaultToken = process.env.VAULT_TOKEN

  if (!vaultAddr || !vaultToken) return

  const paths = ['secret/data/widget-agent', 'secret/data/widget-agent-extra']

  try {
    let loaded = 0
    for (const path of paths) {
      const res = await fetch(`${vaultAddr}/v1/${path}`, {
        headers: { 'X-Vault-Token': vaultToken },
        signal: AbortSignal.timeout(5000),
      })
      if (!res.ok) {
        console.warn(`[vault] ${path} -> HTTP ${res.status}`)
        continue
      }
      loaded++

      const json = await res.json()
      const secrets: Record<string, string> = json?.data?.data ?? {}

      for (const [key, value] of Object.entries(secrets)) {
        if (process.env[key] === undefined) {
          process.env[key] = value
        }
      }
    }
    console.log(`[vault] Secrets loaded from Vault (${loaded}/${paths.length})`)
  } catch (err) {
    console.warn('[vault] Vault unavailable — using env file secrets:', err)
  }
}
