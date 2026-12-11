// Custom headers the user set for a provider: { headers: { [name]: value } }.

// These drive a real browser or a local CLI, so there is no request of ours to add a header to.
const UNSUPPORTED_PROVIDERS = new Set([
  "chatgpt-web",
  "gemini-web",
  "muse-web",
  "uc-web",
  "veoaifree-web",
  "devin-cli",
]);

export function supportsHeaderOverrides(provider) {
  return !UNSUPPORTED_PROVIDERS.has(provider);
}

// The user's value wins. Header names are case-insensitive, so the built-in
// spelling is dropped first; otherwise fetch sends both values joined.
export function applyHeaderOverrides(headers, providerOverrides) {
  for (const [name, value] of Object.entries(providerOverrides?.headers || {})) {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === name.toLowerCase()) delete headers[key];
    }
    headers[name] = value;
  }
  return headers;
}
