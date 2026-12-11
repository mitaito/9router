import { getSettings, updateSettings } from "@/lib/localDb";

// Custom headers the user saved for a provider id, or null
export async function getProviderOverrides(providerId) {
  return (await getSettings()).providerOverrides?.[providerId] || null;
}

export async function setProviderOverrides(providerId, override) {
  const { [providerId]: _previous, ...rest } = (await getSettings()).providerOverrides || {};
  await updateSettings({ providerOverrides: override ? { ...rest, [providerId]: override } : rest });
}
