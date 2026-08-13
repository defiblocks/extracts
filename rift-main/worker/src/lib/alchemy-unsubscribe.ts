/**
 * Unsubscribe an address from Alchemy webhook.
 * Worker-side copy of the logic in src/lib/alchemy.ts since worker can't import from src/.
 */
export async function unsubscribeAddress(
  address: string,
  network: string
): Promise<void> {
  // TRON uses TronGrid, not Alchemy — no-op
  if (network === 'TRON') return;

  const webhookId = process.env[`ALCHEMY_WEBHOOK_ID_${network}`];
  const authToken = process.env.ALCHEMY_AUTH_TOKEN;

  if (!webhookId || !authToken) {
    return;
  }

  try {
    const response = await fetch('https://dashboard.alchemyapi.io/api/update-webhook-addresses', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'X-Alchemy-Token': authToken,
      },
      body: JSON.stringify({
        webhook_id: webhookId,
        addresses_to_add: [],
        addresses_to_remove: [address],
      }),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Alchemy API error ${response.status}: ${text}`);
    }

    console.log(`Unsubscribed address ${address} from ${network} webhook`);
  } catch (error) {
    console.error(`Failed to unsubscribe address ${address}:`, error);
  }
}
